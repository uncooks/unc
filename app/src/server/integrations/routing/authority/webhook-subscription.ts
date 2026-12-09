import { readNormalWorkProjectOwner } from "@/server/db/normal-work-authority";
/** Authority lock order: loop head → subscription → destination project (kind) → routing keys; all precede task locks. */
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { projectSubscriptions, projectLoops, projects } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { registerAuthorityKind, type AuthorityKindSpec } from "../registry";
import { webhookConfigSchema } from "../../webhook/auth";
import { issueWebhookCredentials, webhookEndpointUrl } from "../../webhook/secrets";
import { validateOccurrenceIdSource } from "../../webhook/occurrence";

const frozenSchema = z
  .object({ subscriptionId: z.uuid(), secretRevision: z.number().int().positive() })
  .strict();
const evidenceSchema = frozenSchema.extend({ endpointId: z.string().min(1) });

async function liveSubscription(tx: Tx, subscriptionId: string, lock: "share" | "update" | null) {
  const [identity] = await tx
    .select({ loopId: projectSubscriptions.loopId })
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.id, subscriptionId))
    .limit(1);
  if (!identity) return null;
  const loopQuery = tx
    .select({ id: projectLoops.id })
    .from(projectLoops)
    .where(and(eq(projectLoops.id, identity.loopId), isNull(projectLoops.deletedAt)))
    .limit(1);
  const [loop] = await (lock ? loopQuery.for(lock) : loopQuery);
  if (!loop) return null;
  const subscriptionQuery = tx
    .select()
    .from(projectSubscriptions)
    .where(
      and(
        eq(projectSubscriptions.id, subscriptionId),
        eq(projectSubscriptions.loopId, loop.id),
        eq(projectSubscriptions.provider, "webhook"),
        eq(projectSubscriptions.authorityKind, "webhook_subscription"),
      ),
    )
    .limit(1);
  const [subscription] = await (lock ? subscriptionQuery.for(lock) : subscriptionQuery);
  return subscription ?? null;
}

