import { restartDeferral } from "@/server/git/forge-recovery";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
/* eslint-disable @typescript-eslint/no-restricted-types -- Proxy forwards typed adapter calls without inspecting provider payloads. */
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import type { Tx } from "@/server/task-state/tx";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  integrationDeliveryAttachments as attachments,
  integrationInbox,
  integrationInboxDeliveries as deliveries,
  integrationReceipts,
  externalFailureCauses,
  accountIntegrations,
} from "@/server/db/schema";
import {
  externalCauseGate,
  withExternalReadAttempt,
  externalFailureFromError,
  ExternalAdmissionSupersededError,
  createExternalAttemptCache,
  externalCauseKeyPredicate,
  type ExternalAdmission,
  type ExternalAttemptCache,
  externalFailureReport,
  externalRetryDecision,
  linkBlockedWork,
  lockOwnersSkipLocked,
  markUnblockPending,
  registerExternalWorkKind,
  externalWorkRegistration,
  type ExternalCauseKey,
  type ExternalFailureReport,
} from "@/server/external-failure";
import type { SlackAccountIntegrationRuntime } from "../slack/provider-storage";
import type { ForgeRoutingClientFactory, ForgeRoutingClient } from "../forge/client";
import type { ForgeRoutingAuthority } from "../forge/contracts";
import { inboxForgeRoutingAuthority } from "../forge/sender";
import type { InboxOccurrence, InboxDelivery } from "./registry";
import { RoutingDeferred, RoutingRefusal, RoutingRetry } from "./settlement-errors";
import { lockRoutingAccountPrefix } from "./access-fence";
import { lockDecisionGroup } from "./decision-lock";
import { assertDecisionGroupLease, lockDecisionMembers } from "./decision-group-state";
import { lockRoutingDelivery, settleRoutingDelivery } from "./settlement";
import type { InboundFailureObservation } from "./external-failure-sql";

const trusted = new WeakSet<ExternalFailureReport>();
export const routingExternalReport = (
  report?: ExternalFailureReport,
): ExternalFailureReport | undefined => (report && trusted.has(report) ? report : undefined);
interface InboundContext {
  row: InboxDelivery;
  decision: boolean;
  cache: ExternalAttemptCache;
}
const active = new AsyncLocalStorage<InboundContext>();
export const withInboundDelivery = <T>(row: InboxDelivery, run: () => Promise<T>) =>
  active.run({ row, decision: false, cache: createExternalAttemptCache() }, run);
export const withInboundDecisionGroup = <T>(row: InboxDelivery, run: () => Promise<T>) =>
  active.run({ row, decision: true, cache: createExternalAttemptCache() }, run);
async function lockInboundContext(tx: Tx, context: InboundContext): Promise<void> {
  if (!context.decision) {
    await lockRoutingDelivery(tx, context.row);
    return;
  }
  const root = context.row;
  if (!root.decisionKey || !root.decisionClaimToken) throw new RoutingRetry("decision_lease_lost");
  await lockRoutingAccountPrefix(tx, [root.accountId]);
  await lockDecisionGroup(tx, root.decisionKey);
  const members = await lockDecisionMembers(tx, root);
  const live = members.find((row) => row.id === root.id);
  if (!live) throw new RoutingRetry("decision_lease_lost");
  assertDecisionGroupLease(live, root.decisionClaimToken, await dueWorkTime(tx));
}
const kinds = [
  "forge_inbound_pr_read",
  "forge_inbound_tag_read",
  "forge_inbound_permission",
  "slack_inbound_enrichment",
  "slack_inbound_permission",
  "slack_inbound_file",
  "slack_inbound_metadata",
];
function forgeInboundKey(frozen: ForgeRoutingAuthority, operation: string): ExternalCauseKey {
  const kind =
    operation === "resolveTagCommit"
      ? "forge_inbound_tag_read"
      : ["getCollaboratorPermission", "getMemberAccessLevel"].includes(operation)
        ? "forge_inbound_permission"
        : "forge_inbound_pr_read";
  const workKind = `${kind}:${operation}`;
  if ("mode" in frozen) {
    const remote = frozen.anchor;
    return {
      accountId: frozen.accountId,
      system: frozen.provider,
      scopeKey: `forge-remote:${JSON.stringify([new URL(frozen.repository.url).origin, frozen.repository.id])}`,
      credentialKey: `forge-remote:${createHash("sha256")
        .update(
          JSON.stringify([
            remote.integrationId,
            remote.lifecycleRevision,
            remote.accessRevision,
            remote.slot,
          ]),
        )
        .digest("hex")}`,
      workKind,
    };
  }
  return {
    accountId: frozen.accountId,
    system: frozen.provider,
    scopeKey: `repo:${frozen.provider}:${frozen.repository.host}:${frozen.repository.id}`,
    credentialKey:
      frozen.config.via === "pat"
        ? `pat:${frozen.secretId ?? "none"}`
        : `${frozen.provider === "github" ? "app" : "gitlab_bot"}:${frozen.config.integrationId}`,
    workKind,
  };
}
const slackOperations: Record<string, string> = {
  authTest: "auth.test",
  usersInfo: "users.info",
  conversationsMembers: "conversations.members",
  conversationsRepliesMessage: "conversations.replies",
  conversationsReplies: "conversations.replies",
  conversationsInfo: "conversations.info",
  filesInfo: "files.info",
  downloadPrivateFile: "download",
};
const inboundCalls = new AsyncLocalStorage<ExternalAttemptCache>();

