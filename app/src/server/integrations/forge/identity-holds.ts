import { resumeIdentityHolds } from "../routing/identity-holds";
import { and, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  integrationInbox,
  integrationInboxDeliveries,
  credentialAccounts,
} from "@/server/db/schema";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { forgeFrozenAuthoritySchema } from "./contracts";

/** Resume only durable holds in the exact host/account OAuth namespace after the link commits. */
export async function resumeForgeIdentityHolds(
  db: AppDbOrTx,
  data: { providerId: string; userId: string },
): Promise<void> {
  if (
    data.providerId !== "github" &&
    data.providerId !== "gitlab" &&
    !data.providerId.startsWith("gitlab:")
  )
    return;
  const resume = async (root: AppDb) => {
    const [link] = await root
      .select({ accountId: credentialAccounts.accountId })
      .from(credentialAccounts)
      .where(
        and(
          eq(credentialAccounts.providerId, data.providerId),
          eq(credentialAccounts.userId, data.userId),
        ),
      )
      .limit(1);
    if (!link) return;
    const rows = await root
      .select({ inbox: integrationInbox })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(
        and(
          eq(integrationInboxDeliveries.status, "awaiting_identity"),
          eq(integrationInbox.provider, data.providerId === "github" ? "github" : "gitlab"),
          sql`${integrationInbox.actor}->>'providerUserId' = ${link.accountId}`,
        ),
      );
    const seen = new Set<string>();
    for (const { inbox } of rows) {
      const frozen = forgeFrozenAuthoritySchema.safeParse(inbox.accessTarget.frozen);
      if (
        !frozen.success ||
        (await forgeIdentityProviderId(root, {
          accountId: inbox.accountId,
          provider: frozen.data.provider,
          host: frozen.data.repository.host,
        })) !== data.providerId
      )
        continue;
      const key = JSON.stringify([inbox.accountId, inbox.provider, inbox.connectionKey]);
      if (seen.has(key)) continue;
      seen.add(key);
      await resumeIdentityHolds(
        root,
        {
          accountId: inbox.accountId,
          provider: inbox.provider,
          connectionKey: inbox.connectionKey,
        },
        link.accountId,
      );
    }
  };
  if (
    !collectPostcommitPublication(
      db,
      `forge-identity-resume:${data.providerId}:${data.userId}`,
      resume,
    )
  ) {
    if ("$client" in db) await resume(db);
    else throw new Error("forge_identity_resume_requires_postcommit_collection");
  }
}
