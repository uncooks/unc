import { ExternalAdmissionSupersededError } from "@/server/external-failure/types";
import { admitExternalOutbox, outboxOperationAdmission } from "../outbound/external-failure";
import {
  withExternalCause,
  externalFailureReport,
  externalFailureFromError,
} from "@/server/external-failure";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import type { JsonObject } from "@/lib/json-value";
import { formatTaskRef } from "@/lib/unc-ref";
import { projectWebhookDestinations, projects, tasks, accounts } from "@/server/db/schema";
import { externalTaskUrl } from "@/server/routing/task-url";
import { postPinnedWebhook, WebhookTransportError } from "@/server/network/webhook-transport";
import {
  assertSendAuthorityProof,
  mintSendAuthorityProof,
  registerAuthorityKind,
  registerIntegrationProvider,
  type AuthorityKindSpec,
  type ChannelKindSpec,
  type DispatchOutcome,
  type IntegrationProvider,
  type OutboundDestinationInput,
  type OutboxOpHandler,
} from "../routing/registry";
import { loadWebhookDispatchDestination, readWebhookDestination } from "./destination";

export const OUTGOING_WEBHOOK_PROVIDER = "outgoing_webhook";
export const WEBHOOK_RECEIVER_CONTRACT =
  "Lifecycle and Result events carry seq. Ignore events with a lower seq than the latest applied seq for that task. An equal seq with the same Idempotency-Key is a duplicate. Message retries also retain their Idempotency-Key. Webhooks do not reconcile or automatically converge ambiguous sends.";
const AUTHORITY = "outgoing_webhook_destination";
export const webhookCoordinatesSchema = z.strictObject({ destinationId: z.uuid() });
function destinationId(coordinates: JsonObject): string {
  return webhookCoordinatesSchema.parse(coordinates).destinationId;
}
function scope(input: OutboundDestinationInput) {
  if (
    input.subject === "connection_user" ||
    input.subject === "task_user" ||
    input.subject === "provider_projection"
  )
    throw new Error("destination_unauthorized");
  const coordinates =
    input.subject === "task_channel" ? input.channelRow.coordinates : input.destination.coordinates;
  return {
    destinationId: destinationId(coordinates),
    accountId: input.accountId,
    projectId: input.projectId,
  };
}
const refusal = () => Promise.resolve({ refused: "outbound_only" });
export const outgoingWebhookAuthority: AuthorityKindSpec = {
  kind: AUTHORITY,
  configSchema: z.strictObject({}),
  admit: refusal,
  lockForDestination: refusal,
  checkDestinationAccess: refusal,
  validateSubscriptionConfig: refusal,
  testMatchAuthority: refusal,
  redactConfig: () => ({}),
  async acquireSendAuthority(tx, input) {
    if (
      input.subject === "connection_user" ||
      input.subject === "task_user" ||
      input.subject === "provider_projection"
    )
      return { refused: "destination_unauthorized" };
    const checked = await readWebhookDestination(tx, scope(input), true);
    if ("refused" in checked) return checked;
    const connection =
      input.subject === "task_channel"
        ? input.outboxRow.destination.connection
        : input.destination.connection;
    if (
      connection.accountId !== input.accountId ||
      connection.provider !== OUTGOING_WEBHOOK_PROVIDER ||
      connection.connectionKey !== `destination:${checked.row.id}`
    )
      return { refused: "destination_project_mismatch" };
    return mintSendAuthorityProof(tx, input);
  },
};

/**
 * 429 is explicitly retryable; without a usable Retry-After the processor's backoff
 * schedules it. Other possibly-applied requests require human repair.
 */
