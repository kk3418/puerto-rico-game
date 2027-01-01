import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import {
  clearLastMatchId,
  createGuest,
  getMe,
  readLastMatchId,
  readStoredNickname,
  writeLastMatchId,
  writeStoredNickname,
} from "../api/auth";
import { ApiError } from "../api/client";
import { formatApiError } from "../api/errorMessage";
import { createMatch, getMatch, getMatchSeat, getMatchState, reclaimSeat } from "../api/matches";
import { createRoom, joinRoom, type RoomSummary } from "../api/rooms";
import { resetGameSocket } from "../api/socket";
import type { AuthMe, MatchSummary } from "../api/types";
import type { Difficulty, GameState, PlayerCount } from "../engine";
import { GameScreen } from "./GameScreen";
import { LobbyScreen, type LobbyRoom } from "./LobbyScreen";
import { SetupScreen } from "./SetupScreen";

export type PlaySession = {
  mode: "solo" | "online";
  matchId: string;
  playerCount: PlayerCount;
  difficulty: Difficulty;
  seed: number;
  nickname: string;
  initialState?: GameState;
  nextSeq: number;
  playToken?: string;
  nonce: number;
};

export function App() {
  const [auth, setAuth] = useState<AuthMe | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  const [play, setPlay] = useState<PlaySession | null>(null);
  const [lobby, setLobby] = useState<LobbyRoom | null>(null);
  const [resumeNotice, setResumeNotice] = useState<{ message: string; reclaimMatchId?: string } | null>(null);

  const handleAuthChange = useCallback((next: AuthMe) => {
    resetGameSocket();
    setAuth(next);
  }, []);

  const refreshAuth = useCallback(async () => {
    let me = await getMe();
    if (!me.user && !me.guest) {
      me = await createGuest();
    }
    setAuth(me);
    return me;
  }, []);

  const enterMatch = useCallback((match: MatchSummary, state?: GameState) => {
    if (!match.playToken) {
      throw new Error(i18n.t("cannotStartMatch"));
    }
    if (match.seed == null && !state) {
      throw new Error(i18n.t("cannotStartMatch"));
    }
    writeLastMatchId(match.id);
    setPlay({
      mode: "solo",
      matchId: match.id,
      playerCount: match.playerCount,
      difficulty: match.difficulty,
      seed: match.seed ?? 0,
      nickname: match.humanName,
      initialState: state,
      nextSeq: match.eventCount + 1,
      playToken: match.playToken,
      nonce: Date.now(),
    });
  }, []);

  const enterOnline = useCallback((matchId: string, playerCount: PlayerCount, nickname: string) => {
    writeLastMatchId(matchId);
    setLobby(null);
    setPlay({
      mode: "online",
      matchId,
      playerCount,
      difficulty: "balanced",
      seed: 0,
      nickname,
      nextSeq: 1,
      nonce: Date.now(),
    });
  }, []);

  const resumeLiveMatch = useCallback(
    async (id: string) => {
      const live = await getMatchState(id);
      if (live.mode === "online") {
        enterOnline(live.id, live.playerCount, readStoredNickname());
        return live;
      }
      enterMatch(live, live.state);
      return live;
    },
    [enterMatch, enterOnline],
  );

  const resumeOnlineLobby = useCallback(async (id: string): Promise<boolean> => {
    try {
      const match = await getMatch(id);
      if (match.mode !== "online" || match.status !== "lobby") return false;
      setLobby({
        id: match.id,
        joinCode: match.joinCode ?? null,
        playerCount: match.playerCount,
        hostSeatIndex: match.hostSeatIndex ?? null,
        seats: match.participants.map((p) => ({
          seatIndex: p.seatIndex,
          nickname: p.nickname,
          userId: p.userId,
          guestId: p.guestId,
        })),
      });
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("authError")) {
      setAuthError(i18n.t("oauthFailed"));
      window.history.replaceState({}, "", window.location.pathname);
    }
    void (async () => {
      await refreshAuth();
      const id = readLastMatchId();
      if (!id) return;
      try {
        await resumeLiveMatch(id);
      } catch (err) {
        if (err instanceof ApiError) {
          if (await resumeOnlineLobby(id)) return;
          try {
            const seat = await getMatchSeat(id);
            if (seat.status === "replaced") {
              if (seat.matchStatus === "playing") {
                setResumeNotice({
                  message: i18n.t("seatReplacedNoticePlaying"),
                  reclaimMatchId: id,
                });
              } else {
                setResumeNotice({
                  message:
                    seat.matchStatus === "finished"
                      ? i18n.t("seatReplacedFinishedNotice")
                      : seat.abandonReason
                        ? abandonNoticeText(seat.abandonReason)
                        : i18n.t("seatReplacedAbandonedNotice"),
                });
              }
            } else if (seat.matchStatus === "abandoned") {
              setResumeNotice({ message: abandonNoticeText(seat.abandonReason) });
            }
          } catch {
            // Not a participant, or the match is gone; just forget the pointer.
          }
          clearLastMatchId();
        }
      }
    })()
      .catch((err: unknown) => {
        setBootError(formatApiError(err, i18n.t("serverUnreachable")));
      })
      .finally(() => {
        setBooting(false);
      });
  }, [refreshAuth, resumeLiveMatch, resumeOnlineLobby]);

  async function startNew(playerCount: PlayerCount, difficulty: Difficulty, nickname: string) {
    writeStoredNickname(nickname);
    await createGuest(nickname);
    const seed = Date.now() & 0x7fffffff;
    const match = await createMatch({ nickname, playerCount, difficulty, seed });
    enterMatch(match);
  }

  function lobbyFromRoom(room: RoomSummary): LobbyRoom {
    return {
      id: room.id,
      joinCode: room.joinCode,
      playerCount: room.playerCount,
      hostSeatIndex: room.hostSeatIndex,
      seats: room.seats,
    };
  }

  async function createOnlineRoom(playerCount: PlayerCount, nickname: string) {
    writeStoredNickname(nickname);
    if (!auth?.user) throw new Error(i18n.t("signInToPlayOnline"));
    const room = await createRoom({ nickname, playerCount });
    writeLastMatchId(room.id);
    setLobby(lobbyFromRoom(room));
  }

  async function joinOnlineRoom(nickname: string, target: { joinCode?: string; roomId?: string }) {
    writeStoredNickname(nickname);
    if (!auth?.user) throw new Error(i18n.t("signInToPlayOnline"));
    const room = await joinRoom({ nickname, ...target });
    writeLastMatchId(room.id);
    setLobby(lobbyFromRoom(room));
  }

  const openOwnedMatch = useCallback(
    async (id: string) => {
      try {
        await resumeLiveMatch(id);
      } catch (err) {
        if (await resumeOnlineLobby(id)) return;
        throw err;
      }
    },
    [resumeLiveMatch, resumeOnlineLobby],
  );

  async function continueMatch(match: MatchSummary) {
    if (match.mode === "online") {
      await openOwnedMatch(match.id);
      return;
    }
    try {
      await resumeLiveMatch(match.id);
    } catch {
      throw new Error(i18n.t("matchNotFound"));
    }
  }

  async function continueLast() {
    const id = readLastMatchId();
    if (!id) {
      throw new Error(i18n.t("matchNotFound"));
    }
    try {
      await openOwnedMatch(id);
    } catch {
      clearLastMatchId();
      throw new Error(i18n.t("matchNotFound"));
    }
  }

  const startOnlineFromLobby = useCallback(() => {
    if (!lobby) return;
    enterOnline(lobby.id, lobby.playerCount, readStoredNickname());
  }, [lobby, enterOnline]);

  const exitLobby = useCallback(() => {
    clearLastMatchId();
    setLobby(null);
  }, []);

  const reclaimNoticeSeat = useCallback(async () => {
    if (!resumeNotice?.reclaimMatchId) return;
    const result = await reclaimSeat(resumeNotice.reclaimMatchId);
    setResumeNotice(null);
    enterOnline(result.matchId, result.playerCount, readStoredNickname());
  }, [enterOnline, resumeNotice]);

  if (booting) {
    return <BootScreen />;
  }

  if (play) {
    return (
      <GameScreen
        key={play.nonce}
        matchId={play.matchId}
        playerCount={play.playerCount}
        difficulty={play.difficulty}
        seed={play.seed}
        nickname={play.nickname}
        initialState={play.initialState}
        nextSeq={play.nextSeq}
        playToken={play.playToken}
        online={play.mode === "online"}
        onExit={() => {
          void refreshAuth().catch(() => undefined);
          setPlay(null);
        }}
      />
    );
  }

  if (lobby) {
    return <LobbyScreen room={lobby} auth={auth} onStart={startOnlineFromLobby} onExit={exitLobby} />;
  }

  return (
    <SetupScreen
      auth={auth}
      authError={authError}
      bootError={bootError}
      notice={resumeNotice?.message ?? null}
      onClearNotice={() => setResumeNotice(null)}
      onReclaimNotice={resumeNotice?.reclaimMatchId ? reclaimNoticeSeat : undefined}
      onAuthChange={handleAuthChange}
      onStart={(playerCount, difficulty, nickname) => startNew(playerCount, difficulty, nickname)}
      onContinue={continueMatch}
      onContinueLast={readLastMatchId() ? continueLast : undefined}
      onCreateRoom={createOnlineRoom}
      onJoinRoom={joinOnlineRoom}
      onOpenMatch={openOwnedMatch}
    />
  );
}

function abandonNoticeText(reason: string | null | undefined): string {
  if (reason === "lastHumanIdle") return i18n.t("seatAbandonedNoticeIdle");
  if (reason === "lastHumanLeave") return i18n.t("seatAbandonedNoticeLeave");
  return i18n.t("seatAbandonedNotice");
}

function BootScreen() {
  const { t } = useTranslation();
  return (
    <div className="setup">
      <main className="setup-main">
        <p className="brand">{t("brand")}</p>
        <p>{t("loading")}</p>
      </main>
    </div>
  );
}
