import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import type { Tx } from "@/server/task-state/tx";
import { dbNow } from "@/server/db/sql-clock";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { liveCanvasPullExpirySql } from "@/server/db/effective-due";
import {
  slackExternalCall,
  slackInstallationBlockedSql,
  SlackExternalAdmissionSuperseded,
} from "./external-work";
import { classifyExternalFailure, externalBlockedWorkSql } from "@/server/external-failure";
import { prepareNormalWorkProjectParticipants } from "@/server/db/normal-work-authority";
import { beginCanvasProviderDispatch, canvasProviderAttempt } from "./canvas-dispatch";
import type { ProviderAttemptOptions } from "../provider-registry";
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import {
  armObservationInvalidationIntent,
  withResultInputInvalidationDrain,
} from "@/server/engine/results/input-invalidation-intents";
import { ulid } from "ulid";
import { isJsonObject } from "@/lib/json-value";
import type { CanvasObservationMetadata } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import { retryWhileBusy, type ContentionRetryOptions } from "@/server/db/retry";
import { requireLiveDocumentRow, type LiveDocumentRow } from "@/server/db/live-document";
import {
  accountIntegrations,
  accountIntegrationProjects,
  documentBindings,
  documentObservations,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  projectIntegrations,
  slackInstallationSecrets,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial } from "@/server/engine/serials";
import { CanvasDocumentOwnerChangedError, withCanvasDocumentLocks } from "./canvas-document-lock";
import {
  canvasSemanticHash,
  canvasTitleText,
  renderCanvasDocument,
} from "@/server/integrations/slack/canvas-mirror";
import {
  confirmProviderDocumentObservation,
  ProviderBindingAuthorityChangedError,
} from "@/server/engine/documents";
import {
  providerScopeIdentity,
  requireActiveProviderActionStepClaim,
  type ProviderActionStepClaim,
} from "@/server/integrations/provider-entities";
import {
  lockProviderActorBindingContext,
  type ProviderBindingAuthorityActor,
} from "@/server/integrations/access";
import {
  providerRegistry,
  type ProviderBindingIdentity,
  type ProviderDocumentResult,
  type ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";

import { canvasLeaseAttempt, CanvasLeaseLostError } from "./due-work/canvas-lease";
export const canvasPullLeaseColumns = {
  table: documentBindings,
  idColumn: documentBindings.id,
  dueColumn: documentBindings.nextPullAt,
  claimTokenColumn: documentBindings.pullLeaseToken,
  rowLock: "update" as const,
  claimUntilColumn: documentBindings.pullLeaseExpiresAt,
};
/** Failed pulls retry at most this many times; demand producers arm the next one. */
export const CANVAS_PULL_MAX_FAILURE_RETRIES = 5;
const CANVAS_PULL_RETRY_BASE_MS = 30_000;

/** Delay before retry number `failures` (1-based): 30s, 60s, 120s, 240s, 480s; null past the cap. */
export function canvasPullRetryDelayMs(failures: number): number | null {
  if (!Number.isInteger(failures) || failures < 1 || failures > CANVAS_PULL_MAX_FAILURE_RETRIES)
    return null;
  return CANVAS_PULL_RETRY_BASE_MS * 2 ** (failures - 1);
}
export const EDITABLE_CANVAS_PULL_BATCH_SIZE = 20;

type AppDbOrTx = AppDb | Parameters<Parameters<AppDb["transaction"]>[0]>[0];

/**
 * Whether a `document_write` receipt on this binding has a step between its
 * Slack dispatch and its own read-back under a live claim. Slack may already
 * hold that write, so only the step's read-back may import it: that import
 * carries the write's rationale.
 */
export async function canvasWriteInFlight(
  db: AppDbOrTx,
  input: Readonly<{ projectId: string; bindingId: string; exceptReceiptId?: string }>,
): Promise<boolean> {
  const [inFlight] = await db
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .innerJoin(
      integrationActionReceipts,
      eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
    )
    .where(
      and(
        eq(integrationActionReceipts.projectId, input.projectId),
        eq(integrationActionReceipts.documentBindingId, input.bindingId),
        eq(integrationActionReceipts.providerOperation, "document_write"),
        input.exceptReceiptId === undefined
          ? undefined
          : ne(integrationActionReceipts.id, input.exceptReceiptId),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
        gt(integrationActionReceiptSteps.dispatchClaimExpiresAt, sql`CURRENT_TIMESTAMP`),
      ),
    )
    .limit(1);
  return inFlight !== undefined;
}

export type CanvasPullOutcome =
  | Readonly<{ kind: "not_provider_backed" }>
  | Readonly<{ kind: "busy" }>
  | Readonly<{
      kind: "unchanged" | "identity_changed" | "content_changed";
      documentRevisionId: string;
      observationId: string;
      semanticChanged: boolean;
    }>;

interface CanvasPullInput {
  projectId: string;
  documentId: string;
  actor: ProviderBindingAuthorityActor;
  force?: boolean;
  rationale?: string;
  providerActionStepClaim?: ProviderActionStepClaim;
  /** The pull is part of this caller's own Canvas write. */
  forWrite?: boolean;
  excludedResultAttemptId?: string;
}

/**
 * Only a write's own read-back may import that write, so the revision carries
 * the write's rationale. Pulls made by a write leave a write already in flight
 * to their own dispatch fence.
 */
async function deferToWriteInFlight(
  db: AppDbOrTx,
  input: Readonly<CanvasPullInput>,
  target: Readonly<{ projectId: string; bindingId: string }>,
): Promise<boolean> {
  if (input.providerActionStepClaim || input.forWrite) return false;
  return canvasWriteInFlight(db, target);
}

export interface CanvasPullDeps {
  readDocument?: (
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
    }>,
    attempt?: ProviderAttemptOptions,
  ) => Promise<ProviderDocumentResult>;
}

