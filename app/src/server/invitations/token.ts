import { and, eq, isNull, or } from "drizzle-orm";
import { invitations } from "@/server/db/schema";

export function matchesInvitationToken(token: string) {
  return or(
    eq(invitations.redeemToken, token),
    and(isNull(invitations.redeemToken), eq(invitations.id, token)),
  );
}