function inboundOwnerPredicate(context?: InboundContext): SQL<boolean> {
  if (!context) return sql<boolean>`true`;
  const { row, decision } = context;
  return sql<boolean>`EXISTS (SELECT 1 FROM ${deliveries} WHERE ${deliveries.id} = ${row.id}
    AND ${
      decision
        ? sql`${deliveries.decisionKey} = ${row.decisionKey}
        AND ${deliveries.decisionGeneration} = ${row.decisionGeneration}
        AND ${deliveries.decisionClaimToken} = ${row.decisionClaimToken}
        AND ${deliveries.decisionClaimUntil} > statement_timestamp()`
        : sql`${deliveries.claimToken} = ${row.claimToken}
        AND ${deliveries.status} <> 'settled'
        AND ${deliveries.claimUntil} > statement_timestamp()`
    })`;
}
/** The operation allowlists below contain provider reads only, including fenced MCP reads. */
function wrapInboundClient<T extends object>(
  db: AppDb,
  client: T,
  key: (operation: string) => ExternalCauseKey | null,
  scope: { projectId?: string; integrationId?: string } = {},
  installation?: SlackAccountIntegrationRuntime,
  credentialFingerprint?: string,
): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof property !== "string" || typeof value !== "function") return value;
      const causeKey = key(property);
      if (!causeKey) return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      return async (...args: unknown[]) => {
        const { SlackExternalAdmissionSuperseded, slackInstallationBlockedSql } =
          await import("../slack/external-work");
        const context = active.getStore();
        const owner = context?.row;
        const retryOwner =
          context?.decision && owner
            ? {
                ...owner,
                retryFirstFailedAt: owner.decisionRetryFirstFailedAt,
                retryAttempts: owner.decisionRetryAttempts,
              }
            : owner;
        const row =
          causeKey.workKind.startsWith("slack_inbound_file:") ||
          causeKey.workKind.startsWith("slack_inbound_metadata:")
            ? undefined
            : retryOwner;
        const workOwner = row
          ? { workKind: "integration_inbox_deliveries", workId: row.id }
          : undefined;
        const cache = context?.cache ?? inboundCalls.getStore() ?? createExternalAttemptCache();
        let admitted: ExternalAdmission | undefined;
        try {
          return await inboundCalls.run(cache, () =>
            withExternalReadAttempt({
              db,
              key: causeKey,
              cache,
              identity: {
                key: causeKey,
                owner: workOwner,
                leaseToken:
                  (context?.decision ? owner?.decisionClaimToken : owner?.claimToken) ?? "unowned",
                generation: context?.decision ? owner?.decisionGeneration : undefined,
                credentialFingerprint: installation
                  ? `${installation.id}:${installation.lifecycleRevision}:${installation.accessRevision}`
                  : (credentialFingerprint ?? causeKey.credentialKey),
              },
              ...scope,
              firstFailedAt: row?.retryFirstFailedAt,
              owner: workOwner,
              ownerPredicate: inboundOwnerPredicate(context),
              ...(installation
                ? {
                    expectedGeneration: [
                      ...(causeKey.workKind.startsWith("slack_inbound_metadata:")
                        ? [
                            {
                              actual: sql`NOT ${slackInstallationBlockedSql(installation.id)}`,
                              expected: true,
                            },
                          ]
                        : []),
                      {
                        actual: sql`(SELECT jsonb_build_array(${accountIntegrations.accountId},
                ${accountIntegrations.lifecycleRevision}, ${accountIntegrations.accessRevision},
                ${accountIntegrations.disabledAt}) FROM ${accountIntegrations}
                WHERE ${accountIntegrations.id} = ${installation.id})`,
                        expected: JSON.stringify([
                          installation.accountId,
                          installation.lifecycleRevision,
                          installation.accessRevision,
                          installation.disabledAt,
                        ]),
                      },
                    ],
                  }
                : {}),
              slow: {
                async lockOwner(tx) {
                  if (installation) {
                    await lockRoutingAccountPrefix(tx as Tx, [installation.accountId]);
                    const [live] = await tx
                      .select()
                      .from(accountIntegrations)
                      .where(eq(accountIntegrations.id, installation.id))
                      .for("share");
                    if (
                      !live ||
                      live.accountId !== installation.accountId ||
                      live.lifecycleRevision !== installation.lifecycleRevision ||
                      live.accessRevision !== installation.accessRevision ||
                      live.disabledAt?.getTime() !== installation.disabledAt?.getTime()
                    )
                      throw new SlackExternalAdmissionSuperseded();
                  }
                  if (context) await lockInboundContext(tx as Tx, context);
                },
              },
              run(admission) {
                admitted = admission;
                return Promise.resolve(Reflect.apply(value, target, args) as unknown);
              },
            }),
          );
        } catch (error) {
          if (restartDeferral(error)) throw error;
          if (error instanceof ExternalAdmissionSupersededError) {
            if (error.reason === "credential" && installation)
              throw new SlackExternalAdmissionSuperseded();
            throw new RoutingRetry(context?.decision ? "decision_lease_lost" : "lost_lease");
          }
          if (
            error instanceof RoutingRetry ||
            error instanceof SlackExternalAdmissionSuperseded ||
            error instanceof RoutingRefusal ||
            error instanceof RoutingDeferred
          )
            throw error;
          const report =
            error instanceof Error
              ? externalFailureFromError(error)
              : admitted
                ? externalFailureReport(admitted, new Error("provider_failed"))
                : undefined;
          if (!report) throw error;
          // Only the redacted typed report crosses the routing privacy boundary.
          trusted.add(report);
          const [cause] = await db
            .select()
            .from(externalFailureCauses)
            .where(externalCauseKeyPredicate(report.admission.key));
          if (report.admission.blocked) {
            const reason = blockedReason(cause?.errorClass);
            report.failure.errorClass = reason;
            throw new RoutingRefusal(reason, report);
          }
          const retry = externalRetryDecision(
            { attempts: row?.retryAttempts ?? 0, firstFailedAt: row?.retryFirstFailedAt ?? null },
            report,
            cause ?? null,
            new Date(),
          );
          if (report.failure.disposition === "unknown") throw error;
          if (retry.gaveUpAt)
            throw new RoutingRefusal(
              report.failure.errorClass === "repository_identity_mismatch"
                ? "repository_identity_mismatch"
                : cause?.blockedAt
                  ? "external_cause_blocked"
                  : "external_unit_rejected",
              report,
            );
          throw new RoutingDeferred("external_provider_pending", report);
        }
      };
    },
  });
}
export function wrapSlackInbound<T extends object>(
  db: AppDb,
  client: T,
  installation: SlackAccountIntegrationRuntime,
  kind: string,
): T {
  return wrapInboundClient(
    db,
    client,
    (method) =>
      slackOperations[method] &&
      externalWorkRegistration(kind).operations.includes(slackOperations[method])
        ? {
            accountId: installation.accountId,
            system: "slack",
            scopeKey: `integration:${installation.id}`,
            credentialKey: `slack:${installation.id}`,
            workKind: `${kind}:${slackOperations[method]}`,
          }
        : null,
    { integrationId: installation.id },
    installation,
  );
}
function requiresEnrichment(inbox: InboxOccurrence): boolean {
  return (
    !["provider_state_fact", "input_mutation", "capability_press"].includes(inbox.eventClass) &&
    !inbox.envelope.ignoredReason
  );
}
/** Eager gates require proof that this occurrence needs the operation; conditional reads gate at I/O. */
function matches(inbox: InboxOccurrence, key: ExternalCauseKey, prepared: boolean): boolean {
  if (inbox.accountId !== key.accountId || !requiresEnrichment(inbox) || prepared) return false;
  // Permission reads depend on actor/source eligibility, established by their own stage.
  if (key.workKind.includes("permission:")) return false;
  const operation = key.workKind.split(":")[1] ?? "";
  if (key.system === "slack") {
    if (inbox.provider !== "slack" || key.scopeKey !== `integration:${inbox.connectionKey}`)
      return false;
    // Message hydration uses conversations.replies even for top-level messages. files.info
    // depends on fetched files; auth.test depends on installation/self-identity evidence.
    return (
      key.workKind.startsWith("slack_inbound_enrichment:") &&
      operation === "conversations.replies" &&
      inbox.eventType !== "slack.identity_link"
    );
  }
  // Push candidates and tag provenance require local observations before a provider read.
  // Bot eligibility is also resolved locally; completed GitLab reviews require no head read.
  if (
    operation !== "getPullRequestTarget" ||
    (inbox.actor.isBot && !inbox.actor.machine) ||
    inbox.eventType === "gitlab.review.submitted"
  )
    return false;
  const payloadKind =
    inbox.payload && typeof inbox.payload === "object" && !Array.isArray(inbox.payload)
      ? inbox.payload.kind
      : null;
  if (payloadKind !== "pr") return false;
  const frozen = inboxForgeRoutingAuthority(inbox);
  if (!frozen) return false;
  const candidate = forgeInboundKey(frozen, operation);
  return (
    candidate.scopeKey === key.scopeKey &&
    candidate.credentialKey === key.credentialKey &&
    candidate.workKind === key.workKind
  );
}
function blockedReason(errorClass?: string | null) {
  return errorClass === "repository_identity_mismatch"
    ? "repository_identity_mismatch"
    : "external_cause_blocked";
}
async function settleBlocked(
  tx: AppDbOrTx,
  row: InboxDelivery,
  reason = "external_cause_blocked",
): Promise<void> {
  const now = await dueWorkTime(tx);
  const claimed = { ...row, claimToken: randomUUID(), claimUntil: new Date(now.getTime() + 60000) };
  await tx
    .update(deliveries)
    .set({ claimToken: claimed.claimToken, claimUntil: claimed.claimUntil })
    .where(eq(deliveries.id, row.id));
  await settleRoutingDelivery(tx as Tx, claimed, "refused", reason);
  await tx
    .update(deliveries)
    .set({
      claimToken: null,
      claimUntil: null,
      retryGaveUpAt: now,
      retryLastError: "external_cause_blocked",
    })
    .where(eq(deliveries.id, row.id));
}
export function ensureInboundFailureRegistry(): void {
  for (const kind of kinds)
    registerExternalWorkKind(kind, {
      async settleOutstanding(tx, cause) {
        if (kind === "slack_inbound_file") {
          const rows = await tx
            .select({ file: attachments, row: deliveries, inbox: integrationInbox })
            .from(attachments)
            .innerJoin(deliveries, eq(deliveries.id, attachments.deliveryId))
            .innerJoin(integrationInbox, eq(integrationInbox.id, deliveries.inboxId))
            .where(
              and(
                eq(deliveries.accountId, cause.accountId ?? ""),
                eq(attachments.status, "pending"),
              ),
            );
          for (const { file, row, inbox } of rows) {
            if (cause.scopeKey !== `integration:${inbox.connectionKey}`) continue;
            await linkBlockedWork(
              tx,
              cause.id,
              { workKind: "integration_delivery_attachments", workId: file.id },
              new Date(),
            );
            if (!(await lockOwnersSkipLocked(tx, deliveries, [row.id])).locked.length) continue;
            if (!(await lockOwnersSkipLocked(tx, attachments, [file.id])).locked.length) continue;
            await tx
              .update(attachments)
              .set({ status: "failed", lastError: "external_cause_blocked" })
              .where(and(eq(attachments.id, file.id), eq(attachments.status, "pending")));
          }
          return;
        }
        if (kind === "slack_inbound_metadata") return;
        const candidates = await tx
          .select({ row: deliveries, inbox: integrationInbox })
          .from(deliveries)
          .innerJoin(integrationInbox, eq(integrationInbox.id, deliveries.inboxId))
          .where(
            and(
              eq(deliveries.accountId, cause.accountId ?? ""),
              inArray(deliveries.status, ["pending", "held", "awaiting_identity"]),
            ),
          );
        for (const { row, inbox } of candidates) {
          if (!matches(inbox, cause as ExternalCauseKey, row.preparedOccurrence !== null)) continue;
          await linkBlockedWork(
            tx,
            cause.id,
            { workKind: "integration_inbox_deliveries", workId: row.id },
            new Date(),
          );
          const locked = await lockOwnersSkipLocked(tx, deliveries, [row.id]);
          if (!locked.locked.length || row.claimToken || row.decisionSequence || row.taskId)
            continue;
          const [live] = await tx.select().from(deliveries).where(eq(deliveries.id, row.id));
          if (live && !live.claimToken && live.status !== "settled")
            await settleBlocked(tx, live, blockedReason(cause.errorClass));
        }
      },
      async lockUnblockOwners(tx, pending) {
        if (kind === "slack_inbound_file") return lockFileOwners(tx, pending);
        const locked = await lockOwnersSkipLocked(
          tx,
          deliveries,
          pending.map((link) => link.workId),
        );
        return {
          locked: pending.filter((link) => locked.locked.includes(link.workId)),
          skipped: pending.filter((link) => !locked.locked.includes(link.workId)),
        };
      },
      async unblock(tx, pending) {
        if (kind === "slack_inbound_file") {
          const owners = await lockFileOwners(tx, pending);
          await markUnblockPending(tx, owners.skipped);
          for (const link of owners.locked) {
            const [file] = await tx
              .select()
              .from(attachments)
              .where(eq(attachments.id, link.workId));
            if (file?.lastError !== "external_cause_blocked") continue;
            const [parent] = await tx
              .select()
              .from(deliveries)
              .where(eq(deliveries.id, file.deliveryId));
            if (!parent || parent.status === "settled") continue;
            await tx
              .update(attachments)
              .set({ status: "pending", lastError: null, attempts: 0 })
              .where(eq(attachments.id, file.id));
            await tx
              .update(deliveries)
              .set({ dueAt: new Date() })
              .where(eq(deliveries.id, parent.id));
          }
          return;
        }
        const locked = await lockOwnersSkipLocked(
          tx,
          deliveries,
          pending.map((link) => link.workId),
        );
        await markUnblockPending(
          tx,
          pending.filter((link) => !locked.locked.includes(link.workId)),
        );
        for (const id of locked.locked) {
          const [row] = await tx.select().from(deliveries).where(eq(deliveries.id, id));
          if (row?.reason !== "external_cause_blocked" || row.taskId || row.decisionSequence)
            continue;
          await tx
            .update(deliveries)
            .set({
              status: "pending",
              decision: null,
              reason: null,
              settledAt: null,
              dueAt: new Date(),
              retryFirstFailedAt: null,
              retryGaveUpAt: null,
              retryAttempts: 0,
              retryNotBefore: null,
              retryLastError: null,
            })
            .where(eq(deliveries.id, id));
          if (row.receiptId)
            await tx
              .update(integrationReceipts)
              .set({ decision: null, reason: null })
              .where(eq(integrationReceipts.id, row.receiptId));
        }
      },
    });
}

