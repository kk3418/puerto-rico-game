import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import { formatEndReason, formatLogEntry } from "../i18n/format";
import {
  abandonMatch,
  castEndVote,
  finishMatch,
  getEndVote,
  getMatch,
  getMatchSeat,
  leaveMatch,
  reclaimSeat,
  startEndVote,
} from "../api/matches";
import { ApiError } from "../api/client";
import { formatApiError } from "../api/errorMessage";
import { clearLastMatchId } from "../api/auth";
import { getGameSocket } from "../api/socket";
import type {
  OnlineErrorPayload,
  OnlineOverPayload,
  OnlineSeatPayload,
  OnlineStatePayload,
  OnlineVotePayload,
  OnlineVoteView,
  VoteChoice,
} from "../api/types";
import { HeuristicAgent, HumanAgent, dispatchAction, type PlayerAgent } from "../agents";
import {
  chosenRoleFor,
  cloneViaJson,
  createInitialState,
  getActorIndex,
  getLegalActions,
  type Action,
  type Difficulty,
  type GameState,
  type PlayerCount,
  type ScoreBreakdown,
} from "../engine";
import { ActionPanel } from "./ActionPanel";
import { Board } from "./Board";
import { EndScreen } from "./EndScreen";
import { PlayerBoard } from "./PlayerBoard";
import { Dialog } from "./Dialog";
import { LanguageSelect } from "./LanguageSelect";
import { phasePrompt } from "./labels";
import { scoresFromMatchSummary, sortScores } from "./matchScores";
import { useMatchSync } from "./useMatchSync";
import { mergeVote } from "./voteState";
import { PLAYER_BOARD_PANEL_ID, PlayerSeats, seatTabOrder } from "./PlayerSeats";
import "./GameScreen.css";

