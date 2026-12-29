import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { lockIngressBinding } from "@/server/git/github-app/installation-binding";
import {
  allowsScalarDemand,
  claimInTransaction,
  type IncomingWebhookDelivery,
  type WebhookClaim,
} from "@/server/git/webhook-deliveries";

export function claimTestWebhookDelivery(
  db: AppDb,
  incoming: IncomingWebhookDelivery,
  options: { inClaim?: (tx: Tx, claim: WebhookClaim) => Promise<void> } = {},
): Promise<WebhookClaim> {
  return db.transaction(async (tx) => {
    const binding = incoming.installationId
      ? ((await lockIngressBinding(tx, incoming.installationId)) ?? null)
      : null;
    const claim = await claimInTransaction(tx, incoming, binding);
    if (allowsScalarDemand(claim)) await options.inClaim?.(tx, claim);
    return claim.kind === "claimed" && incoming.installationId ? { ...claim, binding } : claim;
  });
}