export interface ClaimedCanvasPull {
  claimedAt?: Date;
  document: LiveDocumentRow;
  binding: typeof documentBindings.$inferSelect;
  entity: typeof integrationEntities.$inferSelect;
  integration: typeof accountIntegrations.$inferSelect;
  projectBinding: typeof projectIntegrations.$inferSelect;
  observation: typeof documentObservations.$inferSelect | null;
}

function canvasPullDueSql(at: Date) {
  return and(
    eq(documentBindings.state, "live"),
    or(
      and(
        lte(documentBindings.nextPullAt, at),
        or(
          isNull(documentBindings.pullLeaseExpiresAt),
          lt(documentBindings.pullLeaseExpiresAt, at),
        ),
      ),
      and(isNotNull(documentBindings.pullLeaseToken), lt(documentBindings.pullLeaseExpiresAt, at)),
    ),
  );
}

export function editableCanvasPullCandidatesQuery(
  db: AppDbOrTx,
  at: Date,
  limit = EDITABLE_CANVAS_PULL_BATCH_SIZE,
  lock = true,
) {
  // The lease check constraint makes the two index ranges disjoint.
  // Preserve the due-time order before the per-candidate locks.
  const fresh = db
    .select({ id: documentBindings.id, nextPullAt: documentBindings.nextPullAt })
    .from(documentBindings)
    .where(
      and(
        sql`${documentBindings.state} = 'live'`,
        isNull(documentBindings.pullLeaseToken),
        lte(documentBindings.nextPullAt, at),
      ),
    )
    .orderBy(asc(documentBindings.nextPullAt), asc(documentBindings.id));
  const expiry = liveCanvasPullExpirySql(
    documentBindings.state,
    documentBindings.pullLeaseExpiresAt,
  );
  const expired = db
    .select({ id: documentBindings.id, nextPullAt: documentBindings.nextPullAt })
    .from(documentBindings)
    .where(and(isNotNull(documentBindings.pullLeaseToken), sql`${expiry} < ${at}::timestamptz`))
    .orderBy(asc(expiry), asc(documentBindings.id));
  const due = fresh.unionAll(expired).as("canvas_pull_due");
  const binding = db
    .select()
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.id, due.id),
        // Keep the version recheck on the locked row, without competing with its identity probe.
        sql`(SELECT (${canvasPullDueSql(at)}) AND NOT ${externalBlockedWorkSql("document_bindings", sql`${documentBindings.id}`)}) IS TRUE`,
      ),
    )
    .limit(1)
    .as("document_bindings");
  // Each eligible binding probes its parents by identity. The limits keep
  // PostgreSQL from flattening these point lookups into independent scans.
  const document = db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, documentBindings.documentId),
        eq(documents.projectId, documentBindings.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1)
    .as("documents");
  const entity = db
    .select()
    .from(integrationEntities)
    .where(
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
        eq(integrationEntities.availability, "available"),
      ),
    )
    .limit(1)
    .as("integration_entities");
  const integration = db
    .select()
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, documentBindings.accountIntegrationId),
        eq(accountIntegrations.provider, "slack"),
        isNull(accountIntegrations.disabledAt),
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          sql`EXISTS (
            SELECT 1 FROM ${accountIntegrationProjects}
            WHERE ${accountIntegrationProjects.accountIntegrationId} = ${accountIntegrations.id}
              AND ${accountIntegrationProjects.accountId} = ${accountIntegrations.accountId}
              AND ${accountIntegrationProjects.projectId} = ${documentBindings.projectId}
          )`,
        ),
        sql`(SELECT 1 FROM ${slackInstallationSecrets}
          WHERE ${slackInstallationSecrets.accountIntegrationId} = ${accountIntegrations.id}
            AND ${slackInstallationSecrets.healthCheckedAt} IS NOT NULL
            AND ${slackInstallationSecrets.healthError} IS NULL
          LIMIT 1) = 1`,
      ),
    )
    .limit(1)
    .as("account_integrations");
  const projectBinding = db
    .select()
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.id, documentBindings.projectIntegrationId),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .limit(1)
    .as("project_integrations");
  const observation = db
    .select()
    .from(documentObservations)
    .where(eq(documentObservations.id, documentBindings.currentObservationId))
    .limit(1)
    .as("document_observations");
  const query = db
    .select({
      document: documents,
      binding: documentBindings,
      entity: integrationEntities,
      integration: accountIntegrations,
      projectBinding: projectIntegrations,
      observation: documentObservations,
    })
    .from(due)
    .innerJoinLateral(binding, sql`true`)
    .innerJoinLateral(document, sql`true`)
    .innerJoinLateral(entity, sql`true`)
    .innerJoinLateral(integration, sql`true`)
    .innerJoinLateral(projectBinding, sql`true`)
    .leftJoinLateral(observation, sql`true`)
    .orderBy(asc(due.nextPullAt), asc(due.id))
    .limit(limit);
  return lock
    ? query.for("update", {
        of: [documentBindings, accountIntegrations, projectIntegrations, integrationEntities],
        skipLocked: true,
      })
    : query;
}

