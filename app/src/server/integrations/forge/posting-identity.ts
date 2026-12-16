import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { forgePostingIdentities } from "@/server/db/schema";
import { loadGithubAppCredentials } from "@/server/git/github-app/config";
import { GitProviderError } from "@/server/git/errors";
import type { ForgeRuntimeProvider } from "@/server/git/provider-types";
import { forgeRoutingAuthoritySchema, type ForgeRoutingAuthority } from "./contracts";

export async function resolveForgePostingIdentity(
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  client: ForgeRuntimeProvider,
  onProviderContact?: () => void,
) {
  const app =
    frozen.provider === "github" && frozen.config.via === "installation"
      ? await loadGithubAppCredentials(db)
      : null;
  if (frozen.provider === "github" && frozen.config.via === "installation" && !app)
    throw new GitProviderError("Posting identity unavailable", null, "forbidden");
  const key = createHash("sha256")
    .update(JSON.stringify([forgeRoutingAuthoritySchema.parse(frozen), app?.appId ?? null]))
    .digest("hex");
  const [cached] = await db
    .select()
    .from(forgePostingIdentities)
    .where(eq(forgePostingIdentities.key, key));
  if (cached) return { authorId: cached.authorId, login: cached.login };
  onProviderContact?.();
  const identity = await client.getPostingIdentity(app ? { appSlug: app.slug } : {});
  await db
    .insert(forgePostingIdentities)
    .values({ key, accountId: frozen.accountId, ...identity })
    .onConflictDoNothing();
  const [retained] = await db
    .select()
    .from(forgePostingIdentities)
    .where(eq(forgePostingIdentities.key, key));
  if (!retained || retained.authorId !== identity.authorId)
    throw new GitProviderError("Posting identity mismatch", null, "invalid");
  return identity;
}
