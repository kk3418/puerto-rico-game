import type { Match, MatchParticipant, MatchVote, MatchVoteBallot } from "@prisma/client";
import { getActorIndex, getLegalActions, type GameState } from "../../../src/engine";
import { HeuristicAgent } from "../../../src/agents/heuristic";
import { prisma } from "../db";
import { HttpError } from "../errors";
import type { SessionIdentity } from "../identity";
import { finishMatchWithRetry } from "../matches/finish";
import {
  broadcastMatchOver,
  broadcastMatchState,
  broadcastSeatReplaced,
  broadcastVote,
} from "./liveBroadcast";
import {
  applySeatActionLocked,
  dropLiveMatch,
  getLiveState,
  markLiveSeatAi,
  markLiveSeatHuman,
  withMatchLock,
} from "./liveMatches";
import { redactStateForClient } from "./redact";
import { aiTurnDelayMs } from "./aiDelay";
import type { VoteChoice, VoteResult, VoteStatus, VoteView } from "./types";

type MatchWithParticipants = Match & { participants: MatchParticipant[] };
type VoteWithBallots = MatchVote & { ballots: MatchVoteBallot[] };

type TurnClock = {
  seatIndex: number;
  phaseType: string;
  idleDeadline: number;
  phaseDeadline: number;
};

type IdleTimer = {
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  clock: TurnClock;
};

type PausedIdle = {
  seatIndex: number;
  phaseType: string;
  idleRemainingMs: number;
  phaseRemainingMs: number;
};

type AiTimer = {
  seatIndex: number;
  timer: ReturnType<typeof setTimeout>;
};

const turnClocks = new Map<string, TurnClock>();
const idleTimers = new Map<string, IdleTimer>();
const pausedIdle = new Map<string, PausedIdle>();
const aiTimers = new Map<string, AiTimer>();
const voteTimers = new Map<string, ReturnType<typeof setTimeout>>();
const runtimeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const voteRetryAt = new Map<string, number>();
let reconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function idleTurnMs(): number {
  return envMs("ONLINE_IDLE_MS", 90_000);
}

export function turnMaxMs(): number {
  return envMs("ONLINE_TURN_MAX_MS", 300_000);
}

export function voteDurationMs(): number {
  return envMs("ONLINE_VOTE_MS", 60_000);
}

function runtimeRetryMs(): number {
  return envMs("ONLINE_RETRY_MS", 2000);
}

function loadMatch(matchId: string): Promise<MatchWithParticipants | null> {
  return prisma.match.findUnique({
    where: { id: matchId },
    include: { participants: { orderBy: { seatIndex: "asc" } } },
  });
}

function humanSeatIndexes(match: MatchWithParticipants): number[] {
  return match.participants.filter((participant) => participant.isHuman && !participant.isAi).map((p) => p.seatIndex);
}

function voteResult(vote: MatchVote): VoteResult | null {
  return vote.result === "passed" || vote.result === "failed" || vote.result === "abandoned" ? vote.result : null;
}

function toVoteView(vote: VoteWithBallots, match: MatchWithParticipants): VoteView {
  const eligibleSeats = humanSeatIndexes(match);
  const ballots = vote.ballots
    .filter((ballot) => eligibleSeats.includes(ballot.seatIndex) || ballot.choice === "oppose")
    .map((ballot) => ({ seatIndex: ballot.seatIndex, choice: ballot.choice as VoteChoice }))
    .sort((a, b) => a.seatIndex - b.seatIndex);
  const result = voteResult(vote);
  const status: VoteStatus = vote.resolvedAt ? (result ?? "abandoned") : "open";
  return {
    id: vote.id,
    matchId: vote.matchId,
    status,
    initiatedBySeat: vote.initiatedBySeat,
    createdAt: vote.createdAt.toISOString(),
    deadlineAt: vote.deadlineAt.toISOString(),
    resolvedAt: vote.resolvedAt?.toISOString() ?? null,
    result,
    eligibleSeats,
    ballots,
    approve: ballots.filter((ballot) => ballot.choice === "approve" && eligibleSeats.includes(ballot.seatIndex)).length,
    oppose: ballots.filter((ballot) => ballot.choice === "oppose").length,
  };
}