export function inboundForgeClient(
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  factory: ForgeRoutingClientFactory,
  options?: Parameters<ForgeRoutingClientFactory>[2],
): ForgeRoutingClient {
  let resolved: Promise<ForgeRoutingClient> | undefined;
  const get = () => (resolved ??= factory(db, frozen, options));
  const client: ForgeRoutingClient = {
    getCommentTarget: async (input) => {
      const client = await get();
      if (!client.getCommentTarget) throw new RoutingRefusal("destination_access_revoked");
      return client.getCommentTarget(input);
    },
    getPullRequestTarget: async (input) => (await get()).getPullRequestTarget(input),
    listOpenPullRequestsByHead: async (input) => (await get()).listOpenPullRequestsByHead(input),
    resolveTagCommit: async (input) => (await get()).resolveTagCommit(input),
    getCollaboratorPermission: async (input) => (await get()).getCollaboratorPermission(input),
    getMemberAccessLevel: async (input) => (await get()).getMemberAccessLevel(input),
  };
  return wrapInboundClient(
    db,
    client,
    (operation) => forgeInboundKey(frozen, operation),
    "mode" in frozen
      ? { integrationId: frozen.anchor.integrationId }
      : frozen.config.via === "pat"
        ? { projectId: frozen.config.projectId }
        : { integrationId: frozen.config.integrationId },
    undefined,
    "mode" in frozen
      ? forgeInboundKey(frozen, "getPullRequestTarget").credentialKey
      : JSON.stringify([frozen.lifecycleRevision, frozen.accessRevision, frozen.secretUpdatedAt]),
  );
}

