import { Prisma } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { HeuristicAgent } from "../../../src/agents/heuristic";
import {
  applyAction,
  createInitialState,
  getActorIndex,
  getLegalActions,
  type GameState,
} from "../../../src/engine";
import { prisma } from "../db";
import {
  clearAllMatchTimers,
  ensureRuntime,
  reconcileOnlineMatches,
} from "../live/matchRuntime";
import { applyLiveAction, getLiveState } from "../live/liveMatches";
import { describeActionContext } from "../matches/replay";
import { prepareIntegrationDb, resetIntegrationDb, userSession, type TestAgent } from "../test/harness";

const ready = await prepareIntegrationDb();

let nameSeq = 0;
function nextName(prefix: string): string {
  nameSeq += 1;
  return `__or_${prefix}_${nameSeq}__`;
}

type Session = { userId: string; cookie: string; agent: TestAgent; name: string };

async function session(prefix: string): Promise<Session> {
  const name = nextName(prefix);
  const created = await userSession(name);
  return { ...created, name };
}

async function startedMatch(playerCount: 2 | 3): Promise<{ sessions: Session[]; matchId: string }> {
  const sessions: Session[] = [];
  for (let i = 0; i < playerCount; i++) sessions.push(await session(`p${i}`));
  const host = sessions[0]!;
  const room = await host.agent
    .post("/api/rooms")
    .send({ nickname: host.name, playerCount })
    .expect(201);
  for (let i = 1; i < playerCount; i++) {
    const guest = sessions[i]!;
    await guest.agent
      .post("/api/rooms/join")
      .send({ nickname: guest.name, roomId: room.body.id })
      .expect(200);
  }

  let status = "lobby";
  for (let round = 0; round < 4 && status !== "playing"; round++) {
    for (const agentSession of sessions) {
      const beat = await agentSession.agent
        .post(`/api/rooms/${room.body.id}/heartbeat`)
        .send({ ready: true })
        .expect(200);
      status = beat.body.status;
    }
  }
  expect(status).toBe("playing");
  return { sessions, matchId: room.body.id as string };
}