export function classifyWebhookResponse(
  status: number,
  retryAfter: string | null,
): DispatchOutcome {
  if (status >= 200 && status < 300) return { sent: true };
  if (status >= 300 && status < 400) return { rejected: true, code: "redirect_refused" };
  if (status === 429) {
    if (retryAfter === null) return { rate_limited: true };
    const seconds = Number(retryAfter);
    const millis =
      retryAfter.trim() !== "" && Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(retryAfter) - Date.now();
    return Number.isFinite(millis)
      ? { rate_limited: true, retryAfterMs: Math.max(0, Math.min(millis, 86_400_000)) }
      : { rate_limited: true };
  }
  if (status >= 400 && status < 500) return { rejected: true, code: "http_rejected" };
  return { ambiguous: true };
}
export function webhookFailure(error: Error | null): DispatchOutcome {
  if (error instanceof WebhookTransportError) {
    if (error.code === "ssrf_refused") return { rejected: true, code: "ssrf_refused" };
    if (error.code === "not_sent") return { not_sent: true, retryable: true };
  }
  return { ambiguous: true };
}

export const outgoingWebhookHandler: OutboxOpHandler = {
  async dispatch(op, destination, ctx) {
    if (
      destination.subject === "connection_user" ||
      destination.subject === "task_user" ||
      destination.subject === "provider_projection"
    )
      return { rejected: true, code: "destination_unauthorized" };
    try {
      const payload = op.payload;
      if (!("op" in payload) || !["post", "status", "result_card", "callback"].includes(payload.op))
        return { rejected: true, code: "channel_op_unsupported" };
      let task = null;
      if (op.taskId) {
        const [row] = await ctx.db
          .select({
            id: tasks.id,
            number: tasks.number,
            title: tasks.title,
            projectSlug: projects.slug,
            accountSlug: accounts.slug,
          })
          .from(tasks)
          .innerJoin(projects, eq(tasks.projectId, projects.id))
          .innerJoin(accounts, eq(accounts.id, projects.accountId))
          .where(
            and(
              eq(tasks.id, op.taskId),
              eq(tasks.projectId, destination.projectId),
              eq(projects.accountId, destination.accountId),
            ),
          )
          .limit(1);
        if (!row) return { rejected: true, code: "destination_project_mismatch" };
        task = {
          id: row.id,
          ref: formatTaskRef(row.projectSlug, row.number),
          url: externalTaskUrl(row.accountSlug, row.projectSlug, row.number),
          title: row.title,
        };
      }
      const result = ctx.notice?.result ?? ("result" in payload ? payload.result : undefined);
      // This load is the send's authoritative snapshot for URL, auth, DNS pin and receipt revision.
      // No database transaction spans HTTP I/O.
      const endpoint = await ctx.db.transaction((tx) =>
        loadWebhookDispatchDestination(tx, scope(destination)),
      );
      if ("refused" in endpoint) return { rejected: true, code: endpoint.refused };
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Idempotency-Key": op.idempotencyKey,
      };
      if (endpoint.authHeaderName && endpoint.authValue)
        headers[endpoint.authHeaderName] = endpoint.authValue;
      const admission = await outboxOperationAdmission(ctx.db, op, "POST");
      const send = () =>
        postPinnedWebhook({
          ...endpoint,
          headers,
          body: JSON.stringify({
            event: payload.op === "status" ? "lifecycle" : result ? "result" : "message",
            idempotencyKey: op.idempotencyKey,
            task,
            text: "text" in payload ? payload.text : "",
            ...(payload.op === "status" ? { lifecycle: { state: payload.state } } : {}),
            ...(result ? { result } : {}),
            ...(op.lifecycleSeq !== null ? { seq: op.lifecycleSeq } : {}),
          }),
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
          sensitive: true,
          dispatch: ctx.dispatch,
        });
      const response = admission ? await withExternalCause(admission, send) : await send();
      const outcome = classifyWebhookResponse(response.status, response.retryAfter);
      const external =
        admission && !("sent" in outcome)
          ? externalFailureReport(admission, { status: response.status })
          : undefined;
      return "sent" in outcome
        ? {
            ...outcome,
            receipt: { destinationRevision: endpoint.revision },
            externalSuccess: admission ?? undefined,
          }
        : { ...outcome, external };
    } catch (error) {
      if (error instanceof ExternalAdmissionSupersededError)
        return { not_sent: true, retryable: true, admissionSuperseded: true };
      return {
        ...webhookFailure(error instanceof Error ? error : null),
        external: error instanceof Error ? externalFailureFromError(error) : undefined,
      };
    }
  },
};

