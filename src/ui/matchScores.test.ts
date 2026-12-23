import { describe, expect, it } from "vitest";
import type { MatchSummary } from "../api/types";
import { scoresFromMatchSummary, sortScores } from "./matchScores";
import type { ScoreBreakdown } from "../engine";

function score(overrides: Partial<ScoreBreakdown>): ScoreBreakdown {
  return {
    playerId: "p0",
    name: "A",
    vpChips: 0,
    buildingVp: 0,
    guildHall: 0,
    residence: 0,
    fortress: 0,
    customsHouse: 0,
    cityHall: 0,
    total: 10,
    goodsAndGold: 0,
    ...overrides,
  };
}

function participantScore(overrides: Partial<ScoreBreakdown>) {
  const { playerId: _playerId, name: _name, ...participant } = score(overrides);
  return participant;
}

describe("score ordering", () => {
  it("breaks ties by goods and doubloons, matching the engine", () => {
    const scores = sortScores([
      score({ playerId: "p0", name: "player0", total: 20, goodsAndGold: 2 }),
      score({ playerId: "p1", name: "player1", total: 20, goodsAndGold: 5 }),
    ]);
    expect(scores.map((row) => row.name)).toEqual(["player1", "player0"]);
  });

  it("sorts scores reconstructed from a match summary the same way", () => {
    const match = {
      participants: [
        {
          seatIndex: 0,
          nickname: "player0",
          scores: participantScore({ total: 20, goodsAndGold: 2 }),
        },
        {
          seatIndex: 1,
          nickname: "player1",
          scores: participantScore({ total: 20, goodsAndGold: 5 }),
        },
      ],
    } as unknown as MatchSummary;
    expect(scoresFromMatchSummary(match)?.map((row) => row.name)).toEqual(["player1", "player0"]);
  });
});