async function loadOpenVote(matchId: string): Promise<VoteWithBallots | null> {
  return prisma.matchVote.findFirst({
    where: { matchId, resolvedAt: null },
    include: { ballots: true },
    orderBy: { createdAt: "desc" },
  });
}

export async function getOpenVoteView(matchId: string): Promise<VoteView | null> {
  const [vote, match] = await Promise.all([loadOpenVote(matchId), loadMatch(matchId)]);
  if (!vote || !match) return null;
  return toVoteView(vote, match);
}

export async function getLatestVoteView(matchId: string): Promise<VoteView | null> {
  const [vote, match] = await Promise.all([
    prisma.matchVote.findFirst({
      where: { matchId },
      include: { ballots: true },
      orderBy: { createdAt: "desc" },
    }),
    loadMatch(matchId),
  ]);
  if (!vote || !match) return null;
  return toVoteView(vote, match);
}

export async function broadcastCurrentState(matchId: string): Promise<void> {
  try {
    const match = await loadMatch(matchId);
    if (!match || match.mode !== "online" || match.status !== "playing") return;
    const [live, vote] = await Promise.all([getLiveState(matchId), getOpenVoteView(matchId)]);
    broadcastMatchState(matchId, {
      state: redactStateForClient(live.state),
      legalActions: getLegalActions(live.state),
      eventCount: live.eventCount,
      vote,
      idleDeadlineAt: vote ? null : currentIdleDeadline(matchId),
    });
  } catch (err) {
    console.error(`Could not broadcast match state for ${matchId}`, err);
  }
}

export async function startEndVote(matchId: string, identity: SessionIdentity): Promise<VoteView> {
  if (!identity.userId) {
    throw new HttpError(401, "請先登入", "LOGIN_REQUIRED");
  }
  return withMatchLock(matchId, async () => {
    const match = await loadMatch(matchId);
    if (!match || match.mode !== "online") {
      throw new HttpError(404, "找不到對局", "MATCH_NOT_FOUND");
    }
    if (match.status !== "playing") {
      throw new HttpError(409, "對局已結束，無法發起投票", "MATCH_NOT_PLAYING");
    }
    const seat = match.participants.find((participant) => participant.userId === identity.userId);
    if (!seat || !seat.isHuman || seat.isAi) {
      throw new HttpError(403, "無權存取此對局", "MATCH_FORBIDDEN");
    }
    const open = await loadOpenVote(matchId);
    if (open) {
      throw new HttpError(409, "已有進行中的投票", "VOTE_IN_PROGRESS");
    }
    const lastFailed = await prisma.matchVote.findFirst({
      where: { matchId, result: "failed", resolvedAtEventCount: { not: null } },
      orderBy: { resolvedAt: "desc" },
      select: { id: true, resolvedAtEventCount: true },
    });
    if (lastFailed?.resolvedAtEventCount != null) {
      const eventCount = await prisma.matchEvent.count({ where: { matchId } });
      if (eventCount <= lastFailed.resolvedAtEventCount) {
        throw new HttpError(409, "請先完成至少一次遊戲行動，才能再發起結束投票", "VOTE_REQUIRES_ACTION", {
          voteId: lastFailed.id,
        });
      }
    }
    if (humanSeatIndexes(match).length < 2) {
      await abandonMatchLocked(matchId, "notEnoughPlayers");
      throw new HttpError(409, "對局已無足夠玩家", "MATCH_ABANDONED");
    }

    const vote = await prisma.matchVote.create({
      data: {
        matchId,
        initiatedBySeat: seat.seatIndex,
        deadlineAt: new Date(Date.now() + voteDurationMs()),
        ballots: {
          create: {
            seatIndex: seat.seatIndex,
            choice: "approve",
          },
        },
      },
      include: { ballots: true },
    });
    pauseIdleTimer(matchId);
    clearAiTimer(matchId);
    scheduleVoteExpiry(matchId, vote.id, vote.deadlineAt);
    const view = toVoteView(vote, match);
    broadcastVote(matchId, view);
    return view;
  });
}

