import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets/aead";
import {
  appSecretColumnRef,
  WEBHOOK_SUBSCRIPTION_SECRET_COLUMN,
} from "@/server/app-secrets/columns";
import { projectSubscriptions } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { resolvePublicOrigin } from "@/server/lib/public-origin";

/** The rotation registry and online reads/writes share this physical-column identity. */
export function webhookSubscriptionSecretRef(subscriptionId: string) {
  return appSecretColumnRef(WEBHOOK_SUBSCRIPTION_SECRET_COLUMN, subscriptionId);
}

export function encryptWebhookSecret(subscriptionId: string, secret: string): string {
  return encryptAppSecret(webhookSubscriptionSecretRef(subscriptionId), secret);
}
export function decryptWebhookSecret(subscriptionId: string, ciphertext: string): string {
  return decryptAppSecret(webhookSubscriptionSecretRef(subscriptionId), ciphertext);
}
export function generateEndpointId(): string {
  return randomBytes(24).toString("base64url");
}
export function webhookEndpointUrl(endpointId: string): string {
  return `${resolvePublicOrigin()}/api/hooks/w/${endpointId}`;
}

/** Caller owns the subscription lock and transaction; the plaintext is returned once, never stored. */
export async function issueWebhookCredentials(tx: Tx, subscriptionId: string, rotate: boolean) {
  const secret = randomBytes(32).toString("base64url");
  const endpointId = generateEndpointId();
  const [updated] = await tx
    .update(projectSubscriptions)
    .set({
      endpointId,
      secretCiphertext: encryptWebhookSecret(subscriptionId, secret),
      ...(rotate ? { secretRevision: sql`${projectSubscriptions.secretRevision} + 1` } : {}),
    })
    .where(eq(projectSubscriptions.id, subscriptionId))
    .returning({ id: projectSubscriptions.id });
  if (!updated) throw new Error("Webhook subscription not found");
  return { endpointId, url: webhookEndpointUrl(endpointId), secret };
}