export function inboundObservationNeedsSettlement(observation: InboundFailureObservation): boolean {
  return observation.causes.some((cause) => cause.blocked || cause.firstFailedAt !== null);
}
/** Signed inbox evidence remains durable; only delivery demand is suppressed. Slow path only. */
export async function gateInboundDelivery(
  tx: AppDbOrTx,
  row: InboxDelivery,
  inbox: InboxOccurrence,
  observation: InboundFailureObservation,
): Promise<boolean> {
  if (!requiresEnrichment(inbox)) return false;
  let first = row.retryFirstFailedAt;
  for (const cause of observation.causes) {
    if (!matches(inbox, cause, row.preparedOccurrence !== null)) continue;
    const failedAt = cause.firstFailedAt ? new Date(cause.firstFailedAt) : null;
    if (failedAt && (!first || failedAt < first)) first = failedAt;
    if (!cause.blocked) continue;
    const admission = await externalCauseGate(tx, cause, {
      owner: { workKind: "integration_inbox_deliveries", workId: row.id },
      firstFailedAt: row.retryFirstFailedAt,
    });
    if (admission.blocked && !row.decisionSequence && !row.taskId) {
      await settleBlocked(tx, row, blockedReason(cause.errorClass));
      return true;
    }
  }
  if (first && (!row.retryFirstFailedAt || first < row.retryFirstFailedAt))
    await tx.update(deliveries).set({ retryFirstFailedAt: first }).where(eq(deliveries.id, row.id));
  return false;
}

async function lockFileOwners(
  tx: AppDbOrTx,
  pending: readonly import("@/server/external-failure").BlockedExternalWork[],
) {
  if (!pending.length) return { locked: [], skipped: [] };
  const rows = await tx
    .select()
    .from(attachments)
    .where(
      inArray(
        attachments.id,
        pending.map((link) => link.workId),
      ),
    );
  const parents = await lockOwnersSkipLocked(
    tx,
    deliveries,
    rows.map((row) => row.deliveryId),
  );
  const leaf = await lockOwnersSkipLocked(
    tx,
    attachments,
    rows.filter((row) => parents.locked.includes(row.deliveryId)).map((row) => row.id),
  );
  return {
    locked: pending.filter(
      (link) => leaf.locked.includes(link.workId) || !rows.some((row) => row.id === link.workId),
    ),
    skipped: pending.filter(
      (link) => !leaf.locked.includes(link.workId) && rows.some((row) => row.id === link.workId),
    ),
  };
}