/**
 * Parse a Canvas `readDocument` result into title, markdown and observation
 * metadata.
 */
export function parseCanvasObservationResult(result: ProviderDocumentResult): Readonly<{
  title: string;
  markdown: string;
  metadata: CanvasObservationMetadata;
}> {
  if (
    !isJsonObject(result.data) ||
    typeof result.data.title !== "string" ||
    typeof result.data.markdown !== "string" ||
    typeof result.data.exactFingerprint !== "string" ||
    typeof result.data.semanticFingerprint !== "string" ||
    !Array.isArray(result.data.blocks) ||
    !Array.isArray(result.data.losses) ||
    typeof result.data.unresolvedContainers !== "boolean"
  ) {
    throw new Error("invalid_canvas_observation");
  }
  const blocks = result.data.blocks.flatMap((value) =>
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.tag === "string" &&
    typeof value.markdown === "string"
      ? [{ id: value.id, tag: value.tag, markdown: value.markdown }]
      : [],
  );
  if (blocks.length !== result.data.blocks.length) throw new Error("invalid_canvas_observation");
  const losses = result.data.losses.flatMap((value) => {
    if (
      !isJsonObject(value) ||
      (value.kind !== "fenced_code_language_unavailable" &&
        value.kind !== "unresolved_container") ||
      (value.blockId !== null && typeof value.blockId !== "string")
    ) {
      return [];
    }
    return [
      {
        kind:
          value.kind === "fenced_code_language_unavailable"
            ? ("fenced_code_language_unavailable" as const)
            : ("unresolved_container" as const),
        blockId: value.blockId,
      },
    ];
  });
  if (losses.length !== result.data.losses.length) throw new Error("invalid_canvas_observation");
  return {
    title: result.data.title,
    markdown: result.data.markdown,
    metadata: {
      exactFingerprint: result.data.exactFingerprint,
      semanticFingerprint: result.data.semanticFingerprint,
      blocks,
      losses,
      unresolvedContainers: result.data.unresolvedContainers,
    },
  };
}

/**
 * Whether a read-back says what the current revision already says, by the rule
 * editable conversion matches with. The first pull of a binding has no
 * observation and imports the read-back.
 */
function matchesRevision(
  document: LiveDocumentRow,
  parsed: Readonly<{ title: string; markdown: string }>,
): boolean {
  return (
    parsed.title === canvasTitleText(document.title) &&
    canvasSemanticHash(parsed.markdown) === canvasSemanticHash(renderCanvasDocument(document.body))
  );
}

