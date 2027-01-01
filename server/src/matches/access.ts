import type { SessionIdentity } from "../identity";

export type MatchAccessRow = {
  participants: Array<{
    userId: string | null;
    guestId: string | null;
    isHuman: boolean;
    replacedFromUserId?: string | null;
  }>;
};

export function canAccessMatch(match: MatchAccessRow, identity: SessionIdentity): boolean {
  return match.participants.some(
    (p) =>
      (identity.userId && (p.userId === identity.userId || p.replacedFromUserId === identity.userId)) ||
      (identity.guestId && p.guestId === identity.guestId),
  );
}
