import http from "node:http";
import type { AddressInfo } from "node:net";
import { io as ioc, type Socket } from "socket.io-client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  applyAction,
  createInitialState,
  getActorIndex,
  getLegalActions,
  type Action,
  type GameState,
} from "../../../src/engine";
import { createApp } from "../app";
import { prisma } from "../db";
import { describeActionContext } from "../matches/replay";
import { prepareIntegrationDb, resetIntegrationDb, testApp, userAgent, userSession } from "../test/harness";
import { attachGameServer } from "./gameServer";
import { clearAllMatchTimers } from "./matchRuntime";
import { clearLiveMatches } from "./liveMatches";

const ready = await prepareIntegrationDb();

const SEED = 11;
const NAMES = ["__sk__a", "__sk__b", "__sk__c"];

function mayorStart(): { chooseMayor: Action; afterChoose: GameState } {
  const start = createInitialState({
    playerCount: 3,
    difficulty: "balanced",
    seed: SEED,
    humanName: NAMES[0]!,
    seatNames: NAMES,
  });
  const slot = start.roles.find((role) => role.role === "mayor");
  if (!slot) throw new Error("no mayor role");
  const chooseMayor: Action = { type: "chooseRole", roleId: slot.id };
  const afterChoose = applyAction(start, chooseMayor);
  if (getActorIndex(afterChoose) !== 0) throw new Error("seat 0 should assign colonists");
  return { chooseMayor, afterChoose };
}