async function liveState(matchId: string, actor: Session): Promise<{
  state: GameState;
  seatIndex: number;
  legalActions: unknown[];
  eventCount: number;
  idleDeadlineAt?: string | null;
  vote?: unknown;
}> {
  const res = await actor.agent.get(`/api/matches/${matchId}/state`).expect(200);
  return res.body;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepUntil(target: number): Promise<void> {
  const remaining = target - Date.now();
  if (remaining > 0) await sleep(remaining);
}

describe.skipIf(!ready)("online match rules", () => {
  afterEach(async () => {
    delete process.env.ONLINE_IDLE_MS;
    delete process.env.ONLINE_AI_DELAY_MS;
    delete process.env.ONLINE_VOTE_MS;
    delete process.env.ONLINE_TURN_MAX_MS;
    delete process.env.ONLINE_RETRY_MS;
    await resetIntegrationDb();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("blocks a seated player with the blocking match and releases the seat on leave", async () => {
    const host = await session("host");
    const guest = await session("guest");
    const room = await host.agent
      .post("/api/rooms")
      .send({ nickname: host.name, playerCount: 3 })
      .expect(201);
    await guest.agent
      .post("/api/rooms/join")
      .send({ nickname: guest.name, roomId: room.body.id })
      .expect(200);

    const hostBlocked = await host.agent
      .post("/api/rooms")
      .send({ nickname: host.name, playerCount: 2 })
      .expect(409);
    expect(hostBlocked.body.code).toBe("ROOM_ALREADY_IN_MATCH");
    expect(hostBlocked.body.params).toMatchObject({
      matchId: room.body.id,
      status: "lobby",
      isHost: 1,
    });

    const guestBlocked = await guest.agent
      .post("/api/rooms")
      .send({ nickname: guest.name, playerCount: 2 })
      .expect(409);
    expect(guestBlocked.body.code).toBe("ROOM_ALREADY_IN_MATCH");
    expect(guestBlocked.body.params).toMatchObject({
      matchId: room.body.id,
      status: "lobby",
      isHost: 0,
    });

    const other = await session("other");
    const target = await other.agent
      .post("/api/rooms")
      .send({ nickname: other.name, playerCount: 3 })
      .expect(201);
    const joinBlocked = await guest.agent
      .post("/api/rooms/join")
      .send({ nickname: guest.name, roomId: target.body.id })
      .expect(409);
    expect(joinBlocked.body.code).toBe("ROOM_ALREADY_IN_MATCH");
    expect(joinBlocked.body.params).toMatchObject({
      matchId: room.body.id,
      status: "lobby",
      isHost: 0,
    });

    await guest.agent.post(`/api/rooms/${room.body.id}/leave`).expect(200);
    const guestRoom = await guest.agent
      .post("/api/rooms")
      .send({ nickname: guest.name, playerCount: 2 })
      .expect(201);
    expect(guestRoom.body.id).not.toBe(room.body.id);

    // The host is still seated in the old room, so opening another one is blocked too.
    const stillBlocked = await host.agent
      .post("/api/rooms")
      .send({ nickname: host.name, playerCount: 2 })
      .expect(409);
    expect(stillBlocked.body.params.isHost).toBe(1);

    await host.agent.post(`/api/rooms/${room.body.id}/leave`).expect(200);
    expect(await prisma.match.findUnique({ where: { id: room.body.id } })).toBeNull();
    const hostRoom = await host.agent
      .post("/api/rooms")
      .send({ nickname: host.name, playerCount: 2 })
      .expect(201);
    expect(hostRoom.body.id).not.toBe(room.body.id);
  });

  it("hands a leaving playing seat to AI and lets that player start another room", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host, guest] = sessions;
    const seat = (await liveState(matchId, host!)).state.players.findIndex((p) => p.name === guest!.name);
    expect(seat).toBeGreaterThanOrEqual(0);

    const left = await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(left.body.result).toBe("ai");

    const participant = await prisma.matchParticipant.findFirst({
      where: { matchId, seatIndex: seat },
    });
    expect(participant).toMatchObject({ isHuman: false, isAi: true, userId: null });
    expect(participant?.replacedByAiAt).not.toBeNull();

    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("playing");

    const replacedSeat = await guest!.agent.get(`/api/matches/${matchId}/seat`).expect(200);
    expect(replacedSeat.body).toMatchObject({
      status: "replaced",
      matchId,
      matchStatus: "playing",
      seat: {
        seatIndex: seat,
        isHuman: false,
        isAi: true,
        replacedFromUserId: guest!.userId,
      },
    });
    const currentSeat = await host!.agent.get(`/api/matches/${matchId}/seat`).expect(200);
    expect(currentSeat.body).toMatchObject({ status: "seated", matchStatus: "playing" });
    const stranger = await session("stranger");
    await stranger.agent.get(`/api/matches/${matchId}/seat`).expect(404);

    const after = await liveState(matchId, host!);
    expect(after.state.players[seat]?.isHuman).toBe(false);

    const nextRoom = await guest!.agent
      .post("/api/rooms")
      .send({ nickname: guest!.name, playerCount: 2 })
      .expect(201);
    expect(nextRoom.body.id).not.toBe(matchId);
  });

  it("does not abandon a three-player match when the host leaves", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;

    const left = await host!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(left.body.result).toBe("ai");

    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("playing");
    const seat = await prisma.matchParticipant.findFirst({
      where: { matchId, seatIndex: 0 },
    });
    expect(seat).toMatchObject({ isHuman: false, isAi: true, userId: null });

    const nextRoom = await host!.agent
      .post("/api/rooms")
      .send({ nickname: host!.name, playerCount: 2 })
      .expect(201);
    expect(nextRoom.body.id).not.toBe(matchId);
  });

  it("abandons a two-player match when one player leaves", async () => {
    const { sessions, matchId } = await startedMatch(2);
    const [host, guest] = sessions;

    const left = await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(left.body.result).toBe("abandoned");

    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("abandoned");
    expect(match?.endedAt).not.toBeNull();
    expect(match?.abandonReason).toBe("lastHumanLeft");

    const nextRoom = await guest!.agent
      .post("/api/rooms")
      .send({ nickname: guest!.name, playerCount: 2 })
      .expect(201);
    expect(nextRoom.body.id).not.toBe(matchId);
    expect(host!.userId).not.toBe(guest!.userId);
  });

  it("passes an end vote and scores the unfinished match", async () => {
    const { sessions, matchId } = await startedMatch(2);
    const [host, guest] = sessions;

    const started = await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);
    expect(started.body).toMatchObject({
      status: "open",
      initiatedBySeat: 0,
      approve: 1,
      oppose: 0,
    });

    const passed = await guest!.agent
      .post(`/api/matches/${matchId}/end-vote/vote`)
      .send({ choice: "approve" })
      .expect(200);
    expect(passed.body).toMatchObject({ status: "passed", result: "passed", approve: 2 });

    const match = await prisma.match.findUnique({
      where: { id: matchId },
      include: { participants: true },
    });
    expect(match?.status).toBe("finished");
    expect(match?.verified).toBe(true);
    expect(match?.endReason).toBe("endedByVote");
    expect(match?.participants.every((p) => p.total !== null)).toBe(true);
  });

  it("resolves an end vote at the deadline when some players do not vote", async () => {
    process.env.ONLINE_VOTE_MS = "100";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;

    await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);

    let vote = null;
    let match = null;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      vote = await prisma.matchVote.findFirst({
        where: { matchId },
        orderBy: { createdAt: "desc" },
      });
      match = await prisma.match.findUnique({ where: { id: matchId } });
      if (vote?.result === "passed" && match?.status === "finished") break;
      await sleep(25);
    }
    expect(vote?.result).toBe("passed");
    expect(match?.status).toBe("finished");
  });

  it("keeps the match going and resolves immediately when one player opposes the end vote", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host, guest, third] = sessions;

    await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);
    const failed = await guest!.agent
      .post(`/api/matches/${matchId}/end-vote/vote`)
      .send({ choice: "oppose" })
      .expect(200);
    expect(failed.body).toMatchObject({ status: "failed", result: "failed", oppose: 1, approve: 1 });

    const late = await third!.agent
      .post(`/api/matches/${matchId}/end-vote/vote`)
      .send({ choice: "approve" })
      .expect(409);
    expect(late.body.code).toBe("VOTE_NOT_OPEN");

    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("playing");

    const blocked = await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(409);
    expect(blocked.body.code).toBe("VOTE_REQUIRES_ACTION");

    const left = await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(left.body.result).toBe("ai");
    const after = await prisma.match.findUnique({ where: { id: matchId } });
    expect(after?.status).toBe("playing");
  });

  it("fails the open vote and keeps the match going when the initiator leaves", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host, guest] = sessions;

    await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);
    const left = await host!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(left.body.result).toBe("ai");

    const match = await prisma.match.findUnique({
      where: { id: matchId },
      include: { votes: { orderBy: { createdAt: "asc" } } },
    });
    expect(match?.status).toBe("playing");
    expect(match?.votes.at(-1)).toMatchObject({ result: "failed" });
    expect(match?.votes.at(-1)?.resolvedAt).not.toBeNull();

    const view = await liveState(matchId, guest!);
    expect(view.vote).toBeNull();

    const secondLeft = await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect(secondLeft.body.result).toBe("abandoned");
    const remaining = await prisma.match.findUnique({ where: { id: matchId } });
    expect(remaining?.status).toBe("abandoned");
    expect(remaining?.abandonReason).toBe("lastHumanLeft");
  });

  it("lets the original player reclaim a seat taken over by AI while playing", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host, guest] = sessions;
    const before = await liveState(matchId, host!);
    const seat = before.state.players.findIndex((player) => player.name === guest!.name);
    expect(seat).toBeGreaterThanOrEqual(0);

    await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    expect((await prisma.matchParticipant.findFirst({ where: { matchId, seatIndex: seat } }))?.isAi).toBe(true);

    const reclaimed = await guest!.agent.post(`/api/matches/${matchId}/reclaim`).expect(200);
    expect(reclaimed.body).toMatchObject({ matchId, seatIndex: seat, playerCount: 3 });

    const seatRow = await prisma.matchParticipant.findFirst({ where: { matchId, seatIndex: seat } });
    expect(seatRow).toMatchObject({
      isHuman: true,
      isAi: false,
      userId: guest!.userId,
      replacedByAiAt: null,
      replacedFromUserId: null,
    });
    const seatInfo = await guest!.agent.get(`/api/matches/${matchId}/seat`).expect(200);
    expect(seatInfo.body.status).toBe("seated");
    const after = await liveState(matchId, host!);
    expect(after.state.players[seat]?.isHuman).toBe(true);

    // After leaving again, reclaiming is still possible until the match ends.
    await guest!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    await host!.agent.post(`/api/matches/${matchId}/leave`).expect(200);
    const abandoned = await prisma.match.findUnique({ where: { id: matchId } });
    expect(abandoned?.status).toBe("abandoned");
    expect(abandoned?.abandonReason).toBe("lastHumanLeft");
    const tooLate = await guest!.agent.post(`/api/matches/${matchId}/reclaim`).expect(409);
    expect(tooLate.body.code).toBe("MATCH_NOT_PLAYING");
  });

  it("reports the idle deadline in the live state for the current human actor", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;
    const res = await host!.agent.get(`/api/matches/${matchId}/state`).expect(200);
    expect(typeof res.body.idleDeadlineAt).toBe("string");
    expect(new Date(res.body.idleDeadlineAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("abandons a two-player match with a reason when an idle player's deadline passes", async () => {
    process.env.ONLINE_IDLE_MS = "80";
    const { sessions, matchId } = await startedMatch(2);
    const [host] = sessions;
    await liveState(matchId, host!);
    await expect
      .poll(async () => (await prisma.match.findUnique({ where: { id: matchId } }))?.status, {
        timeout: 3000,
      })
      .toBe("abandoned");
    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.abandonReason).toBe("lastHumanIdle");
  });

  it("reloads the live state when another server appended events", async () => {
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;
    await liveState(matchId, host!);
    const cached = await getLiveState(matchId);
    expect(cached.eventCount).toBe(0);
    const actor = getActorIndex(cached.state)!;
    const actorSession = sessions.find((session) => session.name === cached.state.players[actor]!.name)!;
    const action = getLegalActions(cached.state)[0]!;
    const next = applyAction(cached.state, action);
    const meta = describeActionContext(cached.state)!;
    await prisma.matchEvent.create({
      data: {
        matchId,
        seq: 1,
        round: meta.round,
        phaseType: meta.phaseType,
        activeRole: meta.activeRole,
        actorSeatIndex: meta.actorSeatIndex,
        actorUserId: actorSession.userId,
        action: action as unknown as Prisma.InputJsonValue,
      },
    });

    const fresh = await liveState(matchId, host!);
    expect(fresh.eventCount).toBe(1);
    expect(fresh.state.phase).toEqual(next.phase);
    expect(fresh.state.activeRole).toBe(next.activeRole);
    expect(fresh.state.players[actor]!.doubloons).toBe(next.players[actor]!.doubloons);

    const nextActor = getActorIndex(next)!;
    const nextSession = sessions.find((session) => session.name === next.players[nextActor]!.name)!;
    const applied = await applyLiveAction({
      matchId,
      identity: { userId: nextSession.userId },
      action: getLegalActions(next)[0]!,
    });
    expect(applied.eventCount).toBe(2);
  });

  it("pauses the idle timer during a vote and resumes with the remaining time", async () => {
    process.env.ONLINE_IDLE_MS = "4000";
    process.env.ONLINE_VOTE_MS = "6000";
    const { sessions, matchId } = await startedMatch(3);
    const [host, guest] = sessions;
    const before = await liveState(matchId, host!);
    const actor = getActorIndex(before.state);
    expect(actor).not.toBeNull();
    const start = Date.now();
    const isAi = async () =>
      (await prisma.matchParticipant.findFirst({ where: { matchId, seatIndex: actor! } }))?.isAi ?? false;

    // One second into the idle window, pause the turn with an open vote.
    await sleepUntil(start + 1000);
    await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);
    // Past the original 4s deadline the seat is still human while voting.
    await sleepUntil(start + 4600);
    expect(await isAi()).toBe(false);

    await guest!.agent
      .post(`/api/matches/${matchId}/end-vote/vote`)
      .send({ choice: "oppose" })
      .expect(200);
    // Resumes with ~3s remaining, so still human after 1.4s.
    await sleepUntil(start + 6000);
    expect(await isAi()).toBe(false);
    // Taken over before a fresh full 4s window would expire (~8.6s).
    await sleepUntil(start + 8000);
    expect(await isAi()).toBe(true);
  }, 15_000);

  it("restores idle takeover after a simulated server restart", async () => {
    process.env.ONLINE_IDLE_MS = "80";
    process.env.ONLINE_AI_DELAY_MS = "15";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;
    const actor = getActorIndex((await liveState(matchId, host!)).state);
    expect(actor).not.toBeNull();

    clearAllMatchTimers();
    await reconcileOnlineMatches();

    let participant = null;
    let events = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      participant = await prisma.matchParticipant.findFirst({
        where: { matchId, seatIndex: actor! },
      });
      events = await prisma.matchEvent.count({ where: { matchId } });
      if (participant?.isAi && events > 0) break;
      await sleep(25);
    }

    expect(participant).toMatchObject({ isHuman: false, isAi: true });
    expect(events).toBeGreaterThan(0);
  });

  it("resolves an expired vote after a simulated server restart", async () => {
    process.env.ONLINE_VOTE_MS = "120";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;

    await host!.agent.post(`/api/matches/${matchId}/end-vote`).expect(201);
    clearAllMatchTimers();
    await sleep(250);

    const before = await prisma.matchVote.findFirst({
      where: { matchId },
      orderBy: { createdAt: "desc" },
    });
    expect(before?.result).toBeNull();
    expect((await prisma.match.findUnique({ where: { id: matchId } }))?.status).toBe("playing");

    await reconcileOnlineMatches();

    await expect
      .poll(
        async () =>
          (
            await prisma.matchVote.findFirst({
              where: { matchId },
              orderBy: { createdAt: "desc" },
            })
          )?.result,
        { timeout: 3000 },
      )
      .toBe("passed");
    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("finished");
  });

  it("finalizes an already finished game left in playing after a crash", async () => {
    const { matchId } = await startedMatch(2);
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      include: { participants: { orderBy: { seatIndex: "asc" } } },
    });
    expect(match).not.toBeNull();
    const names = match!.participants.map((participant) => participant.nickname);
    let state = createInitialState({
      playerCount: 2,
      difficulty: "balanced",
      seed: match!.seed,
      humanName: match!.humanName,
      seatNames: names,
    });
    const events: Prisma.MatchEventCreateManyInput[] = [];
    const agent = new HeuristicAgent();
    while (!state.gameOver && events.length < 5000) {
      const meta = describeActionContext(state);
      if (!meta) break;
      const legal = getLegalActions(state);
      if (legal.length === 0) break;
      const actor = getActorIndex(state)!;
      const action = await agent.chooseAction({
        state,
        legalActions: legal,
        playerId: state.players[actor]!.id,
      });
      events.push({
        matchId,
        seq: events.length + 1,
        round: meta.round,
        phaseType: meta.phaseType,
        activeRole: meta.activeRole,
        actorSeatIndex: meta.actorSeatIndex,
        actorUserId: null,
        action: action as unknown as Prisma.InputJsonValue,
      });
      state = applyAction(state, action);
    }
    expect(state.gameOver).toBe(true);
    await prisma.matchEvent.createMany({ data: events });

    clearAllMatchTimers();
    await reconcileOnlineMatches();

    await expect
      .poll(async () => (await prisma.match.findUnique({ where: { id: matchId } }))?.status, {
        timeout: 5000,
      })
      .toBe("finished");
    const stored = await prisma.match.findUnique({ where: { id: matchId } });
    expect(stored?.verified).toBe(true);
    expect(stored?.endReason).toBeTruthy();
  }, 15_000);

  it("survives a transient database error in a timer callback and retries takeover", async () => {
    process.env.ONLINE_IDLE_MS = "80";
    process.env.ONLINE_AI_DELAY_MS = "60000";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;
    const actor = getActorIndex((await liveState(matchId, host!)).state)!;
    const delegate = prisma.matchParticipant;
    const original = delegate.update;
    let failures = 1;
    (delegate as unknown as { update: typeof original }).update = ((args: Parameters<typeof original>[0]) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("transient database failure"));
      }
      return original.call(delegate, args);
    }) as unknown as typeof original;
    try {
      await expect
        .poll(
          async () =>
            (await prisma.matchParticipant.findFirst({ where: { matchId, seatIndex: actor } }))?.isAi,
          { timeout: 3000 },
        )
        .toBe(true);
    } finally {
      (delegate as unknown as { update: typeof original }).update = original;
    }
  });

  it("retries arming the runtime after a transient database error", async () => {
    process.env.ONLINE_IDLE_MS = "120";
    process.env.ONLINE_RETRY_MS = "100";
    process.env.ONLINE_AI_DELAY_MS = "60000";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;
    const actor = getActorIndex((await liveState(matchId, host!)).state)!;
    clearAllMatchTimers();
    const delegate = prisma.match;
    const original = delegate.findUnique;
    let failures = 1;
    (delegate as unknown as { findUnique: typeof original }).findUnique = ((args: Parameters<typeof original>[0]) => {
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("transient database failure"));
      }
      return original.call(delegate, args);
    }) as unknown as typeof original;
    try {
      const result = await ensureRuntime(matchId);
      expect(result.idleDeadlineAt).toBeNull();
      await expect
        .poll(
          async () =>
            (await prisma.matchParticipant.findFirst({ where: { matchId, seatIndex: actor } }))?.isAi,
          { timeout: 3000 },
        )
        .toBe(true);
    } finally {
      (delegate as unknown as { findUnique: typeof original }).findUnique = original;
    }
  });

  it("takes over an idle acting seat with AI and lets the AI act", async () => {
    process.env.ONLINE_IDLE_MS = "80";
    process.env.ONLINE_AI_DELAY_MS = "15";
    const { sessions, matchId } = await startedMatch(3);
    const [host] = sessions;

    const before = await liveState(matchId, host!);
    const actor = getActorIndex(before.state);
    expect(actor).not.toBeNull();

    let participant = null;
    let events = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      participant = await prisma.matchParticipant.findFirst({
        where: { matchId, seatIndex: actor! },
      });
      events = await prisma.matchEvent.count({ where: { matchId } });
      if (participant?.isAi && events > 0) break;
      await sleep(25);
    }

    expect(participant).toMatchObject({ isHuman: false, isAi: true, userId: null });
    expect(events).toBeGreaterThan(0);
    const match = await prisma.match.findUnique({ where: { id: matchId } });
    expect(match?.status).toBe("playing");
  });
});