export async function executeClaimedCanvasPull(
  db: AppDb,
  input: Readonly<CanvasPullInput>,
  deps: Readonly<CanvasPullDeps>,
  token: string,
  now: Date,
  claimedRow: ClaimedCanvasPull,
): Promise<CanvasPullOutcome> {
  try {
    const scope: ProviderBindingIdentity = Object.freeze({
      provider: "slack",
      accountId: claimedRow.integration.accountId,
      accountIntegrationId: claimedRow.integration.id,
      projectId: claimedRow.document.projectId,
      projectIntegrationId: claimedRow.projectBinding.id,
      lifecycleRevision: claimedRow.integration.lifecycleRevision,
      accessRevision: claimedRow.integration.accessRevision,
      bindingRevision: claimedRow.projectBinding.bindingRevision,
    });
    const entity: ProviderEntityIdentity = {
      integrationEntityId: claimedRow.entity.id,
      documentBindingId: claimedRow.binding.id,
      documentBindingRevision: claimedRow.binding.documentBindingRevision,
      externalId: claimedRow.entity.externalId,
    };
    const beforeAttempt = canvasLeaseAttempt(
      db,
      canvasPullLeaseColumns,
      claimedRow.binding.id,
      token,
    );
    await beforeAttempt();
    const dispatchLease = await beginCanvasProviderDispatch(
      db,
      claimedRow.binding,
      claimedRow.entity.externalId,
      input.providerActionStepClaim
        ? {
            kind: "action_step",
            id: input.providerActionStepClaim.stepId,
            receiptId: input.providerActionStepClaim.receiptId,
            dispatchToken: input.providerActionStepClaim.dispatchToken,
          }
        : { kind: "canvas_pull", id: claimedRow.binding.id, leaseToken: token },
      scope,
    );
    const attempt = {
      ...(await canvasProviderAttempt(
        db,
        claimedRow.binding,
        claimedRow.entity.externalId,
        dispatchLease,
      )),
      beforeAttempt,
    };
    const adapter = providerRegistry.require("slack", "document_read");
    const result = await slackExternalCall(
      db,
      claimedRow.integration,
      "slack_canvas_sync",
      "readDocument",
      () =>
        deps.readDocument
          ? deps.readDocument({ scope, entity }, attempt)
          : adapter.readDocument
            ? adapter.readDocument({ scope, entity }, attempt)
            : Promise.reject(new Error("provider_document_read_unavailable")),
      {
        leaseToken: token,
        now,
        workKind: "document_bindings",
        workId: claimedRow.binding.id,
        projectId: claimedRow.document.projectId,
        taskId: claimedRow.document.taskId,
      },
    );
    const parsed = parseCanvasObservationResult(result);
    const currentObservation = claimedRow.observation;
    if (currentObservation?.providerRevisionToken === result.providerRevisionToken) {
      await withCanvasDocumentLocks(
        db,
        claimedRow.document,
        input.actor.kind === "agent" ? [input.actor.taskId] : [],
        async (tx, ownerTaskId) => {
          if (!input.providerActionStepClaim)
            await prepareNormalWorkProjectParticipants(tx, [
              claimedRow.document.projectId,
              ...(input.actor.kind === "agent" && input.actor.taskProjectId
                ? [input.actor.taskProjectId]
                : []),
            ]);
          if (input.providerActionStepClaim) {
            await requireActiveProviderActionStepClaim(tx, {
              ...input.providerActionStepClaim,
              state: "dispatch_unknown",
            });
          }
          const context = await lockProviderActorBindingContext(
            tx,
            {
              accountIntegrationId: claimedRow.integration.id,
              bindingId: claimedRow.projectBinding.id,
              projectId: claimedRow.document.projectId,
              provider: "slack",
              lifecycleRevision: claimedRow.integration.lifecycleRevision,
              accessRevision: claimedRow.integration.accessRevision,
              bindingRevision: claimedRow.projectBinding.bindingRevision,
            },
            input.actor,
          );
          if (!context) throw new Error("provider_pull_authority_stale");
          const [authority] = await tx
            .select({ id: documentBindings.id })
            .from(documentBindings)
            .innerJoin(
              accountIntegrations,
              eq(accountIntegrations.id, documentBindings.accountIntegrationId),
            )
            .innerJoin(
              projectIntegrations,
              eq(projectIntegrations.id, documentBindings.projectIntegrationId),
            )
            .innerJoin(
              integrationEntities,
              and(
                eq(integrationEntities.id, documentBindings.integrationEntityId),
                eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
              ),
            )
            .where(
              and(
                eq(documentBindings.id, claimedRow.binding.id),
                eq(documentBindings.pullLeaseToken, token),
                sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
                eq(documentBindings.currentObservationId, currentObservation.id),
                eq(documentBindings.lifecycleRevision, claimedRow.binding.lifecycleRevision),
                eq(
                  documentBindings.projectBindingRevision,
                  claimedRow.binding.projectBindingRevision,
                ),
                eq(
                  documentBindings.documentBindingRevision,
                  claimedRow.binding.documentBindingRevision,
                ),
                isNull(accountIntegrations.disabledAt),
                isNull(projectIntegrations.disabledAt),
                eq(integrationEntities.availability, "available"),
                eq(accountIntegrations.lifecycleRevision, claimedRow.integration.lifecycleRevision),
                eq(projectIntegrations.bindingRevision, claimedRow.projectBinding.bindingRevision),
              ),
            )
            .limit(1)
            .for("update", {
              of: [documentBindings, accountIntegrations, projectIntegrations, integrationEntities],
            });
          if (!authority) throw new CanvasPullAuthorityStaleError();
          const [currentOwner] = await tx
            .select({ taskId: documents.taskId })
            .from(documents)
            .where(eq(documents.id, claimedRow.document.id))
            .limit(1);
          if (currentOwner?.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
          await tx
            .update(documentObservations)
            .set({ verifiedCurrentAt: now })
            .where(eq(documentObservations.id, currentObservation.id));
          await tx
            .update(documentBindings)
            .set({
              pullLeaseToken: null,
              pullLeaseExpiresAt: null,
              lastPullAt: now,
              pullFailureCount: 0,
            })
            .where(
              and(
                eq(documentBindings.id, claimedRow.binding.id),
                eq(documentBindings.pullLeaseToken, token),
                sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
              ),
            );
        },
      );
      return {
        kind: "unchanged",
        documentRevisionId: claimedRow.document.currentRevisionId,
        observationId: currentObservation.id,
        semanticChanged: false,
      };
    }
    // Slack I/O starts only after a step's dispatch commits, so a download
    // that saw an in-flight write is always followed by this check seeing it.
    if (
      await deferToWriteInFlight(db, input, {
        projectId: claimedRow.document.projectId,
        bindingId: claimedRow.binding.id,
      })
    ) {
      await db
        .update(documentBindings)
        .set({ pullLeaseToken: null, pullLeaseExpiresAt: null })
        .where(
          and(
            eq(documentBindings.id, claimedRow.binding.id),
            eq(documentBindings.pullLeaseToken, token),
          ),
        );
      return { kind: "busy" };
    }
    const previousSemantic = claimedRow.observation?.providerMetadata?.semanticFingerprint;
    if (
      previousSemantic === parsed.metadata.semanticFingerprint ||
      (claimedRow.observation !== null && matchesRevision(claimedRow.document, parsed))
    ) {
      const observationId = `document_observation_${ulid()}`;
      await withResultInputInvalidationDrain(db, () =>
        withCanvasDocumentLocks(
          db,
          claimedRow.document,
          input.actor.kind === "agent" ? [input.actor.taskId] : [],
          async (tx, ownerTaskId) => {
            if (!input.providerActionStepClaim)
              await prepareNormalWorkProjectParticipants(tx, [
                claimedRow.document.projectId,
                ...(input.actor.kind === "agent" && input.actor.taskProjectId
                  ? [input.actor.taskProjectId]
                  : []),
              ]);
            if (input.providerActionStepClaim) {
              await requireActiveProviderActionStepClaim(tx, {
                ...input.providerActionStepClaim,
                state: "dispatch_unknown",
              });
            }
            const context = await lockProviderActorBindingContext(
              tx,
              {
                accountIntegrationId: claimedRow.integration.id,
                bindingId: claimedRow.projectBinding.id,
                projectId: claimedRow.document.projectId,
                provider: "slack",
                lifecycleRevision: claimedRow.integration.lifecycleRevision,
                accessRevision: claimedRow.integration.accessRevision,
                bindingRevision: claimedRow.projectBinding.bindingRevision,
              },
              input.actor,
            );
            if (!context) throw new Error("provider_pull_authority_stale");
            const [authority] = await tx
              .select({ id: documentBindings.id })
              .from(documentBindings)
              .innerJoin(
                accountIntegrations,
                eq(accountIntegrations.id, documentBindings.accountIntegrationId),
              )
              .innerJoin(
                projectIntegrations,
                eq(projectIntegrations.id, documentBindings.projectIntegrationId),
              )
              .innerJoin(
                integrationEntities,
                and(
                  eq(integrationEntities.id, documentBindings.integrationEntityId),
                  eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
                ),
              )
              .where(
                and(
                  eq(documentBindings.id, claimedRow.binding.id),
                  eq(documentBindings.pullLeaseToken, token),
                  sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
                  eq(
                    documentBindings.documentBindingRevision,
                    claimedRow.binding.documentBindingRevision,
                  ),
                  eq(documentBindings.lifecycleRevision, claimedRow.binding.lifecycleRevision),
                  eq(
                    documentBindings.projectBindingRevision,
                    claimedRow.binding.projectBindingRevision,
                  ),
                  isNull(accountIntegrations.disabledAt),
                  isNull(projectIntegrations.disabledAt),
                  eq(integrationEntities.availability, "available"),
                  eq(
                    accountIntegrations.lifecycleRevision,
                    claimedRow.integration.lifecycleRevision,
                  ),
                  eq(
                    projectIntegrations.bindingRevision,
                    claimedRow.projectBinding.bindingRevision,
                  ),
                ),
              )
              .limit(1)
              .for("update", {
                of: [
                  documentBindings,
                  accountIntegrations,
                  projectIntegrations,
                  integrationEntities,
                ],
              });
            if (!authority) throw new CanvasPullAuthorityStaleError();
            const [currentOwner] = await tx
              .select({ taskId: documents.taskId })
              .from(documents)
              .where(eq(documents.id, claimedRow.document.id))
              .limit(1);
            if (currentOwner?.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
            const observationNumber = await allocateProjectOwnedSerial(
              tx,
              claimedRow.document.projectId,
              "observation",
            );
            await tx.insert(documentObservations).values({
              id: observationId,
              projectId: claimedRow.document.projectId,
              number: observationNumber,
              bindingId: claimedRow.binding.id,
              documentId: claimedRow.document.id,
              documentRevisionId: claimedRow.document.currentRevisionId,
              providerRevisionToken: result.providerRevisionToken,
              providerContentHash: parsed.metadata.semanticFingerprint,
              providerMetadata: parsed.metadata,
              cause: "canvas_identity_change",
              providerActorExternalId: result.providerActorExternalId,
              mappedUserId: null,
              observedAt: now,
              verifiedCurrentAt: now,
              availability: "available",
            });
            // Identity churn records no revision, so the document row stays as it
            // was; the observation still points at the exact revision the claim saw.
            const [current] = await tx
              .select({ id: documents.id })
              .from(documents)
              .where(
                and(
                  eq(documents.id, claimedRow.document.id),
                  eq(documents.state, "live"),
                  eq(documents.version, claimedRow.document.version),
                  eq(documents.currentRevisionId, claimedRow.document.currentRevisionId),
                ),
              )
              .limit(1)
              .for("update");
            if (!current) throw new Error("provider_pull_document_stale");
            await tx
              .update(documentBindings)
              .set({
                currentObservationId: observationId,
                documentBindingRevision: claimedRow.binding.documentBindingRevision + 1,
                pullLeaseToken: null,
                pullLeaseExpiresAt: null,
                lastPullAt: now,
                pullFailureCount: 0,
              })
              .where(
                and(
                  eq(documentBindings.id, claimedRow.binding.id),
                  eq(documentBindings.pullLeaseToken, token),
                  sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
                  eq(
                    documentBindings.documentBindingRevision,
                    claimedRow.binding.documentBindingRevision,
                  ),
                ),
              );
            await armObservationInvalidationIntent(tx, {
              projectId: claimedRow.document.projectId,
              documentId: claimedRow.document.id,
              bindingId: claimedRow.binding.id,
              change: { kind: "advance", observationId },
            });
          },
        ),
      );
      return {
        kind: "identity_changed",
        documentRevisionId: claimedRow.document.currentRevisionId,
        observationId,
        semanticChanged: false,
      };
    }

    const confirmed = await confirmProviderDocumentObservation(db, {
      projectId: claimedRow.document.projectId,
      documentId: claimedRow.document.id,
      bindingId: claimedRow.binding.id,
      expectedDocumentVersion: claimedRow.document.version,
      expectedLifecycleRevision: claimedRow.binding.lifecycleRevision,
      expectedAccessRevision: claimedRow.integration.accessRevision,
      readCredential: input.providerActionStepClaim ? undefined : scope,
      expectedBindingRevision: claimedRow.binding.projectBindingRevision,
      expectedDocumentBindingRevision: claimedRow.binding.documentBindingRevision,
      expectedPullLeaseToken: token,
      expectedAccountIntegrationId: claimedRow.integration.id,
      expectedProjectIntegrationId: claimedRow.projectBinding.id,
      expectedIntegrationEntityId: claimedRow.entity.id,
      authorityActor: input.actor,
      providerActionStepClaim: input.providerActionStepClaim,
      excludedResultAttemptId: input.excludedResultAttemptId,
      title: parsed.title,
      markdown: parsed.markdown,
      rationale: input.rationale ?? "Import Slack Canvas read-back",
      cause: "canvas_pull",
      providerRevisionToken: result.providerRevisionToken,
      providerContentHash: parsed.metadata.semanticFingerprint,
      providerMetadata: parsed.metadata,
      providerActorExternalId: result.providerActorExternalId,
      observedAt: now,
    });
    await db
      .update(documentBindings)
      .set({
        pullLeaseToken: null,
        pullLeaseExpiresAt: null,
        lastPullAt: now,
        pullFailureCount: 0,
      })
      .where(
        and(
          eq(documentBindings.id, claimedRow.binding.id),
          eq(documentBindings.pullLeaseToken, token),
          sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
        ),
      );
    return {
      kind: "content_changed",
      documentRevisionId: confirmed.document.revision.id,
      observationId: confirmed.observationId,
      semanticChanged: true,
    };
  } catch (error) {
    if (error instanceof CanvasLeaseLostError) throw error;
    const failures =
      claimedRow.binding.pullFailureCount +
      (error instanceof SlackExternalAdmissionSuperseded ? 0 : 1);
    const terminal = ["access", "unit"].includes(
      classifyExternalFailure(error instanceof Error ? error : {}).disposition,
    );
    const retryMs = terminal
      ? null
      : error instanceof SlackExternalAdmissionSuperseded
        ? 1000
        : canvasPullRetryDelayMs(failures);
    await db
      .update(documentBindings)
      .set({
        pullLeaseToken: null,
        pullLeaseExpiresAt: null,
        // Past the retry cap only producer demand schedules the next pull.
        ...(retryMs === null
          ? { nextPullAt: null }
          : {
              nextPullAt: sql`CASE WHEN ${slackInstallationBlockedSql(claimedRow.integration.id)} THEN NULL ELSE least(${documentBindings.nextPullAt}, CURRENT_TIMESTAMP + make_interval(secs => ${retryMs / 1000})) END`,
            }),
        pullFailureCount: failures,
      })
      .where(
        and(
          eq(documentBindings.id, claimedRow.binding.id),
          eq(documentBindings.pullLeaseToken, token),
          sql`${documentBindings.pullLeaseExpiresAt} > CURRENT_TIMESTAMP`,
        ),
      );
    throw error;
  }
}

/**
 * A forced pull waits out a concurrent pull's lease for as long as a Canvas
 * dispatch join: the holder's Slack read is bounded by the same window.
 */
export const FORCED_PULL_CONTENTION_RETRY = {
  budgetMs: 45_000,
  baseDelayMs: 50,
  maxDelayMs: 1_000,
} as const satisfies ContentionRetryOptions;

/** A concurrent pull held the Canvas for the whole forced-pull budget; retryable. */
export class CanvasPullBusyError extends Error {
  constructor() {
    super("provider_pull_busy");
    this.name = "CanvasPullBusyError";
  }
}

/**
 * The binding or entity authority (availability, disablement, binding clocks)
 * moved between the pull's claim and its commit; nothing was applied. The
 * actor's own authority failing stays a plain refusal.
 */
export class CanvasPullAuthorityStaleError extends Error {
  constructor() {
    super("provider_pull_authority_stale");
    this.name = "CanvasPullAuthorityStaleError";
  }
}

/**
 * A read-side pull whose binding authority moved mid-flight committed nothing,
 * whether Slack returned the same content (`CanvasPullAuthorityStaleError`) or
 * new content (`ProviderBindingAuthorityChangedError` from the observation
 * commit), so the reader serves the stored projection; the next pull sees the
 * new authority. Actor authority failures still propagate.
 */
export async function servingStoredOnStaleAuthority(
  pull: Promise<CanvasPullOutcome>,
): Promise<CanvasPullOutcome> {
  try {
    return await pull;
  } catch (error) {
    if (
      error instanceof CanvasPullAuthorityStaleError ||
      error instanceof ProviderBindingAuthorityChangedError
    )
      return { kind: "busy" };
    throw error;
  }
}

/**
 * Force a pull, retrying `busy` under {@link FORCED_PULL_CONTENTION_RETRY}.
 * Returns `busy` only once a concurrent pull held the lease for the whole budget.
 */
export async function pullEditableSlackCanvasOutlastingLease(
  db: AppDb,
  input: Readonly<Omit<CanvasPullInput, "force">>,
  deps: Readonly<CanvasPullDeps> = {},
): Promise<CanvasPullOutcome> {
  try {
    return await retryWhileBusy(
      async () => {
        const outcome = await pullEditableSlackCanvas(db, { ...input, force: true }, deps);
        if (outcome.kind === "busy") throw new CanvasPullBusyError();
        return outcome;
      },
      { ...FORCED_PULL_CONTENTION_RETRY, isBusy: (error) => error instanceof CanvasPullBusyError },
    );
  } catch (error) {
    if (error instanceof CanvasPullBusyError) return { kind: "busy" };
    throw error;
  }
}

export async function pullEditableSlackCanvas(
  db: AppDb,
  input: Readonly<CanvasPullInput>,
  deps: Readonly<CanvasPullDeps> = {},
): Promise<CanvasPullOutcome> {
  if (
    input.actor.kind === "agent" &&
    input.actor.resultDocumentEffect !== undefined &&
    input.actor.resultDocumentEffect.documentId !== input.documentId
  ) {
    throw new Error("provider_pull_authority_stale");
  }
  const token = ulid();
  const now = new Date();
  const claimed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        document: documents,
        binding: documentBindings,
        entity: integrationEntities,
        integration: accountIntegrations,
        projectBinding: projectIntegrations,
        observation: documentObservations,
      })
      .from(documents)
      .innerJoin(
        documentBindings,
        and(
          eq(documentBindings.documentId, documents.id),
          eq(documentBindings.projectId, documents.projectId),
          eq(documentBindings.state, "live"),
        ),
      )
      .innerJoin(
        integrationEntities,
        and(
          eq(integrationEntities.id, documentBindings.integrationEntityId),
          eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
        ),
      )
      .innerJoin(
        accountIntegrations,
        eq(accountIntegrations.id, documentBindings.accountIntegrationId),
      )
      .innerJoin(
        projectIntegrations,
        eq(projectIntegrations.id, documentBindings.projectIntegrationId),
      )
      .leftJoin(
        documentObservations,
        eq(documentObservations.id, documentBindings.currentObservationId),
      )
      .where(
        and(
          eq(documents.id, input.documentId),
          eq(documents.projectId, input.projectId),
          sql`NOT ${externalBlockedWorkSql("document_bindings", sql`${documentBindings.id}`)}`,
          eq(documents.state, "live"),
          eq(accountIntegrations.provider, "slack"),
          isNull(accountIntegrations.disabledAt),
          isNull(projectIntegrations.disabledAt),
          eq(integrationEntities.availability, "available"),
          input.providerActionStepClaim
            ? and(
                eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
                eq(documentBindings.projectBindingRevision, projectIntegrations.bindingRevision),
              )
            : undefined,
          input.force === true
            ? undefined
            : or(isNull(documentBindings.nextPullAt), lt(documentBindings.nextPullAt, now)),
        ),
      )
      .limit(1);
    if (!row) return { outcome: "unbacked" as const };
    // Another pull holds the lease: contention, never evidence of missing backing.
    if (row.binding.pullLeaseExpiresAt !== null && row.binding.pullLeaseExpiresAt >= now) {
      return { outcome: "busy" as const };
    }
    if (
      await deferToWriteInFlight(tx, input, {
        projectId: row.document.projectId,
        bindingId: row.binding.id,
      })
    ) {
      return { outcome: "busy" as const };
    }
    const context = await lockProviderActorBindingContext(
      tx,
      {
        accountIntegrationId: row.integration.id,
        bindingId: row.projectBinding.id,
        projectId: row.document.projectId,
        provider: "slack",
        lifecycleRevision: row.integration.lifecycleRevision,
        accessRevision: row.integration.accessRevision,
        bindingRevision: row.projectBinding.bindingRevision,
      },
      input.actor,
      { skipLocked: input.force !== true },
    );
    if (!context) return { outcome: "unbacked" as const };
    const [entity] = await tx
      .select({ id: integrationEntities.id })
      .from(integrationEntities)
      .where(
        and(
          eq(integrationEntities.id, row.entity.id),
          eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
          eq(integrationEntities.availability, "available"),
        ),
      )
      .limit(1)
      .for("share", input.force === true ? undefined : { skipLocked: true });
    if (!entity) return { outcome: "unbacked" as const };
    const updated = await tx
      .update(documentBindings)
      .set({
        pullLeaseToken: token,
        pullLeaseExpiresAt: sql`CURRENT_TIMESTAMP + interval '300 seconds'`,
        nextPullAt: null,
      })
      .where(
        and(
          eq(documentBindings.id, row.binding.id),
          eq(documentBindings.state, "live"),
          row.binding.currentObservationId === null
            ? isNull(documentBindings.currentObservationId)
            : eq(documentBindings.currentObservationId, row.binding.currentObservationId),
          eq(documentBindings.lifecycleRevision, row.binding.lifecycleRevision),
          eq(documentBindings.projectBindingRevision, row.binding.projectBindingRevision),
          eq(documentBindings.documentBindingRevision, row.binding.documentBindingRevision),
          or(
            isNull(documentBindings.pullLeaseExpiresAt),
            lt(documentBindings.pullLeaseExpiresAt, now),
          ),
        ),
      )
      .returning({ id: documentBindings.id });
    // A selected live binding whose claim matched nothing lost a race to a
    // concurrent pull (lease, observation or binding clock moved).
    if (updated.length !== 1) return { outcome: "busy" as const };
    return {
      outcome: "claimed" as const,
      row: { ...row, document: requireLiveDocumentRow(row.document) },
    };
  });
  if (claimed.outcome === "unbacked") return { kind: "not_provider_backed" };
  if (claimed.outcome === "busy") return { kind: "busy" };
  const claimedRow = claimed.row;
  return executeClaimedCanvasPull(db, input, deps, token, now, claimedRow);
}