export async function castEndVote(
  matchId: string,
  identity: SessionIdentity,
  choice: VoteChoice,
): Promise<VoteView> {
  if (!identity.userId) {
    throw new HttpError(401, "請先登入", "LOGIN_REQUIRED");
  }
  const outcome: { failed: VoteView | null } = { failed: null };
  try {
    return await withMatchLock(matchId, async () => {
      const match = await loadMatch(matchId);
      if (!match || match.mode !== "online") {
        throw new HttpError(404, "找不到對局", "MATCH_NOT_FOUND");
      }
      if (match.status !== "playing") {
        throw new HttpError(409, "對局已結束，無法投票", "MATCH_NOT_PLAYING");
      }
      const seat = match.participants.find((participant) => participant.userId === identity.userId);
      if (!seat || !seat.isHuman || seat.isAi) {
        throw new HttpError(403, "無權存取此對局", "MATCH_FORBIDDEN");
      }
      const vote = await loadOpenVote(matchId);
      if (!vote) {
        throw new HttpError(409, "目前沒有進行中的投票", "VOTE_NOT_OPEN");
      }
      if (vote.deadlineAt.getTime() <= Date.now()) {
        const resolved = await resolveVoteLocked(matchId, vote, match);
        if (resolved?.status === "failed") outcome.failed = resolved;
        throw new HttpError(409, "投票已結束", "VOTE_NOT_OPEN");
      }

      await prisma.matchVoteBallot.upsert({
        where: { voteId_seatIndex: { voteId: vote.id, seatIndex: seat.seatIndex } },
        create: { voteId: vote.id, seatIndex: seat.seatIndex, choice },
        update: { choice },
      });
      const updated = await prisma.matchVote.findUnique({
        where: { id: vote.id },
        include: { ballots: true },
      });
      if (!updated) {
        throw new HttpError(409, "投票已結束", "VOTE_NOT_OPEN");
      }
      const next = toVoteView(updated, match);
      broadcastVote(matchId, next);

      const eligible = humanSeatIndexes(match);
      const voted = new Set(
        updated.ballots.filter((ballot) => eligible.includes(ballot.seatIndex)).map((ballot) => ballot.seatIndex),
      );
      const hasOppose = updated.ballots.some((ballot) => ballot.choice === "oppose");
      if (hasOppose || (eligible.length > 0 && eligible.every((seatIndex) => voted.has(seatIndex)))) {
        const resolved = await resolveVoteLocked(matchId, updated, match);
        if (resolved) {
          if (resolved.status === "failed") outcome.failed = resolved;
          return resolved;
        }
      }
      return next;
    });
  } finally {
    await ensureRuntime(matchId);
    if (outcome.failed) await broadcastCurrentState(matchId);
  }
}

async function resolveVoteLocked(
  matchId: string,
  voteInput: VoteWithBallots,
  matchInput?: MatchWithParticipants,
): Promise<VoteView | null> {
  const vote = await prisma.matchVote.findUnique({
    where: { id: voteInput.id },
    include: { ballots: true },
  });
  if (!vote || vote.resolvedAt) return null;
  const match = matchInput ?? (await loadMatch(matchId));
  if (!match) return null;
  clearVoteTimer(matchId);
  const eventCount = await prisma.matchEvent.count({ where: { matchId } });

  if (match.status !== "playing") {
    const resolved = await prisma.matchVote.update({
      where: { id: vote.id },
      data: { resolvedAt: new Date(), resolvedAtEventCount: eventCount, result: "abandoned" },
    });
    voteRetryAt.delete(matchId);
    const view = toVoteView({ ...resolved, ballots: vote.ballots }, match);
    broadcastVote(matchId, view);
    return view;
  }

  const eligible = humanSeatIndexes(match);
  const initiatorStillHuman = eligible.includes(vote.initiatedBySeat);
  const opposers = vote.ballots.filter((ballot) => ballot.choice === "oppose");
  const approves = vote.ballots.filter(
    (ballot) => ballot.choice === "approve" && eligible.includes(ballot.seatIndex),
  );
  const result: VoteResult =
    !initiatorStillHuman || opposers.length > 0 || approves.length === 0 ? "failed" : "passed";

  if (result === "failed") {
    const resolved = await prisma.matchVote.update({
      where: { id: vote.id },
      data: { resolvedAt: new Date(), resolvedAtEventCount: eventCount, result },
    });
    voteRetryAt.delete(matchId);
    const view = toVoteView({ ...resolved, ballots: vote.ballots }, match);
    broadcastVote(matchId, view);
    return view;
  }

  // A passed vote scores the current position. Keep the vote open until the
  // final write succeeds so a transient database error retries instead of
  // abandoning the match.
  let finished;
  try {
    finished = await finishMatchWithRetry(matchId, { allowUnfinished: true, endReason: "endedByVote" });
  } catch (err) {
    console.error(`End vote could not finish match ${matchId}`, err);
    voteRetryAt.set(matchId, Date.now() + runtimeRetryMs());
    return null;
  }
  voteRetryAt.delete(matchId);
  let resolvedVote: MatchVote = { ...vote, resolvedAt: new Date(), resolvedAtEventCount: eventCount, result: "passed" };
  try {
    resolvedVote = await prisma.matchVote.update({
      where: { id: vote.id },
      data: { resolvedAt: new Date(), resolvedAtEventCount: eventCount, result: "passed" },
    });
  } catch (err) {
    console.error(`Could not mark end vote passed for ${matchId}`, err);
  }
  const view = toVoteView({ ...resolvedVote, ballots: vote.ballots }, match);
  broadcastVote(matchId, view);
  dropLiveMatch(matchId);
  clearMatchTimers(matchId);
  broadcastMatchOver(matchId, {
    matchId,
    status: "finished",
    scores: finished.scores,
    endReason: finished.endReason,
  });
  return view;
}

