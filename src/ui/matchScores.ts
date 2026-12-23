import type { MatchSummary } from "../api/types";
import type { ScoreBreakdown } from "../engine";

export function compareScores(a: ScoreBreakdown, b: ScoreBreakdown): number {
  return b.total - a.total || b.goodsAndGold - a.goodsAndGold;
}

export function sortScores(scores: ScoreBreakdown[]): ScoreBreakdown[] {
  return [...scores].sort(compareScores);
}

export function scoresFromMatchSummary(match: MatchSummary): ScoreBreakdown[] | null {
  const scores = match.participants
    .filter((participant) => participant.scores !== null)
    .map((participant) => ({
      playerId: `p${participant.seatIndex}`,
      name: participant.nickname,
      ...participant.scores!,
    }));
  if (scores.length === 0) return null;
  return sortScores(scores);
}