export const webhookSubscriptionAuthority: AuthorityKindSpec = {
  kind: "webhook_subscription",
  configSchema: webhookConfigSchema,
  async admit(tx, { occurrence, accountId }) {
    const evidence = evidenceSchema.safeParse(occurrence.authorityEvidence);
    if (!evidence.success || occurrence.targetSubscriptionId !== evidence.data.subscriptionId)
      return { refused: "webhook_unauthenticated" };
    const subscription = await liveSubscription(tx, evidence.data.subscriptionId, "share");
    if (!subscription) return { refused: "connection_inactive" };
    if (subscription.accountId !== accountId || occurrence.accountId !== accountId)
      return { refused: "connection_foreign_account" };
    if (
      occurrence.connectionKey !== `subscription:${subscription.id}` ||
      subscription.connectionKey !== occurrence.connectionKey
    )
      return { refused: "connection_user_mismatch" };
    if (
      subscription.endpointId !== evidence.data.endpointId ||
      subscription.secretRevision !== evidence.data.secretRevision ||
      !subscription.secretCiphertext
    )
      return { refused: "webhook_credentials_rotated" };
    return {
      frozen: { subscriptionId: subscription.id, secretRevision: subscription.secretRevision },
    };
  },
  async lockForDestination(tx, { accountId, frozen, projectId }) {
    const parsed = frozenSchema.safeParse(frozen);
    if (!parsed.success) return { refused: "destination_access_revoked" };
    const subscription = await liveSubscription(tx, parsed.data.subscriptionId, "share");
    if (
      !subscription ||
      subscription.accountId !== accountId ||
      subscription.projectId !== projectId ||
      subscription.secretRevision !== parsed.data.secretRevision ||
      !subscription.secretCiphertext
    )
      return { refused: "destination_access_revoked" };
    const [project] = await readNormalWorkProjectOwner(tx, projectId, async (takeLock) => {
      const query = tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.accountId, accountId)))
        .limit(1);
      return takeLock ? query.for("share") : query;
    });
    return project ? { ok: true } : { refused: "destination_access_revoked" };
  },
  async checkDestinationAccess(tx, { accessTarget, projectId }) {
    const parsed = frozenSchema.safeParse(accessTarget.frozen);
    if (accessTarget.kind !== "webhook_subscription" || !parsed.success)
      return { refused: "destination_access_revoked" };
    const subscription = await liveSubscription(tx, parsed.data.subscriptionId, null);
    if (
      !subscription ||
      subscription.projectId !== projectId ||
      subscription.secretRevision !== parsed.data.secretRevision ||
      !subscription.secretCiphertext
    )
      return { refused: "destination_access_revoked" };
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.accountId, subscription.accountId)))
      .limit(1);
    return project ? { ok: true } : { refused: "destination_access_revoked" };
  },
  async validateSubscriptionConfig(tx, input) {
    const parsed = webhookConfigSchema.safeParse(input.config);
    if (!parsed.success) return { refused: "invalid_webhook_config" };
    try {
      validateOccurrenceIdSource(parsed.data.occurrenceIdSource, input.placeholderContext);
    } catch {
      return { refused: "invalid_occurrence_id_source" };
    }
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)))
      .limit(1);
    if (!project) return { refused: "connection_unbound" };
    const [existing] = await tx
      .select({
        accountId: projectSubscriptions.accountId,
        projectId: projectSubscriptions.projectId,
        provider: projectSubscriptions.provider,
      })
      .from(projectSubscriptions)
      .where(eq(projectSubscriptions.id, input.subscriptionId))
      .limit(1);
    if (
      existing &&
      (existing.accountId !== input.accountId ||
        existing.projectId !== input.projectId ||
        existing.provider !== "webhook")
    )
      return { refused: "connection_unbound" };
    const config = parsed.data;
    const normalized = {
      ...config,
      ...(config.occurrenceIdSource?.kind === "header"
        ? {
            occurrenceIdSource: {
              ...config.occurrenceIdSource,
              value: config.occurrenceIdSource.value.toLowerCase(),
            },
          }
        : {}),
    };
    return { ok: true, normalized, connectionKey: `subscription:${input.subscriptionId}` };
  },
  async onSubscriptionCreated(tx, { subscriptionId, config }) {
    webhookConfigSchema.parse(config);
    const subscription = await liveSubscription(tx, subscriptionId, "update");
    if (!subscription) throw new Error("Webhook subscription not found");
    if (subscription.secretCiphertext || subscription.endpointId) return {};
    return { revealOnce: await issueWebhookCredentials(tx, subscriptionId, false) };
  },
  async rotateCredentials(tx, { subscriptionId }) {
    if (!(await liveSubscription(tx, subscriptionId, "update")))
      throw new Error("Webhook subscription not found");
    return { revealOnce: await issueWebhookCredentials(tx, subscriptionId, true) };
  },
  readSubscription(subscription) {
    return subscription.endpointId
      ? { endpointId: subscription.endpointId, url: webhookEndpointUrl(subscription.endpointId) }
      : null;
  },
  redactConfig(config) {
    const parsed = webhookConfigSchema.safeParse(config);
    return parsed.success ? parsed.data : {};
  },
  async testMatchAuthority(tx, { accountId, projectId, subscriptionId, config }) {
    if (!webhookConfigSchema.safeParse(config).success)
      return { refused: "invalid_webhook_config" };
    const [subscription] = await tx
      .select({ id: projectSubscriptions.id, secretRevision: projectSubscriptions.secretRevision })
      .from(projectSubscriptions)
      .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
      .innerJoin(projects, eq(projects.id, projectSubscriptions.projectId))
      .where(
        and(
          eq(projectSubscriptions.id, subscriptionId),
          eq(projectSubscriptions.accountId, accountId),
          eq(projectSubscriptions.projectId, projectId),
          eq(projects.accountId, accountId),
          eq(projectSubscriptions.provider, "webhook"),
          isNull(projectLoops.deletedAt),
        ),
      )
      .limit(1);
    return subscription
      ? {
          ok: true,
          accessTarget: {
            kind: "webhook_subscription",
            frozen: {
              subscriptionId: subscription.id,
              secretRevision: subscription.secretRevision,
            },
          },
        }
      : { refused: "connection_unbound" };
  },
  fenceIdentity({ frozen }) {
    return frozenSchema.parse(frozen).subscriptionId;
  },
};

export function registerWebhookSubscriptionAuthority(): void {
  registerAuthorityKind(webhookSubscriptionAuthority);
}