async function abandonMatchLocked(matchId: string, abandonReason: string): Promise<void> {
  const changed = await prisma.match.updateMany({
    where: { id: matchId, status: "playing" },
    data: { status: "abandoned", endedAt: new Date(), verified: false, abandonReason },
  });
  if (changed.count === 0) return;
  await prisma.matchVote.updateMany({
    where: { matchId, resolvedAt: null },
    data: { resolvedAt: new Date(), result: "abandoned" },
  });
  dropLiveMatch(matchId);
  clearMatchTimers(matchId);
  broadcastMatchOver(matchId, { matchId, status: "abandoned", abandonReason });
}

export type LeaveResult = "ai" | "abandoned" | "ignored";

export async function leaveOnlineMatch(matchId: string, identity: SessionIdentity): Promise<LeaveResult> {
  if (!identity.userId) {
    throw new HttpError(401, "請先登入", "LOGIN_REQUIRED");
  }
  const result = await withMatchLock(matchId, async () => {
    const match = await loadMatch(matchId);
    if (!match || match.mode !== "online") {
      throw new HttpError(404, "找不到對局", "MATCH_NOT_FOUND");
    }
    if (match.status !== "playing") {
      throw new HttpError(409, "對局已結束，無法離開", "MATCH_NOT_PLAYING");
    }
    const seat = match.participants.find((participant) => participant.userId === identity.userId);
    if (!seat) {
      throw new HttpError(403, "無權存取此對局", "MATCH_FORBIDDEN");
    }
    return releaseSeatToAiLocked(matchId, seat.seatIndex, "leave");
  });
  await ensureRuntime(matchId);
  if (result === "ai") await broadcastCurrentState(matchId);
  return result;
}

async function releaseSeatToAiLocked(
  matchId: string,
  seatIndex: number,
  reason: "leave" | "idle",
): Promise<LeaveResult> {
  const match = await loadMatch(matchId);
  if (!match || match.mode !== "online" || match.status !== "playing") return "ignored";
  const seat = match.participants.find((participant) => participant.seatIndex === seatIndex);
  if (!seat || !seat.isHuman || seat.isAi) return "ignored";

  if (humanSeatIndexes(match).length <= 2) {
    await abandonMatchLocked(matchId, reason === "idle" ? "lastHumanIdle" : "lastHumanLeft");
    return "abandoned";
  }

  const openBefore = await loadOpenVote(matchId);
  const leavingBallot = openBefore?.ballots.find((ballot) => ballot.seatIndex === seatIndex);

  await prisma.matchParticipant.update({
    where: { id: seat.id },
    data: {
      isHuman: false,
      isAi: true,
      userId: null,
      guestId: null,
      replacedByAiAt: new Date(),
      replacedFromUserId: seat.userId,
    },
  });
  if (openBefore) {
    if (leavingBallot?.choice === "oppose") {
      // An opposing vote keeps its veto even if that player leaves the seat.
    } else {
      await prisma.matchVoteBallot.deleteMany({
        where: { seatIndex, vote: { matchId, resolvedAt: null } },
      });
    }
  }
  await markLiveSeatAi(matchId, seatIndex);
  broadcastSeatReplaced(matchId, { matchId, seatIndex, replacedByAi: true, reason });

  if (openBefore) {
    const updatedMatch = (await loadMatch(matchId)) ?? match;
    const open = await loadOpenVote(matchId);
    if (open) {
      const eligible = humanSeatIndexes(updatedMatch);
      const valid = open.ballots.filter((ballot) => eligible.includes(ballot.seatIndex));
      const allVoted =
        eligible.length > 0 && eligible.every((index) => valid.some((ballot) => ballot.seatIndex === index));
      const initiatorLeft = open.initiatedBySeat === seatIndex;
      const opposes = open.ballots.some((ballot) => ballot.choice === "oppose");
      if (initiatorLeft || opposes || valid.length === 0 || allVoted) {
        await resolveVoteLocked(matchId, open, updatedMatch);
      } else {
        broadcastVote(matchId, toVoteView(open, updatedMatch));
      }
    }
  }

  const current = await prisma.match.findUnique({ where: { id: matchId }, select: { status: true } });
  if (current?.status === "playing") return "ai";
  return current?.status === "abandoned" ? "abandoned" : "ignored";
}

