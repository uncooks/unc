import { resumeIdentityHolds } from "../routing/identity-holds";
import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  integrationInbox,
  integrationInboxDeliveries,
  credentialAccounts,
} from "@/server/db/schema";
import { forgeIdentityProviderId } from "@/server/git/forge-identity";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { forgeConnectionKey, forgeFrozenAuthoritySchema } from "./contracts";
import { isStagedForgeDelivery } from "../routing/delivery-lane";
import { remoteRoutingEvidence } from "./remote-routing";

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
      .select({ inbox: integrationInbox, delivery: integrationInboxDeliveries })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(
        and(
          eq(integrationInboxDeliveries.status, "awaiting_identity"),
          eq(integrationInbox.provider, data.providerId === "github" ? "github" : "gitlab"),
          sql`${integrationInbox.actor}->>'providerUserId' = ${link.accountId}`,
        ),
      )
      .orderBy(asc(integrationInboxDeliveries.admittedAt), asc(integrationInboxDeliveries.id));
    const seen = new Set<string>();
    for (const { inbox, delivery } of rows) {
      const staged = isStagedForgeDelivery(inbox);
      const frozen = staged
        ? remoteRoutingEvidence(inbox)?.authority
        : forgeFrozenAuthoritySchema.safeParse(inbox.accessTarget.frozen).data;
      if (
        !frozen ||
        (staged &&
          (frozen.accountId !== inbox.accountId ||
            frozen.provider !== inbox.provider ||
            forgeConnectionKey(frozen.provider, frozen.config) !== inbox.connectionKey)) ||
        (await forgeIdentityProviderId(root, {
          accountId: inbox.accountId,
          provider: frozen.provider,
          host: frozen.repository.host,
        })) !== data.providerId
      )
        continue;
      const key = JSON.stringify([inbox.accountId, inbox.provider, inbox.connectionKey]);
      if (!staged && seen.has(key)) continue;
      if (!staged) seen.add(key);
      await resumeIdentityHolds(root, inbox, link.accountId, staged ? delivery : undefined);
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