function toggleMayorAction(state: GameState): Action {
  const legal = getLegalActions(state);
  const place = legal.find(
    (action): action is Extract<Action, { type: "mayorPlace" }> =>
      action.type === "mayorPlace" && action.target.kind === "island",
  );
  if (place) return place;
  const remove = legal.find(
    (action): action is Extract<Action, { type: "mayorRemove" }> =>
      action.type === "mayorRemove" && action.target.kind === "island",
  );
  if (remove) return remove;
  throw new Error("no mayor toggle action");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openingSetup() {
  const start = createInitialState({
    playerCount: 3,
    difficulty: "balanced",
    seed: SEED,
    humanName: NAMES[0]!,
    seatNames: NAMES,
  });
  const actorSeat = getActorIndex(start);
  const legal = getLegalActions(start);
  const action = legal[0];
  if (actorSeat === null || !action) throw new Error("no opening action");
  return { start, actorSeat, action };
}

describe.skipIf(!ready)("socket play integration", () => {
  let server: http.Server;
  let io: ReturnType<typeof attachGameServer>;
  let port: number;
  let clients: Socket[];

  beforeAll(async () => {
    clients = [];
    server = http.createServer(createApp());
    io = attachGameServer(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    for (const client of clients) client.close();
    clients = [];
    clearAllMatchTimers();
    clearLiveMatches();
    delete process.env.ONLINE_IDLE_MS;
    delete process.env.ONLINE_AI_DELAY_MS;
    delete process.env.ONLINE_TURN_MAX_MS;
    delete process.env.ONLINE_RETRY_MS;
    await resetIntegrationDb();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      io.close(() => resolve());
    });
    await prisma.$disconnect();
  });

  function connect(cookie: string): Promise<Socket> {
    const socket = ioc(`http://127.0.0.1:${port}`, {
      extraHeaders: { cookie },
      reconnection: false,
    });
    clients.push(socket);
    return new Promise((resolve, reject) => {
      socket.once("connect", () => resolve(socket));
      socket.once("connect_error", (err) => reject(err));
    });
  }

  function waitFor<T>(socket: Socket, event: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), 8000);
      socket.once(event, (payload: T) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });
  }

  async function createOnlineMatch(userIds: Array<string | null>, aiSeats: number[] = []) {
    return prisma.match.create({
      data: {
        mode: "online",
        status: "playing",
        playerCount: 3,
        difficulty: "balanced",
        seed: SEED,
        humanName: NAMES[0]!,
        participants: {
          create: NAMES.map((nickname, seatIndex) => ({
            seatIndex,
            nickname,
            userId: userIds[seatIndex] ?? null,
            isHuman: !aiSeats.includes(seatIndex),
            isAi: aiSeats.includes(seatIndex),
          })),
        },
      },
      include: { participants: { orderBy: { seatIndex: "asc" } } },
    });
  }

  it("rejects socket connections without a session", async () => {
    const socket = ioc(`http://127.0.0.1:${port}`, { reconnection: false });
    clients.push(socket);
    const err = await new Promise<Error & { data?: { code?: string } }>((resolve) => {
      socket.once("connect_error", resolve);
    });
    expect(err.data?.code).toBe("LOGIN_REQUIRED");
  });

  it("rejects non-actor and illegal actions, applies a legal action, and redacts state", async () => {
    const { start, actorSeat, action } = openingSetup();
    expect(actorSeat).toBe(0);

    const guestA = await userSession(NAMES[0]!);
    const guestB = await userSession(NAMES[1]!);
    const match = await createOnlineMatch([guestA.userId, guestB.userId, null]);

    const clientA = await connect(guestA.cookie);
    const clientB = await connect(guestB.cookie);

    const watchA = waitFor<{ seatIndex: number; eventCount: number }>(clientA, "game:state");
    clientA.emit("game:watch", { matchId: match.id });
    const viewA = await watchA;
    expect(viewA.seatIndex).toBe(0);
    expect(viewA.eventCount).toBe(0);

    const watchB = waitFor<{ seatIndex: number }>(clientB, "game:state");
    clientB.emit("game:watch", { matchId: match.id });
    expect((await watchB).seatIndex).toBe(1);

    const notActor = waitFor<{ code?: string }>(clientB, "game:error");
    clientB.emit("game:action", { matchId: match.id, action });
    expect((await notActor).code).toBe("NOT_YOUR_TURN");

    const illegal = waitFor<{ code?: string }>(clientA, "game:error");
    clientA.emit("game:action", { matchId: match.id, action: { type: "mayorDone" } });
    expect((await illegal).code).toBe("ILLEGAL_ACTION");

    const nextState = applyAction(start, action);
    const stateA = waitFor<Record<string, unknown>>(clientA, "game:state");
    const stateB = waitFor<Record<string, unknown>>(clientB, "game:state");
    clientA.emit("game:action", { matchId: match.id, action });
    const [broadcastA, broadcastB] = await Promise.all([stateA, stateB]);

    for (const broadcast of [broadcastA, broadcastB]) {
      expect(broadcast.matchId).toBe(match.id);
      expect(broadcast.eventCount).toBe(1);
      const state = broadcast.state as Record<string, unknown>;
      expect(state.plantationDeck).toEqual([]);
      expect(state.plantationDeckCount).toBe(nextState.plantationDeck.length);
      expect(state.plantationDiscard).toEqual([]);
      expect("rng" in state).toBe(false);
      expect(state.phase).toEqual(nextState.phase);
      const legalActions = broadcast.legalActions as Action[];
      expect(Array.isArray(legalActions)).toBe(true);
      expect(legalActions.length).toBeGreaterThan(0);
    }

    const stored = await prisma.matchEvent.findUnique({
      where: { matchId_seq: { matchId: match.id, seq: 1 } },
    });
    const meta = describeActionContext(start);
    expect(stored).not.toBeNull();
    expect(stored!.actorSeatIndex).toBe(meta!.actorSeatIndex);
    expect(stored!.round).toBe(meta!.round);
    expect(stored!.phaseType).toBe(meta!.phaseType);
    expect(stored!.action).toEqual(action);
  });

  it("serializes a player leaving with a live action", async () => {
    const { action } = openingSetup();
    const userA = await userSession(NAMES[0]!);
    const userB = await userSession(NAMES[1]!);
    const match = await createOnlineMatch([userA.userId, userB.userId, null]);

    const clientA = await connect(userA.cookie);
    const clientB = await connect(userB.cookie);
    const watchA = waitFor(clientA, "game:state");
    clientA.emit("game:watch", { matchId: match.id });
    await watchA;
    const watchB = waitFor(clientB, "game:state");
    clientB.emit("game:watch", { matchId: match.id });
    await watchB;

    // Hold a row lock on Match so the action's MatchEvent insert blocks on the
    // foreign-key check. While the action is in flight, leaving must wait on
    // the per-match lock instead of running concurrently.
    let acquired!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    let release!: () => void;
    const lockReleased = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Match" WHERE "id" = ${match.id} FOR UPDATE`;
      acquired();
      await lockReleased;
    });
    try {
      await lockAcquired;
      const acted = new Promise<{ eventCount: number }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout waiting for eventCount 1")), 8000);
        clientA.on("game:state", (payload: { eventCount?: number }) => {
          if (payload.eventCount !== 1) return;
          clearTimeout(timer);
          resolve(payload as { eventCount: number });
        });
      });
      clientA.emit("game:action", { matchId: match.id, action });
      await new Promise((resolve) => setTimeout(resolve, 300));

      let leaveSettled = false;
      const leave = userB.agent.post(`/api/matches/${match.id}/leave`).then((response) => {
        leaveSettled = true;
        return response;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(leaveSettled).toBe(false);

      release();
      await holder;
      const [state, left] = await Promise.all([acted, leave]);
      expect(state.eventCount).toBe(1);
      expect(left.status).toBe(200);
      expect(left.body.result).toBe("ai");
    } finally {
      release();
      await holder.catch(() => undefined);
    }

    const stored = await prisma.match.findUnique({
      where: { id: match.id },
      include: { participants: { orderBy: { seatIndex: "asc" } } },
    });
    expect(stored?.status).toBe("playing");
    expect(stored?.participants[1]).toMatchObject({ isHuman: false, isAi: true, userId: null });
    expect(await prisma.matchEvent.count({ where: { matchId: match.id } })).toBe(1);
  });

  it("rejects game actions while an end vote is open", async () => {
    const { action } = openingSetup();
    const userA = await userSession(NAMES[0]!);
    const userB = await userSession(NAMES[1]!);
    const match = await createOnlineMatch([userA.userId, userB.userId, null]);

    const clientA = await connect(userA.cookie);
    const clientB = await connect(userB.cookie);
    const watchA = waitFor(clientA, "game:state");
    clientA.emit("game:watch", { matchId: match.id });
    await watchA;
    const watchB = waitFor(clientB, "game:state");
    clientB.emit("game:watch", { matchId: match.id });
    await watchB;

    const vote = waitFor<{ vote: { status: string } }>(clientA, "game:vote");
    await userA.agent.post(`/api/matches/${match.id}/end-vote`).expect(201);
    expect((await vote).vote.status).toBe("open");

    const error = waitFor<{ code?: string }>(clientA, "game:error");
    clientA.emit("game:action", { matchId: match.id, action });
    expect((await error).code).toBe("VOTE_IN_PROGRESS");
    expect(await prisma.matchEvent.count({ where: { matchId: match.id } })).toBe(0);
  });

  it("requires a game action after a failed end vote", async () => {
    const { action } = openingSetup();
    const userA = await userSession(NAMES[0]!);
    const userB = await userSession(NAMES[1]!);
    const match = await createOnlineMatch([userA.userId, userB.userId, null], [2]);
    const clientA = await connect(userA.cookie);

    await userA.agent.post(`/api/matches/${match.id}/end-vote`).expect(201);
    const failed = await userB.agent
      .post(`/api/matches/${match.id}/end-vote/vote`)
      .send({ choice: "oppose" })
      .expect(200);
    expect(failed.body.status).toBe("failed");

    const blocked = await userA.agent.post(`/api/matches/${match.id}/end-vote`).expect(409);
    expect(blocked.body.code).toBe("VOTE_REQUIRES_ACTION");

    const acted = new Promise<{ eventCount: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for eventCount 1")), 8000);
      clientA.on("game:state", (payload: { eventCount?: number }) => {
        if (payload.eventCount !== 1) return;
        clearTimeout(timer);
        resolve(payload as { eventCount: number });
      });
    });
    clientA.emit("game:action", { matchId: match.id, action });
    expect((await acted).eventCount).toBe(1);

    const started = await userA.agent.post(`/api/matches/${match.id}/end-vote`).expect(201);
    expect(started.body.status).toBe("open");
  });

  it("keeps online matches server-authoritative over HTTP", async () => {
    const { action } = openingSetup();
    const guestA = await userSession(NAMES[0]!);
    const guestB = await userSession(NAMES[1]!);
    const match = await createOnlineMatch([guestA.userId, guestB.userId, null]);

    const anonymous = await testApp()
      .post(`/api/matches/${match.id}/events`)
      .send({ playToken: "ignored", events: [{ seq: 1, action }] })
      .expect(401);
    expect(anonymous.body.code).toBe("AUTH_REQUIRED");

    const write = await guestB.agent
      .post(`/api/matches/${match.id}/events`)
      .send({ playToken: "ignored", events: [{ seq: 1, action }] })
      .expect(409);
    expect(write.body.code).toBe("MATCH_SERVER_AUTHORITATIVE");

    const state = await guestB.agent.get(`/api/matches/${match.id}/state`).expect(200);
    expect(state.body.seatIndex).toBe(1);
    expect(state.body.playToken).toBeUndefined();
    expect(state.body.state.plantationDeck).toEqual([]);
    expect(state.body.state.plantationDeckCount).toBeGreaterThan(0);
    expect("rng" in state.body.state).toBe(false);
    expect(Array.isArray(state.body.legalActions)).toBe(true);

    const stranger = await userAgent("__sk__stranger");
    const forbidden = await stranger.get(`/api/matches/${match.id}/state`).expect(403);
    expect(forbidden.body.code).toBe("MATCH_FORBIDDEN");

    expect(guestA.userId).not.toBe(guestB.userId);
  });

  it("resets the idle timer after a human action in the same phase", async () => {
    process.env.ONLINE_IDLE_MS = "1200";
    process.env.ONLINE_AI_DELAY_MS = "60000";
    const userA = await userSession(NAMES[0]!);
    const userB = await userSession(NAMES[1]!);
    const userC = await userSession(NAMES[2]!);
    const match = await createOnlineMatch([userA.userId, userB.userId, userC.userId]);
    const client = await connect(userA.cookie);
    const watch = waitFor<{ seatIndex: number; eventCount: number }>(client, "game:state");
    client.emit("game:watch", { matchId: match.id });
    await watch;

    const { chooseMayor, afterChoose } = mayorStart();
    const firstState = waitFor<{ eventCount: number; idleDeadlineAt?: string | null; state: GameState }>(
      client,
      "game:state",
    );
    client.emit("game:action", { matchId: match.id, action: chooseMayor });
    const first = await firstState;
    expect(first.eventCount).toBe(1);
    expect(first.state.phase.type).toBe("mayorAssign");
    expect(typeof first.idleDeadlineAt).toBe("string");
    const firstDeadline = new Date(first.idleDeadlineAt!).getTime();

    await sleep(500);
    const place = toggleMayorAction(afterChoose);
    const secondState = waitFor<{ eventCount: number; idleDeadlineAt?: string | null }>(client, "game:state");
    client.emit("game:action", { matchId: match.id, action: place });
    const second = await secondState;
    expect(second.eventCount).toBe(2);
    expect(typeof second.idleDeadlineAt).toBe("string");
    expect(new Date(second.idleDeadlineAt!).getTime()).toBeGreaterThan(firstDeadline);

    // More than the 1.2s idle window has passed since the phase started, but
    // only 0.9s since the action, so the seat must still be human.
    await sleep(900);
    const stillHuman = await prisma.matchParticipant.findFirst({
      where: { matchId: match.id, seatIndex: 0 },
    });
    expect(stillHuman?.isAi).toBe(false);
    await expect
      .poll(
        async () =>
          (await prisma.matchParticipant.findFirst({ where: { matchId: match.id, seatIndex: 0 } }))?.isAi,
        { timeout: 2500 },
      )
      .toBe(true);
  }, 15_000);

  it("caps a phase at ONLINE_TURN_MAX_MS even while the player keeps acting", async () => {
    process.env.ONLINE_IDLE_MS = "2500";
    process.env.ONLINE_TURN_MAX_MS = "5000";
    process.env.ONLINE_AI_DELAY_MS = "60000";
    const userA = await userSession(NAMES[0]!);
    const userB = await userSession(NAMES[1]!);
    const userC = await userSession(NAMES[2]!);
    const match = await createOnlineMatch([userA.userId, userB.userId, userC.userId]);
    const client = await connect(userA.cookie);
    const watch = waitFor<{ seatIndex: number }>(client, "game:state");
    client.emit("game:watch", { matchId: match.id });
    await watch;

    const { chooseMayor, afterChoose } = mayorStart();
    const firstState = waitFor<{ eventCount: number }>(client, "game:state");
    client.emit("game:action", { matchId: match.id, action: chooseMayor });
    await firstState;
    const phaseStart = Date.now();
    let state = afterChoose;
    let eventCount = 1;

    for (const target of [800, 1600, 2400, 3200, 4000]) {
      await sleep(Math.max(0, phaseStart + target - Date.now()));
      const action = toggleMayorAction(state);
      const nextState = applyAction(state, action);
      const broadcast = waitFor<{ eventCount: number }>(client, "game:state");
      client.emit("game:action", { matchId: match.id, action });
      const payload = await broadcast;
      eventCount += 1;
      expect(payload.eventCount).toBe(eventCount);
      state = nextState;
    }

    // Last action at ~4s would allow a fresh 2.5s idle window, but the 5s
    // phase cap takes over.
    await sleep(Math.max(0, phaseStart + 5800 - Date.now()));
    const seat = await prisma.matchParticipant.findFirst({
      where: { matchId: match.id, seatIndex: 0 },
    });
    expect(seat?.isAi).toBe(true);
  }, 15_000);

  it("does not postpone an AI turn when clients keep sending game:watch", async () => {
    process.env.ONLINE_AI_DELAY_MS = "700";
    const userA = await userSession(NAMES[0]!);
    const match = await createOnlineMatch([userA.userId, null, null], [1, 2]);
    const client = await connect(userA.cookie);
    const watch = waitFor<{ seatIndex: number }>(client, "game:state");
    client.emit("game:watch", { matchId: match.id });
    await watch;

    const start = createInitialState({
      playerCount: 3,
      difficulty: "balanced",
      seed: SEED,
      humanName: NAMES[0]!,
      seatNames: NAMES,
    });
    const builderSlot = start.roles.find((role) => role.role === "builder");
    if (!builderSlot) throw new Error("no builder role");
    const chooseBuilder: Action = { type: "chooseRole", roleId: builderSlot.id };
    const afterChoose = applyAction(start, chooseBuilder);
    const pass = getLegalActions(afterChoose).find(
      (action): action is Extract<Action, { type: "builderBuild" }> =>
        action.type === "builderBuild" && action.buildingId === null,
    );
    if (!pass) throw new Error("no builder pass");
    expect(getActorIndex(applyAction(afterChoose, pass))).toBe(1);

    const chosen = waitFor<{ eventCount: number }>(client, "game:state");
    client.emit("game:action", { matchId: match.id, action: chooseBuilder });
    expect((await chosen).eventCount).toBe(1);
    const passed = waitFor<{ eventCount: number }>(client, "game:state");
    client.emit("game:action", { matchId: match.id, action: pass });
    expect((await passed).eventCount).toBe(2);

    const until = Date.now() + 1600;
    while (Date.now() < until) {
      client.emit("game:watch", { matchId: match.id });
      await sleep(100);
    }
    expect(await prisma.matchEvent.count({ where: { matchId: match.id } })).toBeGreaterThan(2);
  }, 10_000);
});