export async function reclaimOnlineSeat(
  matchId: string,
  identity: SessionIdentity,
): Promise<{ matchId: string; seatIndex: number; playerCount: number }> {
  if (!identity.userId) {
    throw new HttpError(401, "請先登入", "LOGIN_REQUIRED");
  }
  const userId = identity.userId;
  const result = await withMatchLock(matchId, async () => {
    const match = await loadMatch(matchId);
    if (!match || match.mode !== "online") {
      throw new HttpError(404, "找不到對局", "MATCH_NOT_FOUND");
    }
    if (match.status !== "playing") {
      throw new HttpError(409, "對局已結束，無法拿回座位", "MATCH_NOT_PLAYING");
    }
    const seat = match.participants.find(
      (participant) =>
        participant.replacedFromUserId === userId &&
        participant.isAi &&
        !participant.isHuman &&
        participant.userId === null,
    );
    if (!seat) {
      throw new HttpError(409, "這個座位目前無法拿回", "SEAT_NOT_RECLAIMABLE");
    }
    const elsewhere = await prisma.matchParticipant.findFirst({
      where: {
        userId,
        matchId: { not: matchId },
        match: { mode: "online", status: { in: ["lobby", "playing"] } },
      },
      select: { matchId: true },
    });
    if (elsewhere) {
      throw new HttpError(409, "你已在其他線上房間或對局中", "ROOM_ALREADY_IN_MATCH");
    }
    await prisma.matchParticipant.update({
      where: { id: seat.id },
      data: {
        isHuman: true,
        isAi: false,
        userId,
        guestId: null,
        replacedByAiAt: null,
        replacedFromUserId: null,
      },
    });
    await markLiveSeatHuman(matchId, seat.seatIndex);
    return { matchId, seatIndex: seat.seatIndex, playerCount: match.playerCount };
  });
  await ensureRuntime(matchId);
  await broadcastCurrentState(matchId);
  return result;
}

export async function ensureRuntime(
  matchId: string,
  options: { aiDelayMs?: number; resetIdle?: boolean } = {},
): Promise<{ idleDeadlineAt: string | null }> {
  try {
    const match = await loadMatch(matchId);
    if (!match || match.mode !== "online" || match.status !== "playing") {
      clearMatchTimers(matchId);
      return { idleDeadlineAt: null };
    }
    const open = await loadOpenVote(matchId);
    if (open) {
      pauseIdleTimer(matchId);
      clearAiTimer(matchId);
      clearRuntimeRetry(matchId);
      scheduleVoteExpiry(matchId, open.id, open.deadlineAt);
      return { idleDeadlineAt: null };
    }
    const live = await getLiveState(matchId);
    if (live.state.gameOver) {
      clearIdleTimer(matchId);
      clearAiTimer(matchId);
      try {
        const finished = await finishMatchWithRetry(matchId);
        broadcastMatchOver(matchId, {
          matchId,
          status: "finished",
          scores: finished.scores,
          endReason: finished.endReason,
        });
        dropLiveMatch(matchId);
        clearMatchTimers(matchId);
        return { idleDeadlineAt: null };
      } catch (err) {
        console.error(`Could not finalize finished online match ${matchId}`, err);
        scheduleRuntimeRetry(matchId);
        return { idleDeadlineAt: null };
      }
    }
    armTimersForState(matchId, match, live.state, options.resetIdle ?? false, options.aiDelayMs);
    clearRuntimeRetry(matchId);
    return { idleDeadlineAt: currentIdleDeadline(matchId) };
  } catch (err) {
    if (err instanceof HttpError && err.code === "MATCH_NOT_FOUND") {
      clearMatchTimers(matchId);
      return { idleDeadlineAt: null };
    }
    console.error(`Could not restore online match runtime ${matchId}`, err);
    scheduleRuntimeRetry(matchId);
    return { idleDeadlineAt: null };
  }
}

