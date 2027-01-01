import { describe, expect, it } from "vitest";
import type { OnlineVoteView } from "../api/types";
import { mergeVote } from "./voteState";

function vote(status: OnlineVoteView["status"], id = "v1"): OnlineVoteView {
  return {
    id,
    matchId: "m1",
    status,
    initiatedBySeat: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    deadlineAt: "2026-01-01T00:01:00.000Z",
    resolvedAt: status === "open" ? null : "2026-01-01T00:00:30.000Z",
    result: status === "open" ? null : status,
    eligibleSeats: [0, 1],
    ballots: [],
    approve: 1,
    oppose: 0,
  };
}

describe("mergeVote", () => {
  it("accepts a new open vote", () => {
    expect(mergeVote(null, vote("open"))?.status).toBe("open");
    expect(mergeVote(vote("failed", "v0"), vote("open", "v1"))?.id).toBe("v1");
  });

  it("keeps a resolved result when a late open response for the same vote arrives", () => {
    expect(mergeVote(vote("failed"), vote("open"))?.status).toBe("failed");
    expect(mergeVote(vote("passed"), vote("open"))?.status).toBe("passed");
    expect(mergeVote(vote("abandoned"), vote("open"))?.status).toBe("abandoned");
  });

  it("does not resurrect an open vote from a stale state payload", () => {
    expect(mergeVote(vote("failed"), vote("open"))?.status).toBe("failed");
    expect(mergeVote(vote("failed"), null)?.status).toBe("failed");
    expect(mergeVote(vote("open"), null)).toBeNull();
  });
});
