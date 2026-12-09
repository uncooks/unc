import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { GitCredentialPrincipal, UserCredentialFence } from "@/lib/connection-label";

type Link = Pick<
  typeof credentialAccounts.$inferSelect,
  | "id"
  | "userId"
  | "providerId"
  | "accountId"
  | "forgeLogin"
  | "accessToken"
  | "refreshToken"
  | "scope"
  | "accessTokenExpiresAt"
  | "refreshTokenExpiresAt"
>;

/** Versions use encrypted values, so persisted metadata contains no raw-token fingerprint. */
export function userCredentialFence(link: Link): UserCredentialFence {
  return {
    linkId: link.id,
    tokenVersion: createHash("sha256").update(JSON.stringify(link.accessToken)).digest("hex"),
    version: createHash("sha256")
      .update(
        JSON.stringify([
          link.userId,
          link.providerId,
          link.accountId,
          link.forgeLogin,
          link.accessToken,
          link.refreshToken,
          link.scope,
          link.accessTokenExpiresAt,
          link.refreshTokenExpiresAt,
        ]),
      )
      .digest("hex"),
  };
}

export class UserCredentialChangedError extends Error {
  constructor() {
    super("linked account credential changed or removed");
    this.name = "UserCredentialChangedError";
  }
}

/** Hold the link through persistence or synchronous socket delivery. Legacy user rows fail closed. */
export async function assertUserCredentialFence(
  tx: AppDbOrTx,
  principal: GitCredentialPrincipal | null | undefined,
  fence: UserCredentialFence | null | undefined,
): Promise<void> {
  if (!principal?.startsWith("user:") && !fence) return;
  if (!fence || principal !== `user:${fence.linkId}`) throw new UserCredentialChangedError();
  const [link] = await tx
    .select()
    .from(credentialAccounts)
    .where(eq(credentialAccounts.id, fence.linkId))
    .for("share")
    .limit(1);
  if (!link) throw new UserCredentialChangedError();
  const current = userCredentialFence(link);
  if (current.version !== fence.version || current.tokenVersion !== fence.tokenVersion)
    throw new UserCredentialChangedError();
}