function scheduleRuntimeRetry(matchId: string): void {
  if (runtimeRetryTimers.has(matchId)) return;
  const timer = setTimeout(() => {
    runtimeRetryTimers.delete(matchId);
    void ensureRuntime(matchId);
  }, runtimeRetryMs());
  timer.unref?.();
  runtimeRetryTimers.set(matchId, timer);
}

function clearRuntimeRetry(matchId: string): void {
  const existing = runtimeRetryTimers.get(matchId);
  if (existing) clearTimeout(existing);
  runtimeRetryTimers.delete(matchId);
}

function scheduleReconcileRetry(): void {
  if (reconcileRetryTimer) return;
  reconcileRetryTimer = setTimeout(() => {
    reconcileRetryTimer = null;
    void reconcileOnlineMatches();
  }, runtimeRetryMs());
  reconcileRetryTimer.unref?.();
}

/**
 * Rebuild in-memory timers after a server restart. Vote deadlines are in the
 * database and are re-armed immediately; idle/AI windows start fresh because
 * their deadlines are intentionally not persisted.
 */
export async function reconcileOnlineMatches(): Promise<void> {
  if (reconcileRetryTimer) {
    clearTimeout(reconcileRetryTimer);
    reconcileRetryTimer = null;
  }
  let matches: Array<{ id: string }>;
  try {
    matches = await prisma.match.findMany({
      where: { mode: "online", status: "playing" },
      select: { id: true },
    });
  } catch (err) {
    console.error("Could not list online matches to reconcile", err);
    scheduleReconcileRetry();
    return;
  }
  for (const match of matches) {
    await ensureRuntime(match.id);
  }
}

function armTimersForState(
  matchId: string,
  match: MatchWithParticipants,
  state: GameState,
  resetIdle: boolean,
  aiDelayMs?: number,
): void {
  const actor = getActorIndex(state);
  if (actor === null) {
    clearIdleTimer(matchId);
    clearAiTimer(matchId);
    return;
  }
  const participant = match.participants.find((item) => item.seatIndex === actor);
  if (!participant || !participant.isHuman || participant.isAi) {
    clearIdleTimer(matchId);
    scheduleAiTurn(matchId, actor, aiDelayMs);
    return;
  }
  clearAiTimer(matchId);
  armIdleTimer(matchId, actor, state.phase.type, resetIdle);
}

function armIdleTimer(matchId: string, seatIndex: number, phaseType: string, reset: boolean): void {
  const now = Date.now();
  const current = turnClocks.get(matchId);
  const paused = pausedIdle.get(matchId);
  let clock: TurnClock;

  if (current && current.seatIndex === seatIndex && current.phaseType === phaseType) {
    clock = current;
    if (reset) clock.idleDeadline = now + idleTurnMs();
  } else if (paused && paused.seatIndex === seatIndex && paused.phaseType === phaseType) {
    pausedIdle.delete(matchId);
    clock = {
      seatIndex,
      phaseType,
      idleDeadline: now + (reset ? idleTurnMs() : paused.idleRemainingMs),
      phaseDeadline: now + paused.phaseRemainingMs,
    };
    turnClocks.set(matchId, clock);
  } else {
    if (paused) pausedIdle.delete(matchId);
    clock = {
      seatIndex,
      phaseType,
      idleDeadline: now + idleTurnMs(),
      phaseDeadline: now + turnMaxMs(),
    };
    turnClocks.set(matchId, clock);
  }

  const effective = Math.min(clock.idleDeadline, clock.phaseDeadline);
  const existing = idleTimers.get(matchId);
  if (existing && existing.clock === clock && existing.deadline === effective) return;
  if (existing) clearTimeout(existing.timer);

  const timer = setTimeout(() => {
    const entry = idleTimers.get(matchId);
    if (entry?.timer === timer) idleTimers.delete(matchId);
    void handleIdleTimeout(matchId, seatIndex);
  }, Math.max(0, effective - now));
  timer.unref?.();
  idleTimers.set(matchId, { timer, deadline: effective, clock });
}