export const httpWebhookKind: ChannelKindSpec = {
  kind: "http_webhook",
  coordinateSchema: webhookCoordinatesSchema,
  spawnsThreads: false,
  connectionKey: (coordinates) => `destination:${destinationId(coordinates)}`,
  conversationKey: () => null,
  replyEventTypes: [],
  destinationFence: (input) => ({
    authorityKind: AUTHORITY,
    lockOwner: destinationId(input.channel.destination),
    projectId: input.projectId,
  }),
  async checkDestination(tx, input) {
    const result = await readWebhookDestination(
      tx,
      { ...input, destinationId: destinationId(input.channel.destination) },
      false,
    );
    return "refused" in result
      ? result
      : { privacy: "public", ownerUserId: null, accessRevision: null, bindingRevision: null };
  },
  async resolveDestination(tx, input) {
    const result = await readWebhookDestination(
      tx,
      { ...input, destinationId: destinationId(input.channel.destination) },
      true,
    );
    return "refused" in result
      ? result
      : { privacy: "public", ownerUserId: null, accessRevision: null, bindingRevision: null };
  },
  outbound: {
    externalAdmission: admitExternalOutbox,
    async resolveDisplayName(db, input) {
      const parsed = webhookCoordinatesSchema.safeParse(input.coordinates);
      if (!parsed.success || !input.projectId) return "Webhook destination";
      const [row] = await db
        .select({ name: projectWebhookDestinations.name })
        .from(projectWebhookDestinations)
        .where(
          and(
            eq(projectWebhookDestinations.id, parsed.data.destinationId),
            eq(projectWebhookDestinations.accountId, input.accountId),
            eq(projectWebhookDestinations.projectId, input.projectId),
          ),
        );
      return row?.name ?? "Webhook destination";
    },
    supportedOps: ["post", "status", "result_card", "callback"],
    errorCodes: ["http_rejected", "invalid_configuration"],
    postable: true,
    revocable: false,
    rootRequired: () => false,
    sendAuthorityKind: AUTHORITY,
    sendFence: (input) => ({
      authorityKind: AUTHORITY,
      lockOwner: scope(input).destinationId,
      projectId: scope(input).projectId,
    }),
    async recheckDestination(tx, input, proof) {
      assertSendAuthorityProof(tx, input, proof);
      const result = await readWebhookDestination(tx, scope(input), true);
      return "refused" in result ? result : { ok: true };
    },
    handlers: {
      post: outgoingWebhookHandler,
      status: outgoingWebhookHandler,
      result_card: outgoingWebhookHandler,
      callback: outgoingWebhookHandler,
    },
    label: (coordinates) => `Webhook ${destinationId(coordinates)}`,
  },
};
export const outgoingWebhookProvider: IntegrationProvider = {
  id: OUTGOING_WEBHOOK_PROVIDER,
  source: "webhook",
  eventTypes: {},
  channelKinds: { http_webhook: httpWebhookKind },
  async listDestinations(db, input) {
    const rows = await db
      .select({ id: projectWebhookDestinations.id, name: projectWebhookDestinations.name })
      .from(projectWebhookDestinations)
      .where(
        and(
          eq(projectWebhookDestinations.accountId, input.accountId),
          eq(projectWebhookDestinations.projectId, input.projectId),
          eq(projectWebhookDestinations.enabled, true),
          isNull(projectWebhookDestinations.deletedAt),
        ),
      );
    return rows.map((row) => ({
      provider: OUTGOING_WEBHOOK_PROVIDER,
      kind: "http_webhook",
      label: row.name,
      destination: { destinationId: row.id },
    }));
  },
};
export function registerOutgoingWebhookProvider(): void {
  registerAuthorityKind(outgoingWebhookAuthority);
  registerIntegrationProvider(outgoingWebhookProvider);
}