export function GameScreen({
  matchId,
  playerCount,
  difficulty,
  seed,
  nickname,
  initialState,
  nextSeq,
  playToken,
  online = false,
  onExit,
}: {
  matchId: string;
  playerCount: PlayerCount;
  difficulty: Difficulty;
  seed: number;
  nickname: string;
  initialState?: GameState;
  nextSeq: number;
  playToken?: string;
  online?: boolean;
  onExit: () => void;
}) {
  const { t } = useTranslation();
  const humanRef = useRef(new HumanAgent());
  const startRef = useRef<GameState | null>(null);
  if (!startRef.current && !online) {
    startRef.current = initialState
      ? cloneViaJson(initialState)
      : createInitialState({ playerCount, difficulty, seed, humanName: nickname });
  }
  const [state, setState] = useState<GameState | null>(startRef.current);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [busy, setBusy] = useState(false);
  const [awaitingHuman, setAwaitingHuman] = useState(false);
  const [turnSeat, setTurnSeat] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialog, setDialog] = useState<null | "leave" | "end">(null);
  const [logOpen, setLogOpen] = useState(false);
  const [selectedPlayerIndex, setSelectedPlayerIndex] = useState(() =>
    startRef.current ? Math.max(0, startRef.current.players.findIndex((p) => p.isHuman)) : 0,
  );
  const logRef = useRef<HTMLElement>(null);
  const logToggleRef = useRef<HTMLButtonElement>(null);
  const logListRef = useRef<HTMLOListElement>(null);
  const [serverScores, setServerScores] = useState<ScoreBreakdown[] | null>(null);
  const [serverReason, setServerReason] = useState<string | null>(null);
  const [verified, setVerified] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [seatIndex, setSeatIndex] = useState<number | null>(null);
  const [serverLegal, setServerLegal] = useState<Action[]>([]);
  const [connected, setConnected] = useState(true);
  const [onlineOver, setOnlineOver] = useState<{ reason: string | null } | null>(null);
  const [vote, setVote] = useState<OnlineVoteView | null>(null);
  const [voteBusy, setVoteBusy] = useState(false);
  const [voteError, setVoteError] = useState<string | null>(null);
  const [seatNotice, setSeatNotice] = useState<string | null>(null);
  const [removed, setRemoved] = useState<"leave" | "idle" | "taken" | null>(null);
  const [reclaimBusy, setReclaimBusy] = useState(false);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [idleDeadlineAt, setIdleDeadlineAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const voteOpen = online && vote?.status === "open";
  const seatIndexRef = useRef<number | null>(null);
  seatIndexRef.current = seatIndex;
  const { enqueue, flush, pending, syncError } = useMatchSync(matchId, nextSeq, playToken ?? "");

  const enqueueRef = useRef(enqueue);
  enqueueRef.current = enqueue;

  const recoverMissingMatch = useCallback(async () => {
    try {
      const seat = await getMatchSeat(matchId);
      if (seat.status === "replaced" && seat.matchStatus === "playing") {
        setRemoved("taken");
        setVote(null);
        setIdleDeadlineAt(null);
        return;
      }
      if (seat.status === "replaced" && seat.matchStatus === "abandoned") {
        clearLastMatchId();
        setVote(null);
        setIdleDeadlineAt(null);
        setRemoved(null);
        setOnlineOver({ reason: seat.abandonReason ?? null });
        return;
      }
      const match = await getMatch(matchId);
      if (match.status === "finished") {
        const scores = scoresFromMatchSummary(match);
        if (scores) {
          setServerScores(scores);
          setServerReason(match.endReason);
          setVerified(match.verified);
          clearLastMatchId();
          setVote(null);
          setIdleDeadlineAt(null);
          setRemoved(null);
          return;
        }
      }
      if (match.status === "abandoned") {
        clearLastMatchId();
        setVote(null);
        setIdleDeadlineAt(null);
        setRemoved(null);
        setOnlineOver({ reason: match.abandonReason ?? null });
        return;
      }
      setError(formatApiError(new ApiError(0, "", "MATCH_NOT_PLAYING")));
    } catch {
      clearLastMatchId();
      onExit();
    }
  }, [matchId, onExit]);

  useEffect(() => {
    if (online) return;
    const human = humanRef.current;
    const initial = stateRef.current;
    if (!initial) return;
    let cancelled = false;
    let delayTimer: ReturnType<typeof setTimeout> | undefined;
    let delayResolve: (() => void) | undefined;
    const agents: Record<string, PlayerAgent> = {};
    for (const p of initial.players) {
      agents[p.id] = p.isHuman ? human : new HeuristicAgent();
    }

    async function loop(start: GameState) {
      let current = start;
      while (!cancelled && !current.gameOver) {
        const idx = getActorIndex(current);
        if (idx === null) break;
        const player = current.players[idx]!;
        const legal = getLegalActions(current);
        if (legal.length === 0) {
          throw new Error(
            i18n.t("noLegalAction", { ns: "game", name: player.name, phase: current.phase.type }),
          );
        }
        const agent = agents[player.id];
        if (!agent) {
          throw new Error(i18n.t("missingAgent", { ns: "game", id: player.id }));
        }
        setTurnSeat(idx);
        if (player.isHuman) {
          setBusy(false);
          setAwaitingHuman(true);
          setState(current);
        } else {
          setBusy(true);
          setAwaitingHuman(false);
        }
        const action = await agent.chooseAction({
          state: current,
          legalActions: legal,
          playerId: player.id,
        });
        setAwaitingHuman(false);
        if (cancelled) return;
        const before = current;
        current = await dispatchAction(current, action, player.id);
        if (cancelled) return;
        enqueueRef.current(before, action, idx);
        setState(current);
        const pause = agent.tablePauseAfterActionMs?.() ?? 0;
        if (pause > 0) {
          await delay(pause);
        }
        if (cancelled) return;
      }
      setBusy(false);
      setAwaitingHuman(false);
    }

    void loop(initial).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : formatApiError(err);
      if (!cancelled && message !== "cancelled") {
        console.error(err);
        setError(formatApiError(err, message));
        setBusy(false);
        setAwaitingHuman(false);
      }
    });

    function delay(ms: number): Promise<void> {
      return new Promise((resolve) => {
        delayResolve = resolve;
        delayTimer = setTimeout(() => {
          delayTimer = undefined;
          delayResolve = undefined;
          resolve();
        }, ms);
      });
    }

    return () => {
      cancelled = true;
      if (delayTimer !== undefined) clearTimeout(delayTimer);
      delayResolve?.();
      human.cancel();
    };
  }, [difficulty, online, playerCount]);

  useEffect(() => {
    if (!online) return;
    const socket = getGameSocket();

    function watch() {
      socket.emit("game:watch", { matchId });
    }
    function onConnect() {
      setConnected(true);
      watch();
    }
    function onState(payload: OnlineStatePayload) {
      if (payload.matchId !== matchId) return;
      setState(payload.state);
      setServerLegal(payload.legalActions);
      if (payload.vote !== undefined) {
        setVote((previous) => mergeVote(previous, payload.vote ?? null));
      }
      if (payload.idleDeadlineAt !== undefined) {
        setIdleDeadlineAt(payload.idleDeadlineAt ?? null);
      }
      if (typeof payload.seatIndex === "number") {
        setSeatIndex((prev) => prev ?? payload.seatIndex!);
      }
    }
    function onVote(payload: OnlineVotePayload) {
      if (payload.matchId !== matchId) return;
      setVote((previous) => mergeVote(previous, payload.vote));
      if (payload.vote.status === "open") setDialog(null);
    }
    function onSeat(payload: OnlineSeatPayload) {
      if (payload.matchId !== matchId) return;
      if (payload.seatIndex === seatIndexRef.current) {
        setRemoved(payload.reason);
        setVote(null);
        setIdleDeadlineAt(null);
        setReclaimError(null);
        return;
      }
      setSeatNotice(
        t("seatReplaced", {
          ns: "game",
          seat: payload.seatIndex + 1,
          reason: payload.reason === "idle" ? t("seatIdleReason", { ns: "game" }) : t("seatLeaveReason", { ns: "game" }),
        }),
      );
    }
    function onOver(payload: OnlineOverPayload) {
      if (payload.matchId !== matchId) return;
      clearLastMatchId();
      setVote(null);
      setIdleDeadlineAt(null);
      setRemoved(null);
      if (payload.status === "finished" && payload.scores) {
        setServerScores(sortScores(payload.scores));
        setServerReason(payload.endReason ?? null);
        setVerified(true);
      } else {
        setOnlineOver({ reason: payload.abandonReason ?? null });
      }
    }
    function onGameError(payload: OnlineErrorPayload) {
      if (payload.code === "MATCH_NOT_PLAYING" || payload.code === "MATCH_FORBIDDEN") {
        void recoverMissingMatch();
        return;
      }
      setError(formatApiError(new ApiError(0, payload.error ?? "", payload.code, payload.params)));
    }
    function onDisconnect() {
      setConnected(false);
    }

    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onDisconnect);
    socket.on("game:state", onState);
    socket.on("game:vote", onVote);
    socket.on("game:seat", onSeat);
    socket.on("game:over", onOver);
    socket.on("game:error", onGameError);
    if (socket.connected) {
      watch();
    } else {
      setConnected(false);
    }
    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onDisconnect);
      socket.off("game:state", onState);
      socket.off("game:vote", onVote);
      socket.off("game:seat", onSeat);
      socket.off("game:over", onOver);
      socket.off("game:error", onGameError);
    };
  }, [online, matchId, recoverMissingMatch, t]);

  useEffect(() => {
    if (online && seatIndex !== null) setSelectedPlayerIndex(seatIndex);
  }, [online, seatIndex]);

  useEffect(() => {
    if (!voteOpen) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [vote?.id, voteOpen]);

  useEffect(() => {
    if (!online || !idleDeadlineAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [online, idleDeadlineAt]);

  const completeFinish = useCallback(async () => {
    if (online) throw new Error(i18n.t("matchEnded", { ns: "game" }));
    await flush();
    const result = await finishMatch(matchId);
    if (result.verified) clearLastMatchId();
    return result;
  }, [flush, matchId, online]);

  useEffect(() => {
    if (online || !state?.gameOver || !state?.scores) return;
    let cancelled = false;
    setFinishing(true);
    void (async () => {
      const result = await completeFinish();
      if (cancelled) return;
      setServerScores(result.scores);
      setServerReason(result.endReason);
      setVerified(result.verified);
    })()
      .catch((err: unknown) => {
        if (!cancelled) setFinishError(formatApiError(err));
      })
      .finally(() => {
        if (!cancelled) setFinishing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [completeFinish, online, state?.gameOver, state?.scores]);

  useEffect(() => {
    if (!logOpen) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setLogOpen(false);
    }
    function onPointer(event: PointerEvent) {
      const target = event.target as Node;
      if (logRef.current?.contains(target) || logToggleRef.current?.contains(target)) return;
      setLogOpen(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [logOpen]);

  useEffect(() => {
    if (error || syncError) setLogOpen(true);
  }, [error, syncError]);

  useEffect(() => {
    if (!logOpen) return;
    const list = logListRef.current;
    if (!list) return;
    list.scrollTop = list.scrollHeight;
  }, [logOpen, state?.log]);

  function onAct(action: Parameters<typeof dispatchAction>[1]) {
    if (online) {
      const current = stateRef.current;
      if (vote?.status === "open") {
        setError(i18n.t("votePausesGame", { ns: "game" }));
        return;
      }
      if (seatIndex === null || !current || getActorIndex(current) !== seatIndex) {
        setError(i18n.t("notYourTurn"));
        return;
      }
      getGameSocket().emit("game:action", { matchId, action });
      return;
    }
    try {
      humanRef.current.submit(action);
    } catch (err) {
      setError(formatApiError(err, i18n.t("actionFailed", { ns: "game" })));
    }
  }

  function onLeave() {
    setDialog("leave");
  }

  function onEnd() {
    setDialog("end");
  }

  async function onLeaveKeep() {
    try {
      await flush();
    } catch (err) {
      setError(formatApiError(err, i18n.t("leaveFailed", { ns: "game" })));
      return;
    }
    onExit();
  }

  async function onLeaveAbandon() {
    try {
      await flush().catch(() => undefined);
      if (!stateRef.current?.gameOver) {
        await abandonMatch(matchId);
      }
      clearLastMatchId();
    } catch (err) {
      setError(formatApiError(err, i18n.t("leaveFailed", { ns: "game" })));
      return;
    }
    onExit();
  }

  async function onLeaveMatch() {
    setVoteError(null);
    try {
      await leaveMatch(matchId);
      clearLastMatchId();
    } catch (err) {
      setError(formatApiError(err, i18n.t("leaveFailed", { ns: "game" })));
      return;
    }
    onExit();
  }

  async function onStartEndVote() {
    setVoteBusy(true);
    setVoteError(null);
    try {
      const next = await startEndVote(matchId);
      setVote((previous) => mergeVote(previous, next));
      setDialog(null);
    } catch (err) {
      setVoteError(formatApiError(err, i18n.t("endVoteFailed", { ns: "game" })));
    } finally {
      setVoteBusy(false);
    }
  }

  async function onCastVote(choice: VoteChoice) {
    setVoteBusy(true);
    setVoteError(null);
    try {
      const next = await castEndVote(matchId, choice);
      setVote((previous) => mergeVote(previous, next));
    } catch (err) {
      if (err instanceof ApiError && err.code === "VOTE_NOT_OPEN") {
        try {
          const latest = await getEndVote(matchId);
          setVote((previous) => mergeVote(previous, latest.vote));
        } catch {
          // Keep the error below if the latest vote cannot be loaded either.
        }
      }
      setVoteError(formatApiError(err, i18n.t("endVoteFailed", { ns: "game" })));
    } finally {
      setVoteBusy(false);
    }
  }

  async function onReclaimSeat() {
    setReclaimBusy(true);
    setReclaimError(null);
    try {
      await reclaimSeat(matchId);
      setRemoved(null);
      getGameSocket().emit("game:watch", { matchId });
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.code === "MATCH_NOT_PLAYING" || err.code === "SEAT_NOT_RECLAIMABLE")
      ) {
        await recoverMissingMatch();
      } else {
        setReclaimError(formatApiError(err, i18n.t("errors.SERVER_ERROR")));
      }
    } finally {
      setReclaimBusy(false);
    }
  }

  if (removed) {
    return (
      <div className="table">
        <Dialog
          title={t("removedTitle", { ns: "game" })}
          actions={
            <>
              <button
                type="button"
                className="text-btn"
                disabled={reclaimBusy}
                onClick={() => void onReclaimSeat()}
              >
                {reclaimBusy ? t("reclaimingSeat", { ns: "game" }) : t("reclaimSeat", { ns: "game" })}
              </button>
              <button type="button" className="text-btn" onClick={onExit}>
                {t("leave", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>
            {removed === "idle"
              ? t("removedIdle", { ns: "game" })
              : removed === "leave"
                ? t("removedLeave", { ns: "game" })
                : t("removedTaken", { ns: "game" })}
          </p>
          {reclaimError && <p className="error">{reclaimError}</p>}
        </Dialog>
      </div>
    );
  }

  if (onlineOver) {
    const message =
      onlineOver.reason === "lastHumanIdle"
        ? t("matchAbandonedIdle", { ns: "game" })
        : onlineOver.reason === "lastHumanLeave"
          ? t("matchAbandonedLeave", { ns: "game" })
          : onlineOver.reason === "notEnoughPlayers"
            ? t("matchAbandonedNotEnough", { ns: "game" })
            : t("errors.MATCH_ABANDONED");
    return (
      <div className="table">
        <Dialog
          title={t("matchEnded", { ns: "game" })}
          actions={
            <button type="button" className="text-btn" onClick={onExit}>
              {t("leave", { ns: "game" })}
            </button>
          }
        >
          <p>{message}</p>
        </Dialog>
      </div>
    );
  }

  if (!state && !(online && serverScores)) {
    return (
      <div className="setup">
        <div className="setup-sky" aria-hidden="true" />
        <div className="setup-island" aria-hidden="true" />
        <main className="setup-main">
          <p className="brand">{t("brand")}</p>
          <p>{t("waitingForState", { ns: "game" })}</p>
          {error && <p className="error">{error}</p>}
          <button type="button" className="text-btn" onClick={onExit}>
            {t("leave", { ns: "game" })}
          </button>
        </main>
      </div>
    );
  }

  if ((state?.gameOver && state.scores) || (online && serverScores)) {
    return (
      <EndScreen
        scores={serverScores ?? state?.scores ?? []}
        reason={formatEndReason(serverReason ?? state?.endReason ?? null, t)}
        verified={verified}
        finishing={finishing}
        finishError={finishError}
        onRetryFinish={() => {
          setFinishError(null);
          setFinishing(true);
          void completeFinish()
            .then((result) => {
              setServerScores(result.scores);
              setServerReason(result.endReason);
              setVerified(result.verified);
            })
            .catch((err: unknown) => setFinishError(formatApiError(err)))
            .finally(() => setFinishing(false));
        }}
        onAgain={onExit}
      />
    );
  }

  if (!state) return null;

  const legal = online ? serverLegal : getLegalActions(state);
  const currentTurnSeat = online ? getActorIndex(state) : turnSeat;
  const humanTurn = online
    ? seatIndex !== null && currentTurnSeat === seatIndex && !state.gameOver && !voteOpen
    : awaitingHuman && !busy;
  const idleDeadlineMs = idleDeadlineAt ? new Date(idleDeadlineAt).getTime() : null;
  const idleSeconds =
    online && humanTurn && !voteOpen && idleDeadlineMs !== null
      ? Math.max(0, Math.ceil((idleDeadlineMs - now) / 1000))
      : null;
  const idleWarning = idleSeconds !== null && idleSeconds <= 30;
  const youIndex = online
    ? (seatIndex ?? 0)
    : Math.max(0, state.players.findIndex((p) => p.isHuman));
  const selectedPlayer = state.players[selectedPlayerIndex] ?? state.players[youIndex]!;
  const selectedIsYou = selectedPlayerIndex === youIndex;
  const myBallot = online ? vote?.ballots.find((ballot) => ballot.seatIndex === seatIndex) : undefined;
  const voteSeconds = vote ? Math.max(0, Math.ceil((new Date(vote.deadlineAt).getTime() - now) / 1000)) : 0;

  return (
    <div className="table">
      <header className="table-top">
        <p className="brand-mini">{t("brand")}</p>
        <p>
          {t("roundHeader", { ns: "game", round: state.round, name: state.players[state.governorIndex]?.name })}
          {state.endTriggered ? t("endTriggered", { ns: "game" }) : ""}
          {online
            ? !connected
              ? ` · ${t("connectionLost", { ns: "game" })}`
              : !humanTurn && !state.gameOver
                ? ` · ${t("waitingForOpponent", { ns: "game" })}`
                : ""
            : syncError
              ? t("syncFailed", { ns: "game" })
              : pending > 0
                ? t("syncing", { ns: "game" })
                : ""}
        </p>
        <div className="table-actions">
          <LanguageSelect />
          <button
            ref={logToggleRef}
            type="button"
            className={`arena-log-toggle${logOpen ? " is-open" : ""}`}
            aria-expanded={logOpen}
            aria-controls="arena-log-panel"
            onClick={() => setLogOpen((open) => !open)}
          >
            {t("shipLog", { ns: "game" })}
          </button>
          {online && !state.gameOver && (
            <button type="button" className="text-btn" onClick={onEnd}>
              {t("endMatch", { ns: "game" })}
            </button>
          )}
          <button type="button" className="text-btn" onClick={onLeave}>
            {t("leave", { ns: "game" })}
          </button>
        </div>
      </header>
      <aside
        ref={logRef}
        id="arena-log-panel"
        className="arena-log"
        aria-label={t("shipLog", { ns: "game" })}
        hidden={!logOpen}
      >
        {state.log.length === 0 ? (
          <p className="log">{t("noLog", { ns: "game" })}</p>
        ) : (
          <ol className="log" ref={logListRef}>
            {state.log.map((e) => (
              <li key={e.id}>{formatLogEntry(e, t)}</li>
            ))}
          </ol>
        )}
        {syncError && <p className="error">{syncError}</p>}
        {error && <p className="error">{error}</p>}
      </aside>
      {online && vote?.status === "open" && (
        <Dialog
          title={t("voteTitle", { ns: "game" })}
          actions={
            <>
              <button
                type="button"
                className="text-btn"
                disabled={voteBusy}
                onClick={() => void onCastVote("approve")}
              >
                {t("voteApprove", { ns: "game" })}
              </button>
              <button
                type="button"
                className="text-btn"
                disabled={voteBusy}
                onClick={() => void onCastVote("oppose")}
              >
                {t("voteOppose", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>{t("voteBody", { ns: "game" })}</p>
          <p>
            {t("voteTallies", {
              ns: "game",
              approve: vote.approve,
              oppose: vote.oppose,
              waiting: Math.max(0, vote.eligibleSeats.length - vote.ballots.length),
            })}
          </p>
          <p>{t("voteCountdown", { ns: "game", seconds: voteSeconds })}</p>
          {myBallot && (
            <p>
              {t("voteYourChoice", {
                ns: "game",
                choice:
                  myBallot.choice === "approve"
                    ? t("voteApprove", { ns: "game" })
                    : t("voteOppose", { ns: "game" }),
              })}
            </p>
          )}
          {voteError && <p className="error">{voteError}</p>}
        </Dialog>
      )}

      {online && vote?.status === "failed" && (
        <Dialog
          title={t("endVoteFailedTitle", { ns: "game" })}
          actions={
            <>
              {myBallot?.choice === "oppose" && (
                <button type="button" className="text-btn" onClick={() => void onLeaveMatch()}>
                  {t("leaveMatch", { ns: "game" })}
                </button>
              )}
              <button
                type="button"
                className="text-btn"
                onClick={() => {
                  setVote(null);
                  setVoteError(null);
                }}
              >
                {t("endVoteContinue", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>{t("endVoteFailed", { ns: "game" })}</p>
          {myBallot?.choice === "oppose" && <p>{t("endVoteOpposerChoice", { ns: "game" })}</p>}
          {voteError && <p className="error">{voteError}</p>}
        </Dialog>
      )}

      {seatNotice && (
        <Dialog
          title={t("seatReplacedTitle", { ns: "game" })}
          actions={
            <button type="button" className="text-btn" onClick={() => setSeatNotice(null)}>
              {t("close", { ns: "game" })}
            </button>
          }
        >
          <p>{seatNotice}</p>
        </Dialog>
      )}

      {dialog === "leave" && online && (
        <Dialog
          title={t("leaveMatchTitle", { ns: "game" })}
          showClose
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="text-btn" onClick={() => setDialog(null)}>
                {t("cancel", { ns: "game" })}
              </button>
              <button type="button" className="text-btn" onClick={() => void onLeaveMatch()}>
                {t("leaveMatch", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>{t("leaveMatchBody", { ns: "game" })}</p>
        </Dialog>
      )}

      {dialog === "leave" && !online && (
        <Dialog
          title={t("leaveTitle", { ns: "game" })}
          showClose
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="text-btn" onClick={() => void onLeaveAbandon()}>
                {t("no", { ns: "game" })}
              </button>
              <button type="button" className="text-btn" onClick={() => void onLeaveKeep()}>
                {t("yes", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>{t("leaveBody", { ns: "game" })}</p>
        </Dialog>
      )}

      {dialog === "end" && online && (
        <Dialog
          title={t("endVoteTitle", { ns: "game" })}
          showClose
          onClose={() => setDialog(null)}
          actions={
            <>
              <button type="button" className="text-btn" onClick={() => setDialog(null)}>
                {t("cancel", { ns: "game" })}
              </button>
              <button
                type="button"
                className="text-btn"
                disabled={voteBusy}
                onClick={() => void onStartEndVote()}
              >
                {t("startEndVote", { ns: "game" })}
              </button>
            </>
          }
        >
          <p>{t("endVoteBody", { ns: "game" })}</p>
          {voteError && <p className="error">{voteError}</p>}
        </Dialog>
      )}

      <main className="table-arena">
        {idleSeconds !== null && (
          <p
            className={`turn-timer${idleWarning ? " is-warning" : ""}`}
            role="timer"
            aria-live={idleWarning ? "polite" : "off"}
          >
            {t(idleWarning ? "idleWarning" : "idleCountdown", { ns: "game", seconds: idleSeconds })}
          </p>
        )}
        <div className="arena-players">
          <PlayerSeats
            seats={seatTabOrder(youIndex, state.players.length).map((playerIndex) => ({
              player: state.players[playerIndex]!,
              playerIndex,
            }))}
            selectedIndex={selectedPlayerIndex}
            turnSeat={currentTurnSeat}
            governorIndex={state.governorIndex}
            youIndex={online ? (seatIndex ?? undefined) : undefined}
            onSelect={setSelectedPlayerIndex}
          />
          <div
            className="player-board-stage"
            role="tabpanel"
            id={PLAYER_BOARD_PANEL_ID}
            aria-labelledby={`player-seat-tab-${selectedPlayer.id}`}
          >
            <PlayerBoard
              key={selectedPlayer.id}
              player={selectedPlayer}
              self={selectedIsYou}
              acting={selectedIsYou ? humanTurn : currentTurnSeat === selectedPlayerIndex}
              legal={selectedIsYou && humanTurn ? legal : []}
              onAct={onAct}
              humanTurn={selectedIsYou && humanTurn}
              hideVp={!selectedIsYou}
              chosenRole={chosenRoleFor(state, selectedPlayerIndex)}
              isActiveRoleOwner={state.activeRoleOwnerIndex === selectedPlayerIndex}
              isGovernor={state.governorIndex === selectedPlayerIndex}
              mayorReceived={receivedForPlayer(state, selectedPlayerIndex)}
            />
          </div>
        </div>
        <div className="arena-board">
          <Board state={state} legal={humanTurn ? legal : []} onAct={onAct} humanTurn={humanTurn} />
        </div>
        <div className="arena-action">
          <ActionPanel
            legal={humanTurn ? legal : []}
            onAct={onAct}
            busy={online ? !humanTurn : busy}
            prompt={phasePrompt(state.phase.type)}
            phaseType={humanTurn ? state.phase.type : undefined}
            activeRole={state.phase.type === "chooseRole" ? null : state.activeRole}
            roleOwnerName={
              state.phase.type !== "chooseRole" && state.activeRoleOwnerIndex != null
                ? state.players[state.activeRoleOwnerIndex]?.name
                : null
            }
          />
        </div>
      </main>
    </div>
  );
}

function receivedForPlayer(state: GameState, playerIndex: number): number | undefined {
  return state.phase.type === "mayorAssign" && state.phase.actorIndex === playerIndex
    ? state.phase.received
    : undefined;
}