function currentIdleDeadline(matchId: string): string | null {
  const clock = turnClocks.get(matchId);
  if (!clock) return null;
  return new Date(Math.min(clock.idleDeadline, clock.phaseDeadline)).toISOString();
}

export function currentIdleDeadlineAt(matchId: string): string | null {
  return currentIdleDeadline(matchId);
}

function pauseIdleTimer(matchId: string): void {
  const clock = turnClocks.get(matchId);
  if (!clock) return;
  const now = Date.now();
  const existing = idleTimers.get(matchId);
  if (existing) clearTimeout(existing.timer);
  idleTimers.delete(matchId);
  pausedIdle.set(matchId, {
    seatIndex: clock.seatIndex,
    phaseType: clock.phaseType,
    idleRemainingMs: Math.max(0, clock.idleDeadline - now),
    phaseRemainingMs: Math.max(0, clock.phaseDeadline - now),
  });
  turnClocks.delete(matchId);
}

function clearIdleTimer(matchId: string): void {
  const existing = idleTimers.get(matchId);
  if (existing) clearTimeout(existing.timer);
  idleTimers.delete(matchId);
  turnClocks.delete(matchId);
  pausedIdle.delete(matchId);
}

function clearAiTimer(matchId: string): void {
  const existing = aiTimers.get(matchId);
  if (existing) clearTimeout(existing.timer);
  aiTimers.delete(matchId);
}

function clearVoteTimer(matchId: string): void {
  const existing = voteTimers.get(matchId);
  if (existing) clearTimeout(existing);
  voteTimers.delete(matchId);
}

export function clearMatchTimers(matchId: string): void {
  clearIdleTimer(matchId);
  clearAiTimer(matchId);
  clearVoteTimer(matchId);
  clearRuntimeRetry(matchId);
  voteRetryAt.delete(matchId);
}

export function clearAllMatchTimers(): void {
  for (const entry of idleTimers.values()) clearTimeout(entry.timer);
  for (const entry of aiTimers.values()) clearTimeout(entry.timer);
  for (const timer of voteTimers.values()) clearTimeout(timer);
  for (const timer of runtimeRetryTimers.values()) clearTimeout(timer);
  if (reconcileRetryTimer) clearTimeout(reconcileRetryTimer);
  idleTimers.clear();
  turnClocks.clear();
  pausedIdle.clear();
  aiTimers.clear();
  voteTimers.clear();
  runtimeRetryTimers.clear();
  voteRetryAt.clear();
  reconcileRetryTimer = null;
}

async function handleIdleTimeout(matchId: string, seatIndex: number): Promise<void> {
  let released: LeaveResult = "ignored";
  try {
    released = await withMatchLock(matchId, async () => {
      const match = await loadMatch(matchId);
      if (!match || match.mode !== "online" || match.status !== "playing") {
        clearMatchTimers(matchId);
        return "ignored";
      }
      const open = await loadOpenVote(matchId);
      if (open) {
        pauseIdleTimer(matchId);
        return "ignored";
      }
      const live = await getLiveState(matchId);
      if (getActorIndex(live.state) !== seatIndex) return "ignored";
      const seat = match.participants.find((participant) => participant.seatIndex === seatIndex);
      if (!seat || !seat.isHuman || seat.isAi) return "ignored";
      return releaseSeatToAiLocked(matchId, seatIndex, "idle");
    });
  } catch (err) {
    console.error(`Idle timeout failed for ${matchId} seat ${seatIndex}`, err);
    scheduleRuntimeRetry(matchId);
  }
  await ensureRuntime(matchId);
  if (released === "ai") await broadcastCurrentState(matchId);
}

