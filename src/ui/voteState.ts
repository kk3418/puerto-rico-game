import type { OnlineVoteView } from "../api/types";

/**
 * Merge a vote view from any transport (HTTP response or Socket.IO) into the
 * latest known state. A late "open" response for a vote that already resolved
 * must never bring the paused dialog back.
 */
export function mergeVote(
  previous: OnlineVoteView | null,
  incoming: OnlineVoteView | null,
): OnlineVoteView | null {
  if (!incoming) return previous && previous.status !== "open" ? previous : null;
  if (incoming.status === "open" && previous && previous.id === incoming.id && previous.status !== "open") {
    return previous;
  }
  return incoming;
}