export function leaseEditableCanvasPullCandidatesQuery(
  db: AppDbOrTx,
  ids: string[],
  at: Date,
  token: string,
) {
  return db
    .update(documentBindings)
    .set({
      pullLeaseToken: token,
      pullLeaseExpiresAt: sql`CURRENT_TIMESTAMP + interval '300 seconds'`,
      nextPullAt: null,
    })
    .where(
      and(
        inArray(documentBindings.id, ids),
        eq(documentBindings.state, "live"),
        or(
          isNull(documentBindings.pullLeaseExpiresAt),
          lt(documentBindings.pullLeaseExpiresAt, at),
        ),
      ),
    )
    .returning({ id: documentBindings.id });
}

export async function releaseUnstartedCanvasPull(
  tx: Tx,
  { binding }: ClaimedCanvasPull,
): Promise<void> {
  if (!binding.pullLeaseToken) return;
  await tx
    .update(documentBindings)
    .set({ pullLeaseToken: null, pullLeaseExpiresAt: null, nextPullAt: dbNow() })
    .where(
      and(
        eq(documentBindings.id, binding.id),
        eq(documentBindings.pullLeaseToken, binding.pullLeaseToken),
        eq(documentBindings.state, "live"),
      ),
    );
  wakeDueWorkJobs(["slack-canvas-pull"]);
}

/** Claim a bounded batch under the shared manual/scheduled pull lease. */
export async function claimEditableCanvasPulls(
  db: AppDb,
  options: { limit: number; now?: Date },
): Promise<ClaimedCanvasPull[]> {
  const at = options.now ?? new Date();
  if (idleClaimProbe(db) && !(await editableCanvasPullCandidatesQuery(db, at, 1, false)).length)
    return [];
  const token = ulid();
  const rows = await db.transaction(async (tx) => {
    const candidates = await editableCanvasPullCandidatesQuery(tx, at, options.limit);
    if (candidates.length === 0) return [];
    const claimed = await leaseEditableCanvasPullCandidatesQuery(
      tx,
      candidates.map((row) => row.binding.id),
      at,
      token,
    );
    const ids = new Set(claimed.map((row) => row.id));
    return candidates
      .filter((row) => ids.has(row.binding.id))
      .map((row) => ({
        ...row,
        claimedAt: at,
        binding: { ...row.binding, pullLeaseToken: token },
        document: requireLiveDocumentRow(row.document),
      }));
  });
  return rows;
}