function scheduleAiTurn(matchId: string, seatIndex: number, delayMs = aiTurnDelayMs()): void {
  const existing = aiTimers.get(matchId);
  if (existing && existing.seatIndex === seatIndex) return;
  clearAiTimer(matchId);
  const timer = setTimeout(() => {
    const entry = aiTimers.get(matchId);
    if (entry?.timer === timer) aiTimers.delete(matchId);
    void runAiTurn(matchId, seatIndex);
  }, delayMs);
  timer.unref?.();
  aiTimers.set(matchId, { seatIndex, timer });
}

async function runAiTurn(matchId: string, seatIndex: number): Promise<void> {
  let aiDelayMs = aiTurnDelayMs();
  try {
    await withMatchLock(matchId, async () => {
      const match = await loadMatch(matchId);
      if (!match || match.mode !== "online" || match.status !== "playing") {
        clearMatchTimers(matchId);
        return;
      }
      const open = await loadOpenVote(matchId);
      if (open) {
        clearAiTimer(matchId);
        return;
      }
      const live = await getLiveState(matchId);
      if (getActorIndex(live.state) !== seatIndex) return;
      const seat = match.participants.find((participant) => participant.seatIndex === seatIndex);
      if (!seat || seat.isHuman) return;
      const legal = getLegalActions(live.state);
      if (legal.length === 0) return;
      const agent = new HeuristicAgent();
      const action = await agent.chooseAction({
        state: live.state,
        legalActions: legal,
        playerId: live.state.players[seatIndex]!.id,
      });
      const result = await applySeatActionLocked({
        matchId,
        seatIndex,
        action,
        actorUserId: null,
      });
      aiDelayMs = result.aiDelayMs;
      if (result.gameOver) {
        broadcastMatchState(matchId, {
          state: redactStateForClient(result.state),
          legalActions: [],
          eventCount: result.eventCount,
          vote: null,
          idleDeadlineAt: null,
        });
        if (result.finish) {
          broadcastMatchOver(matchId, {
            matchId,
            status: "finished",
            scores: result.finish.scores,
            endReason: result.finish.endReason,
          });
        }
        return;
      }
      const runtime = await ensureRuntime(matchId, { aiDelayMs });
      broadcastMatchState(matchId, {
        state: redactStateForClient(result.state),
        legalActions: result.legalActions,
        eventCount: result.eventCount,
        vote: null,
        idleDeadlineAt: runtime.idleDeadlineAt,
      });
    });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "P2003") {
      // The match was deleted while a queued AI timer fired (e.g. test cleanup).
      return;
    }
    if (
      err instanceof HttpError &&
      (err.code === "MATCH_NOT_FOUND" ||
        err.code === "MATCH_NOT_PLAYING" ||
        err.code === "VOTE_IN_PROGRESS" ||
        err.code === "NOT_YOUR_TURN")
    ) {
      return;
    }
    console.error(`AI turn failed for ${matchId} seat ${seatIndex}`, err);
  } finally {
    void ensureRuntime(matchId, { aiDelayMs });
  }
}

function scheduleVoteExpiry(matchId: string, voteId: string, deadlineAt: Date): void {
  clearVoteTimer(matchId);
  const retryAt = voteRetryAt.get(matchId) ?? 0;
  const delay = Math.max(0, deadlineAt.getTime() - Date.now(), retryAt - Date.now());
  const timer = setTimeout(() => {
    const existing = voteTimers.get(matchId);
    if (existing === timer) voteTimers.delete(matchId);
    void expireVote(matchId, voteId);
  }, delay);
  timer.unref?.();
  voteTimers.set(matchId, timer);
}

async function expireVote(matchId: string, voteId: string): Promise<void> {
  let resolved: VoteView | null = null;
  try {
    resolved = await withMatchLock(matchId, async () => {
      const vote = await prisma.matchVote.findUnique({
        where: { id: voteId },
        include: { ballots: true },
      });
      if (!vote || vote.resolvedAt) return null;
      if (vote.deadlineAt.getTime() > Date.now()) {
        scheduleVoteExpiry(matchId, vote.id, vote.deadlineAt);
        return null;
      }
      return resolveVoteLocked(matchId, vote);
    });
  } catch (err) {
    console.error(`End vote expiry failed for ${matchId}`, err);
    voteRetryAt.set(matchId, Date.now() + runtimeRetryMs());
    scheduleRuntimeRetry(matchId);
  }
  await ensureRuntime(matchId);
  if (resolved?.status === "failed") await broadcastCurrentState(matchId);
}
