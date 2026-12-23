import type { ScoreBreakdown } from "../../../src/engine";
import { isPlayerCount, scoreGame } from "../../../src/engine";
import { prisma } from "../db";
import { HttpError } from "../errors";
import { isAction, replayMatch, replaySeatNames, replayStoredActions } from "./replay";
import { replayCache } from "./replayCache";
import { refreshUserStats } from "./stats";

export type FinishResult = {
  scores: ScoreBreakdown[];
  endReason: string | null;
};

function scoreFields(score: {
  vpChips: number;
  buildingVp: number;
  guildHall: number;
  residence: number;
  fortress: number;
  customsHouse: number;
  cityHall: number;
  total: number;
  goodsAndGold: number;
}) {
  return {
    vpChips: score.vpChips,
    buildingVp: score.buildingVp,
    guildHall: score.guildHall,
    residence: score.residence,
    fortress: score.fortress,
    customsHouse: score.customsHouse,
    cityHall: score.cityHall,
    total: score.total,
    goodsAndGold: score.goodsAndGold,
  };
}

function byScore(a: ScoreBreakdown, b: ScoreBreakdown): number {
  return b.total - a.total || b.goodsAndGold - a.goodsAndGold;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry `finishMatch` a few times for transient database failures. Validation
 * errors (4xx) are returned immediately; gameplay state is never abandoned just
 * because the final write failed once.
 */
export async function finishMatchWithRetry(
  matchId: string,
  options: { allowUnfinished?: boolean; endReason?: string } = {},
  attempts = 3,
): Promise<FinishResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await finishMatch(matchId, options);
    } catch (err) {
      lastError = err;
      if (err instanceof HttpError && err.status < 500) throw err;
      if (attempt < attempts - 1) await sleep(100 * 2 ** attempt);
    }
  }
  throw lastError;
}

export async function finishMatch(
  matchId: string,
  options: { allowUnfinished?: boolean; endReason?: string } = {},
): Promise<FinishResult> {
  const match = await prisma.match.findUnique({
    where: { id: matchId },
    include: { participants: { orderBy: { seatIndex: "asc" } }, _count: { select: { events: true } } },
  });
  if (!match) throw new HttpError(404, "找不到對局", "MATCH_NOT_FOUND");

  if (match.status === "abandoned") {
    throw new HttpError(409, "對局已放棄，無法計分", "MATCH_ABANDONED");
  }

  if (match.status === "finished" && match.verified) {
    return {
      endReason: match.endReason,
      scores: match.participants
        .filter((p) => p.total !== null)
        .map((p) => ({
          playerId: `p${p.seatIndex}`,
          name: p.nickname,
          ...scoreFields({
            vpChips: p.vpChips ?? 0,
            buildingVp: p.buildingVp ?? 0,
            guildHall: p.guildHall ?? 0,
            residence: p.residence ?? 0,
            fortress: p.fortress ?? 0,
            customsHouse: p.customsHouse ?? 0,
            cityHall: p.cityHall ?? 0,
            total: p.total ?? 0,
            goodsAndGold: p.goodsAndGold ?? 0,
          }),
        }))
        .sort(byScore),
    };
  }

  const events = await prisma.matchEvent.findMany({
    where: { matchId: match.id },
    orderBy: { seq: "asc" },
  });
  if (events.length !== match._count.events) {
    throw new HttpError(409, "事件序號不完整", "EVENT_SEQ_INCOMPLETE");
  }
  for (let i = 0; i < events.length; i++) {
    if (events[i]!.seq !== i + 1) {
      throw new HttpError(409, "事件序號不完整", "EVENT_SEQ_INCOMPLETE");
    }
  }

  const actions = events.map((event) => {
    if (!isAction(event.action)) {
      throw new HttpError(400, `事件 ${event.seq} 無法重放`, "EVENT_REPLAY_FAILED", { seq: event.seq });
    }
    return event.action;
  });

  if (!isPlayerCount(match.playerCount)) {
    throw new HttpError(400, "對局人數無效", "INVALID_PLAYER_COUNT");
  }
  if (match.difficulty !== "balanced" && match.difficulty !== "aggressive") {
    throw new HttpError(400, "對局難度無效", "INVALID_DIFFICULTY");
  }

  let scores: ScoreBreakdown[];
  let endReason: string | null;
  if (options.allowUnfinished) {
    const replayed = replayStoredActions({
      matchId: match.id,
      playerCount: match.playerCount,
      difficulty: match.difficulty,
      seed: match.seed,
      humanName: match.humanName,
      actions,
      seatNames: replaySeatNames(match),
    });
    if (!replayed.ok) {
      throw new HttpError(400, replayed.message, "MATCH_REPLAY_FAILED");
    }
    scores = scoreGame(replayed.state);
    endReason = options.endReason ?? replayed.state.endReason;
  } else {
    const replayed = replayMatch({
      matchId: match.id,
      playerCount: match.playerCount,
      difficulty: match.difficulty,
      seed: match.seed,
      humanName: match.humanName,
      actions,
      seatNames: replaySeatNames(match),
    });
    if (!replayed.ok) {
      throw new HttpError(400, replayed.message, "MATCH_REPLAY_FAILED");
    }
    scores = replayed.scores;
    endReason = options.endReason ?? replayed.state.endReason;
  }

  const now = new Date();

  await prisma.$transaction(async (tx) => {
    const claimed = await tx.match.updateMany({
      where: { id: match.id, status: "playing" },
      data: {
        status: "finished",
        verified: true,
        endedAt: now,
        endReason,
      },
    });
    if (claimed.count === 0) {
      return;
    }

    for (const participant of match.participants) {
      const score = scores.find((s) => s.playerId === `p${participant.seatIndex}`);
      if (!score) continue;
      await tx.matchParticipant.update({
        where: { id: participant.id },
        data: scoreFields(score),
      });
    }

    const userIds = [
      ...new Set(
        match.participants
          .filter((p) => p.isHuman && p.userId !== null)
          .map((p) => p.userId as string),
      ),
    ];
    for (const userId of userIds) {
      await refreshUserStats(tx, userId);
    }
  });

  replayCache.drop(match.id);

  return { scores, endReason };
}
