import { assertDocumentBodyHasNoAttachments } from "@/server/engine/documents";
import { canvasProviderAttempt } from "./canvas-dispatch";
import { SLACK_PROVIDER_CALL_MAX_MS } from "@/server/db/provider-dispatch-lease";
import type { ProviderAttemptOptions } from "../provider-registry";
import { mergeSlackInstallation } from "./provider-storage";
import { isCanvasAccessCleanupPending, withCanvasContentDispatch } from "./canvas-content-barrier";
import { slackCanvasInstallationFence } from "./canvas-authority";
import { SLACK_AUTHORITY } from "./routing-types";
import { lockProjectRow } from "@/server/engine/project-row-lock";
import type { RoutingAuthorityFence } from "@/server/integrations/routing/access-fence";
import { createHash } from "node:crypto";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  isPaddingBlock,
  planBlockEdits,
  splitMarkdownBlocks,
  type AddressedBlock,
  type BlockEdit,
} from "@/lib/markdown-merge";
import type { AppDb } from "@/server/db/client";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import {
  startContentionRetry,
  type ContentionRetryOptions,
  type ContentionRetrySchedule,
} from "@/server/db/retry";
import type { SyncDb } from "@/server/integrations/provider-sync-storage";
import type { CanvasObservationMetadata } from "@/server/db/json-types";
import { requireLiveDocumentRow } from "@/server/db/live-document";
import {
  accountIntegrations,
  agents,
  documentBindings,
  documentObservations,
  documentRevisions,
  documents,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  members,
  slackInstallationSecrets,
  projectIntegrations,
  projects,
  taskDocumentAttachments,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import { advanceAttachmentForDirectWriteInTransaction } from "@/server/engine/document-attachments";
import { publishDocumentTaskChanges } from "@/server/engine/document-task-publication";
import {
  lockProviderActorBindingContext,
  lockProviderBindingContext,
  type IntegrationTx,
  type ProviderBindingAuthorityActor,
} from "@/server/integrations/access";
import { canonicalSha256 } from "@/server/task-state/effective-launch";
import { SlackApiError } from "./client";
import {
  claimProviderActionStepContinuation,
  claimProviderActionStepReconciliation,
  releaseProviderActionStepRecoveryClaim,
  type ProviderActionStepClaim,
  confirmProviderActionStep,
  createProviderActionStep,
  dispatchProviderActionStep,
  ProviderEntityError,
  supersedeProviderActionStep,
  restoreUnsentProviderActionStep,
} from "@/server/integrations/provider-entities";
import {
  providerRegistry,
  type ProviderBindingIdentity,
  type ProviderDocumentResult,
  type ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import {
  canvasBodyMarkdown,
  mergeCanvasDocuments,
  type CanvasDocument,
  type CanvasMergeConflict,
} from "./canvas-round-trip";
import { CanvasDocumentOwnerChangedError } from "./canvas-document-lock";
import {
  CanvasPullBusyError,
  canvasWriteInFlight,
  pullEditableSlackCanvasOutlastingLease,
  type CanvasPullOutcome,
} from "./canvas-round-trip-service";
import {
  canonicalizeCanvasMarkdown,
  canvasSemanticHash,
  canvasTitleMarkdown,
  canvasTitleText,
  renderCanvasDocument,
} from "./canvas-mirror";
import {
  armResultInputInvalidationIntent,
  withResultInputInvalidationDrain,
} from "@/server/engine/results/input-invalidation-intents";

export type CanvasMutationActor = Exclude<ProviderBindingAuthorityActor, { kind: "system" }>;
export type CanvasMutationOutcome =
  | {
      kind: "saved";
      documentId: string;
      version: number;
      revisionId: string;
      observationId: string;
      appliedSteps: number;
    }
  | {
      kind: "conflict" | "ambiguous_conflict";
      base: CanvasDocument;
      slackLatest: CanvasDocument;
      proposed: CanvasDocument;
      conflicts: readonly CanvasMergeConflict[];
      latestRevisionId: string;
      latestObservationId: string;
      appliedSteps: number;
    }
  | {
      kind: "stale_version";
      version: number;
    };
type Loaded = Awaited<ReturnType<typeof loadCanvas>>;

const DISPATCH_CLAIM_TTL_MS = 30_000;
const DISPATCH_JOIN_POLL_MS = 50;
const DISPATCH_JOIN_TIMEOUT_MS = 45_000;
/**
 * Wait behind another dispatcher's ready step: the budget outlasts its
 * dispatch claim TTL. Exhaustion raises `LockContentionBusyError`.
 */
const READY_STEP_JOIN_RETRY = {
  budgetMs: DISPATCH_JOIN_TIMEOUT_MS,
  baseDelayMs: DISPATCH_JOIN_POLL_MS,
  maxDelayMs: 1_000,
} as const satisfies ContentionRetryOptions;
export { CanvasPullBusyError };

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The one spelling a proposal body has before it is hashed, merged, planned or
 * sent: sanitized of the syntax Slack could execute, headings clamped to the
 * depth Slack stores, and canonicalized to Slack's own reflow. Read-back
 * blocks are already canonical, so prose the proposal did not touch diffs
 * equal against the latest observation.
 */
export function normalizeCanvasBody(body: string): string {
  return renderCanvasDocument(body);
}

function sha256(value: JsonValue): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Two bodies are the same document when they agree line for line, trimmed. */
function sameBody(left: string, right: string): boolean {
  const normalize = (value: string) =>
    value
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n")
      .trim();
  return normalize(left) === normalize(right);
}

async function loadCanvas(db: AppDb, projectId: string, documentId: string) {
  const [row] = await db
    .select({
      document: documents,
      binding: documentBindings,
      observation: documentObservations,
      entity: integrationEntities,
      integration: accountIntegrations,
      installationSecrets: slackInstallationSecrets,
      projectBinding: projectIntegrations,
    })
    .from(documents)
    .innerJoin(
      documentBindings,
      and(eq(documentBindings.documentId, documents.id), eq(documentBindings.state, "live")),
    )
    .innerJoin(
      documentObservations,
      eq(documentObservations.id, documentBindings.currentObservationId),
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
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      projectIntegrations,
      eq(projectIntegrations.id, documentBindings.projectIntegrationId),
    )
    .where(
      and(
        eq(documents.projectId, projectId),
        eq(documents.id, documentId),
        eq(documents.state, "live"),
        eq(accountIntegrations.provider, "slack"),
        eq(integrationEntities.availability, "available"),
        eq(documentBindings.lifecycleRevision, accountIntegrations.lifecycleRevision),
        eq(documentBindings.projectBindingRevision, projectIntegrations.bindingRevision),
      ),
    )
    .limit(1);
  return row
    ? {
        ...row,
        integration: mergeSlackInstallation(row.integration, row.installationSecrets),
        document: requireLiveDocumentRow(row.document),
      }
    : null;
}
function documentFromRevision(row: typeof documentRevisions.$inferSelect): CanvasDocument {
  return { title: row.title, body: row.canonicalMarkdown };
}
function currentDocument(row: NonNullable<Loaded>): CanvasDocument {
  return { title: row.document.title, body: row.document.body };
}
function providerScope(row: NonNullable<Loaded>): ProviderBindingIdentity {
  return {
    provider: "slack",
    accountId: row.integration.accountId,
    accountIntegrationId: row.integration.id,
    projectId: row.document.projectId,
    projectIntegrationId: row.projectBinding.id,
    lifecycleRevision: row.integration.lifecycleRevision,
    accessRevision: row.integration.accessRevision,
    bindingRevision: row.projectBinding.bindingRevision,
  };
}
function providerEntity(row: NonNullable<Loaded>): ProviderEntityIdentity {
  return {
    integrationEntityId: row.entity.id,
    documentBindingId: row.binding.id,
    documentBindingRevision: row.binding.documentBindingRevision,
    externalId: row.entity.externalId,
  };
}

async function lockMutationAuthority(
  tx: IntegrationTx,
  row: NonNullable<Loaded>,
  actor: CanvasMutationActor,
): Promise<boolean> {
  if (
    actor.kind === "agent" &&
    actor.resultDocumentEffect !== undefined &&
    actor.resultDocumentEffect.documentId !== row.document.id
  ) {
    return false;
  }
  const target = {
    accountIntegrationId: row.integration.id,
    bindingId: row.projectBinding.id,
    projectId: row.document.projectId,
    provider: "slack" as const,
    lifecycleRevision: row.integration.lifecycleRevision,
    accessRevision: row.integration.accessRevision,
    bindingRevision: row.projectBinding.bindingRevision,
  };
  if (actor.kind === "user") {
    return (
      (await lockProviderBindingContext(tx, {
        ...target,
        actorUserId: actor.userId,
      })) !== null
    );
  }
  const context = await lockProviderActorBindingContext(tx, target, actor);
  if (!context) return false;
  if (actor.resultDocumentEffect?.goalDocumentHeadId) return true;
  if (row.document.placement === "task" && row.document.sourceTaskId === actor.taskId) return true;
  const [grant] = await tx
    .select({ id: taskDocumentAttachments.id })
    .from(taskDocumentAttachments)
    .where(
      and(
        eq(taskDocumentAttachments.documentProjectId, row.document.projectId),
        eq(taskDocumentAttachments.documentId, row.document.id),
        eq(taskDocumentAttachments.accountId, row.integration.accountId),
        eq(taskDocumentAttachments.taskProjectId, actor.taskProjectId ?? row.document.projectId),
        eq(taskDocumentAttachments.taskId, actor.taskId),
        eq(taskDocumentAttachments.agentAccess, "edit"),
        isNull(taskDocumentAttachments.revokedAt),
      ),
    )
    .limit(1);
  return grant !== undefined;
}

async function assertMutationAuthority(
  db: AppDb,
  row: NonNullable<Loaded>,
  actor: CanvasMutationActor,
): Promise<void> {
  const authorized = await db.transaction((tx) => lockMutationAuthority(tx, row, actor));
  if (!authorized) throw new Error("provider_mutation_authority_stale");
}

/**
 * One Slack change, planned from the latest observation and about to become a
 * receipt step. `kind`/`id` are the step's logical region; the id of a body
 * region is a hash of the anchor block and the intent, so the same edit
 * planned by three concurrent callers lands on one step.
 */
export interface CanvasOperation {
  kind: "title" | "body";
  id: string;
  target: string | null;
  intent: JsonValue;
  payload: JsonValue;
}

export class UnsafeCanvasRebuildError extends Error {
  constructor() {
    super("unsafe_canvas_rebuild");
  }
}

/**
 * Whether a whole-document `replace` can be trusted to rewrite only what unc
 * believes is there. A read-back with formatting losses, a container whose id
 * never resolved, or an id-less block is a canvas whose content unc cannot
 * reproduce, and resending the projection over it would rewrite a human's
 * formatting unasked.
 */
function canRebuildCanvas(metadata: CanvasObservationMetadata | null): boolean {
  return (
    metadata !== null &&
    !metadata.unresolvedContainers &&
    metadata.losses.length === 0 &&
    metadata.blocks.every((block) => block.id !== "")
  );
}

function markdownHash(markdown: string): string {
  return sha256(canonicalizeCanvasMarkdown(markdown).trim());
}

function bodyRegionId(anchorBlockId: string, intent: JsonValue): string {
  return sha256([anchorBlockId, intent]);
}

function contentPayload(
  operation: "replace" | "insert_after" | "insert_at_start" | "insert_at_end",
  markdown: string,
  sectionId?: string,
): JsonValue {
  return {
    change: {
      operation,
      ...(sectionId === undefined ? {} : { section_id: sectionId }),
      document_content: { type: "markdown", markdown },
    },
  };
}

function deletePayload(sectionId: string): JsonValue {
  return { change: { operation: "delete", section_id: sectionId } };
}

/** The blocks a write can target: everything the read-back holds minus padding. */
function addressableBlocks(metadata: CanvasObservationMetadata | null): AddressedBlock[] {
  return (metadata?.blocks ?? [])
    .filter((block) => !isPaddingBlock(block.markdown))
    .map((block) => ({ id: block.id, markdown: block.markdown }));
}

/** One whole-document `replace`, which re-mints every section id. */
function rebuildOperation(
  metadata: CanvasObservationMetadata | null,
  body: string,
): CanvasOperation {
  if (!canRebuildCanvas(metadata)) throw new UnsafeCanvasRebuildError();
  const intent: JsonValue = { action: "rebuild", markdownHash: markdownHash(body) };
  return {
    kind: "body",
    id: bodyRegionId("", intent),
    target: null,
    intent,
    payload: contentPayload("replace", body),
  };
}

/** The first Slack change of a planned block edit, with the ids it touches. */
function operationForEdit(edit: BlockEdit): CanvasOperation {
  if (edit.kind === "replace_run") {
    const [anchorBlockId] = edit.targetIds;
    if (anchorBlockId === undefined) throw new Error("provider_mutation_plan_unavailable");
    // `blockIds[0]` is the anchor the replace rewrites; the rest are the tails
    // a later step deletes.
    const intent: JsonValue = {
      action: "replace_run",
      anchorBlockId,
      blockIds: edit.targetIds,
      markdownHash: markdownHash(edit.markdown),
    };
    return {
      kind: "body",
      id: bodyRegionId(anchorBlockId, intent),
      target: anchorBlockId,
      intent,
      payload: contentPayload("replace", edit.markdown, anchorBlockId),
    };
  }
  if (edit.kind === "insert") {
    const placement =
      edit.afterId !== undefined
        ? "insert_after"
        : edit.atStart === true
          ? "insert_at_start"
          : "insert_at_end";
    const anchorBlockId = edit.afterId ?? "";
    const intent: JsonValue = {
      action: "insert",
      placement,
      anchorBlockId,
      blockIds: [],
      markdownHash: markdownHash(edit.markdown),
    };
    return {
      kind: "body",
      id: bodyRegionId(anchorBlockId, intent),
      target: edit.afterId ?? null,
      intent,
      payload:
        edit.afterId !== undefined
          ? contentPayload("insert_after", edit.markdown, edit.afterId)
          : contentPayload(placement, edit.markdown),
    };
  }
  const [blockId] = edit.ids;
  if (blockId === undefined) throw new Error("provider_mutation_plan_unavailable");
  const intent: JsonValue = { action: "delete", anchorBlockId: blockId, blockIds: edit.ids };
  return {
    kind: "body",
    id: bodyRegionId(blockId, intent),
    target: blockId,
    intent,
    payload: deletePayload(blockId),
  };
}

/**
 * The next Slack change that moves the canvas toward `target`, or null when
 * it is already there.
 *
 * The rename comes first. Then the tails of a confirmed `replace_run`: a
 * replace rewrites its anchor block and leaves the rest of the run in place,
 * so each remaining id is deleted before anything else is planned — a resume
 * after a crash finds them the same way. Then one block edit at a time from
 * the diff between the latest observation's blocks and the target body, every
 * Slack id resolved from that observation. A canvas with no addressable
 * blocks, or a diff that touches every one of them, is rebuilt with one
 * whole `replace`; a block that cannot be addressed makes that rebuild the
 * only option, and a rebuild the read-back cannot vouch for is refused.
 */
export function planCanvasOperation(input: {
  metadata: CanvasObservationMetadata | null;
  latest: CanvasDocument;
  target: CanvasDocument;
  confirmedSteps: readonly Pick<
    typeof integrationActionReceiptSteps.$inferSelect,
    "logicalIntent"
  >[];
}): CanvasOperation | null {
  const { metadata, latest, target, confirmedSteps } = input;
  if (latest.title !== target.title)
    return {
      kind: "title",
      id: "title",
      target: null,
      intent: { action: "rename", title: target.title },
      payload: {
        change: {
          operation: "rename",
          title_content: {
            type: "markdown",
            markdown: canvasTitleMarkdown(target.title),
          },
        },
      },
    };
  const present = new Set(metadata?.blocks.map((block) => block.id) ?? []);
  for (const step of confirmedSteps) {
    const intent = step.logicalIntent;
    if (
      !isJsonObject(intent) ||
      intent.action !== "replace_run" ||
      typeof intent.anchorBlockId !== "string" ||
      !Array.isArray(intent.blockIds)
    )
      continue;
    const tailId = intent.blockIds
      .slice(1)
      .find((id): id is string => typeof id === "string" && present.has(id));
    if (tailId === undefined) continue;
    const tailIntent: JsonValue = {
      action: "delete",
      anchorBlockId: tailId,
      blockIds: [tailId],
      replacedAnchorBlockId: intent.anchorBlockId,
    };
    return {
      kind: "body",
      id: bodyRegionId(tailId, tailIntent),
      target: tailId,
      intent: tailIntent,
      payload: deletePayload(tailId),
    };
  }
  if (sameBody(latest.body, target.body)) return null;
  const current = addressableBlocks(metadata);
  if (current.length === 0) return rebuildOperation(metadata, target.body);
  const edits = planBlockEdits(current, target.body);
  const [first] = edits;
  if (first === undefined) return rebuildOperation(metadata, target.body);
  const touched = new Set(
    edits.flatMap((edit) =>
      edit.kind === "replace_run" ? edit.targetIds : edit.kind === "delete" ? edit.ids : [],
    ),
  );
  const everyBlockChanges = current.every((block) => touched.has(block.id));
  const unaddressable =
    [...touched].some((id) => id === "") ||
    edits.some((edit) => edit.kind === "insert" && edit.afterId === "");
  if (everyBlockChanges || unaddressable) return rebuildOperation(metadata, target.body);
  return operationForEdit(first);
}

function documentPayload(document: CanvasDocument): JsonValue {
  return { title: document.title, body: document.body };
}

const DOCUMENT_MUTATION_REQUEST_HASH_KEY = "uncDocumentMutationRequestHash";

function receiptPreparedPayload(
  document: CanvasDocument,
  documentMutationRequestHash: string | undefined,
): JsonValue {
  return {
    title: document.title,
    body: document.body,
    ...(documentMutationRequestHash === undefined
      ? {}
      : { [DOCUMENT_MUTATION_REQUEST_HASH_KEY]: documentMutationRequestHash }),
  };
}

function receiptDocumentMutationRequestHash(value: JsonValue | null): string | null {
  if (!isJsonObject(value)) return null;
  const hash = value[DOCUMENT_MUTATION_REQUEST_HASH_KEY];
  return typeof hash === "string" ? hash : null;
}

function canvasDocument(value: JsonValue | null): CanvasDocument | null {
  if (!isJsonObject(value) || typeof value.title !== "string" || typeof value.body !== "string")
    return null;
  return { title: value.title, body: value.body };
}

async function receiptFor(
  db: AppDb,
  row: NonNullable<Loaded>,
  input: {
    commandId: string;
    baseRevisionId: string;
    baseObservationId: string;
    actor: CanvasMutationActor;
    proposed: CanvasDocument;
    mergePlan: CanvasDocument;
    documentMutationRequestHash?: string;
  },
) {
  const hash = await canonicalSha256(documentPayload(input.proposed));
  const actor = input.actor;
  await db
    .insert(integrationActionReceipts)
    .values({
      id: `integration_action_receipt_${ulid()}`,
      accountId: row.integration.accountId,
      projectId: row.document.projectId,
      accountIntegrationId: row.integration.id,
      projectIntegrationId: row.projectBinding.id,
      idempotencyKey: input.commandId,
      actorKind: actor.kind,
      authorizingUserId: actor.kind === "user" ? actor.userId : null,
      authorizingAgentId: actor.kind === "agent" ? actor.agentId : null,
      actingTaskProjectId:
        actor.kind === "agent" ? (actor.taskProjectId ?? row.document.projectId) : null,
      taskId: actor.kind === "agent" ? actor.taskId : null,
      taskCycle: actor.kind === "agent" ? actor.taskCycle : null,
      agentExecutionGeneration: actor.kind === "agent" ? actor.executionGeneration : null,
      providerOperation: "document_write",
      providerScopeId: row.entity.providerScopeId,
      target: row.entity.externalId,
      targetKind: "external",
      integrationEntityId: row.entity.id,
      documentBindingId: row.binding.id,
      lifecycleRevision: row.integration.lifecycleRevision,
      accessRevision: row.integration.accessRevision,
      bindingRevision: row.projectBinding.bindingRevision,
      projectBindingRevision: row.projectBinding.bindingRevision,
      documentBindingRevision: row.binding.documentBindingRevision,
      baseDocumentRevisionId: input.baseRevisionId,
      baseObservationId: input.baseObservationId,
      mergePlanHash: await canonicalSha256(documentPayload(input.mergePlan)),
      mergePlan: documentPayload(input.mergePlan),
      preparedPayload: receiptPreparedPayload(input.proposed, input.documentMutationRequestHash),
      preparedPayloadHash: hash,
      state: "ambiguous",
    })
    .onConflictDoNothing({
      target: [
        integrationActionReceipts.projectIntegrationId,
        integrationActionReceipts.idempotencyKey,
      ],
    });
  const [receipt] = await db
    .select()
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectIntegrationId, row.projectBinding.id),
        eq(integrationActionReceipts.idempotencyKey, input.commandId),
      ),
    )
    .limit(1);
  if (
    !receipt ||
    receipt.preparedPayloadHash !== hash ||
    receipt.baseDocumentRevisionId !== input.baseRevisionId ||
    receipt.baseObservationId !== input.baseObservationId ||
    receipt.actorKind !== actor.kind ||
    receipt.accountId !== row.integration.accountId ||
    receipt.projectId !== row.document.projectId ||
    receipt.accountIntegrationId !== row.integration.id ||
    receipt.projectIntegrationId !== row.projectBinding.id ||
    receipt.integrationEntityId !== row.entity.id ||
    receipt.documentBindingId !== row.binding.id ||
    receipt.lifecycleRevision !== row.integration.lifecycleRevision ||
    receipt.accessRevision !== row.integration.accessRevision ||
    receipt.bindingRevision !== row.projectBinding.bindingRevision ||
    receipt.projectBindingRevision !== row.projectBinding.bindingRevision ||
    receipt.documentBindingRevision === null ||
    receipt.providerScopeId !== row.entity.providerScopeId ||
    receipt.targetKind !== "external" ||
    receipt.target !== row.entity.externalId ||
    receiptDocumentMutationRequestHash(receipt.preparedPayload) !==
      (input.documentMutationRequestHash ?? null) ||
    (actor.kind === "user"
      ? receipt.authorizingUserId !== actor.userId ||
        receipt.authorizingAgentId !== null ||
        receipt.taskId !== null ||
        receipt.taskCycle !== null ||
        receipt.agentExecutionGeneration !== null
      : receipt.authorizingUserId !== null ||
        receipt.authorizingAgentId !== actor.agentId ||
        receipt.actingTaskProjectId !== (actor.taskProjectId ?? row.document.projectId) ||
        receipt.taskId !== actor.taskId ||
        receipt.taskCycle !== actor.taskCycle ||
        receipt.agentExecutionGeneration !== actor.executionGeneration)
  )
    throw new Error("provider_receipt_conflict");
  const storedProposal = canvasDocument(receipt.preparedPayload);
  const storedPlan = canvasDocument(receipt.mergePlan);
  if (
    !storedProposal ||
    !storedPlan ||
    (await canonicalSha256(documentPayload(storedProposal))) !== hash ||
    receipt.mergePlanHash !== (await canonicalSha256(documentPayload(storedPlan)))
  )
    throw new Error("provider_receipt_conflict");
  return receipt;
}
function conflict(
  kind: "conflict" | "ambiguous_conflict",
  base: CanvasDocument,
  latest: CanvasDocument,
  proposed: CanvasDocument,
  conflicts: readonly CanvasMergeConflict[],
  row: NonNullable<Loaded>,
  appliedSteps: number,
): CanvasMutationOutcome {
  return {
    kind,
    base,
    slackLatest: latest,
    proposed,
    conflicts,
    latestRevisionId: row.document.currentRevisionId,
    latestObservationId: row.observation.id,
    appliedSteps,
  };
}

/** The whole body as one conflict hunk: a rebuild the read-back cannot vouch for. */
function wholeBodyConflict(base: CanvasDocument, latest: CanvasDocument, proposed: CanvasDocument) {
  return conflictHunk(base.body, latest.body, proposed.body);
}

function conflictHunk(base: string, latest: string, proposal: string): CanvasMergeConflict {
  return {
    kind: "body",
    baseStart: 0,
    baseEnd: base === "" ? 0 : base.split("\n").length,
    latest,
    proposal,
  };
}

async function requiredPull(
  db: AppDb,
  input: Readonly<{ projectId: string; documentId: string }>,
  actor: CanvasMutationActor,
  readDocument?: (
    input: Readonly<{
      scope: ProviderBindingIdentity;
      entity: ProviderEntityIdentity;
    }>,
    attempt?: ProviderAttemptOptions,
  ) => Promise<ProviderDocumentResult>,
  rationale?: string,
  providerActionStepClaim?: Readonly<{
    receiptId: string;
    stepId: string;
    dispatchToken: string;
  }>,
  excludedResultAttemptId?: string,
): Promise<Extract<CanvasPullOutcome, { documentRevisionId: string }>> {
  const pulled = await pullEditableSlackCanvasOutlastingLease(
    db,
    {
      ...input,
      actor,
      forWrite: true,
      ...(rationale ? { rationale } : {}),
      ...(providerActionStepClaim
        ? {
            providerActionStepClaim: { projectId: input.projectId, ...providerActionStepClaim },
          }
        : {}),
      ...(excludedResultAttemptId === undefined ? {} : { excludedResultAttemptId }),
    },
    readDocument ? { readDocument } : {},
  );
  if (pulled.kind === "busy") throw new CanvasPullBusyError();
  if (pulled.kind === "not_provider_backed") throw new Error("provider_document_unavailable");
  return pulled;
}

/**
 * Whether `observationId` is an observation of the binding's document whose
 * revision is `base`, or a revision with the same title and body. Promotion
 * copies a revision exactly without reading the provider, so the observation
 * can name the copied revision while a proposal is based on the copy.
 */
export async function observationMatchesBaseRevision(
  db: SyncDb,
  args: {
    observationId: string;
    bindingId: string;
    documentId: string;
    base: { id: string; title: string; canonicalMarkdown: string };
  },
): Promise<boolean> {
  const [observed] = await db
    .select({
      revisionId: documentRevisions.id,
      title: documentRevisions.title,
      body: documentRevisions.canonicalMarkdown,
    })
    .from(documentObservations)
    .innerJoin(documentRevisions, eq(documentRevisions.id, documentObservations.documentRevisionId))
    .where(
      and(
        eq(documentObservations.id, args.observationId),
        eq(documentObservations.bindingId, args.bindingId),
        eq(documentObservations.documentId, args.documentId),
        eq(documentRevisions.documentId, args.documentId),
      ),
    )
    .limit(1);
  if (!observed) return false;
  return (
    observed.revisionId === args.base.id ||
    (canvasTitleText(observed.title) === canvasTitleText(args.base.title) &&
      normalizeCanvasBody(observed.body) === normalizeCanvasBody(args.base.canonicalMarkdown))
  );
}

async function documentAtObservation(
  db: AppDb,
  projectId: string,
  observationId: string,
): Promise<CanvasDocument | null> {
  const [revision] = await db
    .select({ revision: documentRevisions })
    .from(documentObservations)
    .innerJoin(documentRevisions, eq(documentRevisions.id, documentObservations.documentRevisionId))
    .where(
      and(
        eq(documentObservations.projectId, projectId),
        eq(documentObservations.id, observationId),
      ),
    )
    .limit(1);
  return revision ? documentFromRevision(revision.revision) : null;
}

type ReceiptStep = typeof integrationActionReceiptSteps.$inferSelect;
type ObservationBlock = CanvasObservationMetadata["blocks"][number];

/**
 * The blocks and title a step leaves when it lands on `blocks` exactly as
 * planned, or null when the step's intent or anchor does not fit them.
 */
function applyStepToBlocks(
  blocks: readonly ObservationBlock[],
  step: ReceiptStep,
): { blocks: ObservationBlock[]; title: string | null } | null {
  const intent = step.logicalIntent;
  if (!isJsonObject(intent) || typeof intent.action !== "string") return null;
  if (intent.action === "rename") {
    return typeof intent.title === "string" ? { blocks: [...blocks], title: intent.title } : null;
  }
  const anchorAt =
    typeof intent.anchorBlockId === "string"
      ? blocks.findIndex((block) => block.id === intent.anchorBlockId)
      : -1;
  if (intent.action === "delete") {
    return anchorAt < 0 ? null : { blocks: blocks.filter((_, at) => at !== anchorAt), title: null };
  }
  const markdown = payloadMarkdown(step.providerPayload);
  if (markdown === null) return null;
  const written: ObservationBlock = { id: "", tag: "p", markdown };
  if (intent.action === "rebuild") return { blocks: [written], title: null };
  if (intent.action === "replace_run") {
    if (anchorAt < 0) return null;
    const next = [...blocks];
    next.splice(anchorAt, 1, { ...written, id: intent.anchorBlockId as string });
    return { blocks: next, title: null };
  }
  if (intent.action !== "insert") return null;
  const at =
    intent.placement === "insert_at_start"
      ? 0
      : intent.placement === "insert_at_end"
        ? blocks.length
        : intent.placement === "insert_after" && anchorAt >= 0
          ? anchorAt + 1
          : -1;
  if (at < 0) return null;
  const next = [...blocks];
  next.splice(at, 0, written);
  return { blocks: next, title: null };
}

/**
 * The merge base after a confirmed step: the observation the step was planned
 * and dispatched against, with only that step's change applied, read the way a
 * read-back reads. A Slack edit that lands between dispatch and read-back is in
 * the read-back and not in this document, so the next merge keeps it instead
 * of planning a step that writes over it. A step with no planned observation,
 * or whose anchor that observation lacks, falls back to its read-back.
 */
async function expectedAfterStep(
  db: AppDb,
  row: NonNullable<Loaded>,
  step: ReceiptStep,
): Promise<CanvasDocument | null> {
  const readBack = step.readBackObservationId
    ? await documentAtObservation(db, row.document.projectId, step.readBackObservationId)
    : null;
  if (step.plannedObservationId === null) return readBack;
  const [planned] = await db
    .select({ metadata: documentObservations.providerMetadata, title: documentRevisions.title })
    .from(documentObservations)
    .innerJoin(documentRevisions, eq(documentRevisions.id, documentObservations.documentRevisionId))
    .where(
      and(
        eq(documentObservations.projectId, row.document.projectId),
        eq(documentObservations.id, step.plannedObservationId),
      ),
    )
    .limit(1);
  if (!planned?.metadata) return readBack;
  const applied = applyStepToBlocks(planned.metadata.blocks, step);
  if (!applied) return readBack;
  return {
    title: applied.title ?? planned.title,
    body: canvasBodyMarkdown(applied.blocks),
  };
}

function sameRun(blocks: readonly AddressedBlock[], markdown: string): boolean {
  return (
    canonicalizeCanvasMarkdown(blocks.map((block) => block.markdown).join("\n\n")).trim() ===
    canonicalizeCanvasMarkdown(markdown).trim()
  );
}

/**
 * Whether `markdown` reads back as a run of blocks starting at `index`.
 *
 * Slack may split what was sent into more blocks than the splitter predicts,
 * or fewer, so every run length up to a bound is tried and the joined
 * read-back is compared canonically.
 */
function runStartsAt(blocks: readonly AddressedBlock[], index: number, markdown: string): boolean {
  if (index < 0 || index >= blocks.length) return false;
  const bound = Math.min(blocks.length - index, splitMarkdownBlocks(markdown).length * 2 + 4);
  for (let length = 1; length <= bound; length += 1) {
    if (sameRun(blocks.slice(index, index + length), markdown)) return true;
  }
  return false;
}

function runEndsAt(blocks: readonly AddressedBlock[], markdown: string): boolean {
  const bound = Math.min(blocks.length, splitMarkdownBlocks(markdown).length * 2 + 4);
  for (let length = 1; length <= bound; length += 1) {
    if (sameRun(blocks.slice(blocks.length - length), markdown)) return true;
  }
  return false;
}

function payloadMarkdown(payload: JsonValue | null): string | null {
  if (!isJsonObject(payload)) return null;
  const change = payload.change;
  if (change === undefined || !isJsonObject(change)) return null;
  const content = change.document_content;
  if (content === undefined || !isJsonObject(content)) return null;
  return typeof content.markdown === "string" ? content.markdown : null;
}

/**
 * Whether a step in `dispatch_unknown` landed, judged from the read-back
 * alone: the ids come from the latest observation, the expected content from
 * the step's own dispatched payload.
 */
function stepSatisfied(
  step: typeof integrationActionReceiptSteps.$inferSelect,
  row: NonNullable<Loaded>,
  latest: CanvasDocument,
  target: CanvasDocument,
): boolean {
  const intent = step.logicalIntent;
  if (!isJsonObject(intent) || typeof intent.action !== "string") return false;
  if (intent.action === "rename") return latest.title === target.title;
  if (intent.action === "rebuild") return sameBody(latest.body, target.body);
  const metadata = row.observation.providerMetadata;
  const blocks = addressableBlocks(metadata);
  if (intent.action === "delete") {
    const blockId = intent.anchorBlockId;
    if (typeof blockId !== "string") return false;
    return !metadata?.blocks.some((block) => block.id === blockId);
  }
  const markdown = payloadMarkdown(step.providerPayload);
  if (markdown === null) return false;
  if (intent.action === "replace_run") {
    if (typeof intent.anchorBlockId !== "string") return false;
    const remaining = new Set(
      Array.isArray(intent.blockIds)
        ? intent.blockIds.slice(1).flatMap((id) => (typeof id === "string" ? [id] : []))
        : [],
    );
    // The tails of the replaced run are deleted by later steps; until then they
    // sit after the rewritten anchor and must not count against it.
    const withoutTails = blocks.filter((block) => !remaining.has(block.id));
    const at = withoutTails.findIndex((block) => block.id === intent.anchorBlockId);
    return runStartsAt(withoutTails, at, markdown);
  }
  if (intent.action !== "insert") return false;
  if (intent.placement === "insert_at_start") return runStartsAt(blocks, 0, markdown);
  if (intent.placement === "insert_at_end") return runEndsAt(blocks, markdown);
  if (intent.placement !== "insert_after" || typeof intent.anchorBlockId !== "string") return false;
  const anchor = blocks.findIndex((block) => block.id === intent.anchorBlockId);
  return anchor >= 0 && runStartsAt(blocks, anchor + 1, markdown);
}

async function dispatchWithMutationFence(
  db: AppDb,
  row: NonNullable<Loaded>,
  actor: CanvasMutationActor,
  input: Readonly<{
    receiptId: string;
    stepId: string;
    providerTargetId: string | null;
    providerPayload: JsonValue;
    dispatchToken: string;
  }>,
) {
  const authorityFences: RoutingAuthorityFence[] = [
    slackCanvasInstallationFence({
      accountId: row.integration.accountId,
      projectId: row.document.projectId,
      accountIntegrationId: row.integration.id,
      projectIntegrationId: row.projectBinding.id,
      externalWorkspaceId: row.integration.externalWorkspaceId,
      lifecycleRevision: row.integration.lifecycleRevision,
      accessRevision: row.integration.accessRevision,
      bindingRevision: row.projectBinding.bindingRevision,
    }),
  ];
  if (actor.kind === "agent")
    authorityFences.push({
      identity: {
        authorityKind: SLACK_AUTHORITY,
        lockOwner: "~canvas_actor_project",
        projectId: actor.taskProjectId ?? row.document.projectId,
      },
      async acquire(tx) {
        const project = await lockProjectRow(
          tx,
          actor.taskProjectId ?? row.document.projectId,
          "share",
        );
        if (project?.accountId !== row.integration.accountId)
          throw new Error("provider_mutation_authority_stale");
      },
    });
  const acceptingUserId =
    actor.kind === "user" ? actor.userId : actor.resultDocumentEffect?.acceptingUserId;
  if (acceptingUserId)
    authorityFences.push({
      identity: {
        authorityKind: "~slack_canvas_mutation_member",
        lockOwner: acceptingUserId,
        projectId: row.document.projectId,
      },
      async acquire(tx) {
        const [member] = await tx
          .select({ userId: members.userId })
          .from(members)
          .where(
            and(
              eq(members.organizationId, row.integration.accountId),
              eq(members.userId, acceptingUserId),
            ),
          )
          .for("share");
        if (!member) throw new Error("provider_mutation_authority_stale");
      },
    });
  return withCanvasContentDispatch(
    db,
    row.binding,
    row.entity.externalId,
    async (tx, state) => {
      const ownerTaskId = state.entitlements.documentOwnerTaskId;
      await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(
          and(
            eq(documentBindings.id, row.binding.id),
            eq(documentBindings.projectId, row.document.projectId),
          ),
        )
        .limit(1)
        .for("update");
      const [current] = await tx
        .select({
          taskId: documents.taskId,
          version: documents.version,
          revisionId: documents.currentRevisionId,
          observationId: documentBindings.currentObservationId,
          documentBindingRevision: documentBindings.documentBindingRevision,
          lifecycleRevision: documentBindings.lifecycleRevision,
          projectBindingRevision: documentBindings.projectBindingRevision,
          integrationEntityId: documentBindings.integrationEntityId,
          externalId: integrationEntities.externalId,
          availability: integrationEntities.availability,
        })
        .from(documents)
        .innerJoin(documentBindings, eq(documentBindings.id, row.binding.id))
        .innerJoin(
          integrationEntities,
          and(
            eq(integrationEntities.id, documentBindings.integrationEntityId),
            eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
          ),
        )
        .where(
          and(
            eq(documents.id, row.document.id),
            eq(documents.projectId, row.document.projectId),
            eq(documents.state, "live"),
            eq(documentBindings.state, "live"),
          ),
        )
        .limit(1)
        .for("update", {
          of: [documents, documentBindings, integrationEntities],
        });
      if (current && current.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
      if (
        !current ||
        current.version !== row.document.version ||
        current.revisionId !== row.document.currentRevisionId ||
        current.observationId !== row.observation.id ||
        current.documentBindingRevision !== row.binding.documentBindingRevision ||
        current.lifecycleRevision !== row.integration.lifecycleRevision ||
        current.projectBindingRevision !== row.projectBinding.bindingRevision ||
        current.integrationEntityId !== row.entity.id ||
        current.externalId !== row.entity.externalId ||
        current.availability !== "available"
      ) {
        throw new Error("provider_mutation_fence_stale");
      }
      // Slack applies edits last-write-wins. Another receipt's step between its
      // dispatch and its confirmation may still land on the Canvas and erase this
      // write, so this write is refused with a conflict; the caller reads the
      // document again and re-applies its edit. The binding lock above
      // serializes this check with that receipt's dispatch.
      const inFlight = await canvasWriteInFlight(tx, {
        projectId: row.document.projectId,
        bindingId: row.binding.id,
        exceptReceiptId: input.receiptId,
      });
      if (inFlight) {
        throw new McpToolError(
          "conflict: another write to this Slack canvas is still in flight. Read the document again, then re-apply your edit.",
        );
      }
      return dispatchProviderActionStep(tx, {
        projectId: row.document.projectId,
        receiptId: input.receiptId,
        stepId: input.stepId,
        providerTargetId: input.providerTargetId,
        providerPayload: input.providerPayload,
        dispatchToken: input.dispatchToken,
        plannedObservationId: row.observation.id,
        maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
      });
    },
    {
      additionalTaskIds: actor.kind === "agent" ? [actor.taskId] : [],
      additionalAuthorityFences: authorityFences,
      documentLockMode: "update",
      async beforeChannelLocks(tx) {
        if (!(await lockMutationAuthority(tx, row, actor)))
          throw new Error("provider_mutation_authority_stale");
      },
    },
  );
}

async function confirmedOutcome(
  db: AppDb,
  receipt: typeof integrationActionReceipts.$inferSelect,
  documentId: string,
  _appliedSteps: number,
): Promise<CanvasMutationOutcome> {
  if (!receipt.resultingObservationId) throw new Error("provider_receipt_conflict");
  const [result] = await db
    .select({
      observationId: documentObservations.id,
      revisionId: documentRevisions.id,
      version: documentRevisions.version,
    })
    .from(documentObservations)
    .innerJoin(documentRevisions, eq(documentRevisions.id, documentObservations.documentRevisionId))
    .where(
      and(
        eq(documentObservations.id, receipt.resultingObservationId),
        eq(documentObservations.projectId, receipt.projectId),
        eq(documentObservations.bindingId, receipt.documentBindingId ?? ""),
        eq(documentRevisions.documentId, documentId),
      ),
    )
    .limit(1);
  if (!result) throw new Error("provider_receipt_conflict");
  const confirmedSteps = await db
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .where(
      and(
        eq(integrationActionReceiptSteps.receiptId, receipt.id),
        eq(integrationActionReceiptSteps.state, "confirmed"),
      ),
    );
  return {
    kind: "saved",
    documentId,
    version: result.version,
    revisionId: result.revisionId,
    observationId: result.observationId,
    appliedSteps: confirmedSteps.length,
  };
}

async function loadReceiptExecution(
  db: AppDb,
  receiptId: string,
): Promise<{
  receipt: typeof integrationActionReceipts.$inferSelect;
  steps: (typeof integrationActionReceiptSteps.$inferSelect)[];
}> {
  const [receipt] = await db
    .select()
    .from(integrationActionReceipts)
    .where(eq(integrationActionReceipts.id, receiptId))
    .limit(1);
  if (!receipt) throw new Error("provider_receipt_conflict");
  const steps = await db
    .select()
    .from(integrationActionReceiptSteps)
    .where(eq(integrationActionReceiptSteps.receiptId, receiptId))
    .orderBy(integrationActionReceiptSteps.sequence);
  return { receipt, steps };
}

async function storeReceiptMergePlan(
  db: AppDb,
  receipt: typeof integrationActionReceipts.$inferSelect,
  target: CanvasDocument,
): Promise<typeof integrationActionReceipts.$inferSelect> {
  if (receipt.mergePlanHash === null) throw new Error("provider_receipt_conflict");
  const previousMergePlanHash = receipt.mergePlanHash;
  const mergePlan = documentPayload(target);
  const mergePlanHash = await canonicalSha256(mergePlan);
  const [updated] = await db
    .update(integrationActionReceipts)
    .set({ mergePlan, mergePlanHash })
    .where(
      and(
        eq(integrationActionReceipts.id, receipt.id),
        eq(integrationActionReceipts.state, "ambiguous"),
        eq(integrationActionReceipts.mergePlanHash, previousMergePlanHash),
      ),
    )
    .returning();
  if (updated) return updated;
  const [current] = await db
    .select()
    .from(integrationActionReceipts)
    .where(eq(integrationActionReceipts.id, receipt.id))
    .limit(1);
  if (!current) throw new Error("provider_receipt_conflict");
  if (current.state === "confirmed") return current;
  if (current.mergePlanHash !== mergePlanHash) {
    throw new Error("provider_receipt_conflict");
  }
  return current;
}

class ReceiptConfirmRacedError extends Error {
  constructor() {
    super("provider_receipt_confirm_raced");
  }
}

interface WriterAttachmentAdvance {
  taskId: string;
}

/**
 * Whether a receipt's write is the acting task's own unmerged write: the
 * stored merge plan still reads as the proposal, and every revision after the
 * base, up to the result, is the read-back of one of this receipt's confirmed
 * steps. A Slack edit merged before dispatch or inside a read-back changes the
 * plan; a revision from any other pull is not a step read-back.
 */
async function isOwnUnmergedWrite(
  tx: IntegrationTx,
  input: {
    receipt: typeof integrationActionReceipts.$inferSelect;
    documentId: string;
    base: typeof documentRevisions.$inferSelect;
    result: { id: string; version: number };
  },
): Promise<boolean> {
  const { receipt, base, result } = input;
  const plan = canvasDocument(receipt.mergePlan);
  const proposal = canvasDocument(receipt.preparedPayload);
  if (
    !plan ||
    !proposal ||
    plan.title !== proposal.title ||
    canvasSemanticHash(plan.body) !== canvasSemanticHash(proposal.body)
  )
    return false;
  if (result.version <= base.version) return false;
  const between = await tx
    .select({ id: documentRevisions.id })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.documentId, input.documentId),
        gt(documentRevisions.version, base.version),
        lte(documentRevisions.version, result.version),
      ),
    );
  const readBacks = await tx
    .select({ revisionId: documentObservations.documentRevisionId })
    .from(integrationActionReceiptSteps)
    .innerJoin(
      documentObservations,
      and(
        eq(documentObservations.projectId, integrationActionReceiptSteps.projectId),
        eq(documentObservations.id, integrationActionReceiptSteps.readBackObservationId),
      ),
    )
    .where(
      and(
        eq(integrationActionReceiptSteps.receiptId, receipt.id),
        eq(integrationActionReceiptSteps.state, "confirmed"),
      ),
    );
  const own = new Set(readBacks.map((step) => step.revisionId));
  return between.length > 0 && between.every((revision) => own.has(revision.id));
}

/**
 * Advance the acting task's attachment for its own direct Canvas write, in the
 * receipt confirm transaction and before the receipt row. The task row takes
 * TASK_ROW_LOCK, then the agent takes KEY SHARE before the attachment. The
 * task owner lock must survive concurrent non-key updates. A submission with
 * atomic auto-accept holds the task FOR NO KEY UPDATE and locks its ambiguous
 * receipts last, so taking them after the receipt would close a cycle. No
 * Canvas, entity, binding or document lock is taken here. Human writers and
 * Result proposal application leave consumption alone.
 */
async function advanceWriterAttachmentInTransaction(
  tx: IntegrationTx,
  input: {
    receipt: typeof integrationActionReceipts.$inferSelect;
    row: NonNullable<Loaded>;
    actor: CanvasMutationActor;
    base: typeof documentRevisions.$inferSelect;
  },
): Promise<WriterAttachmentAdvance | null> {
  const { receipt, row, actor } = input;
  if (actor.kind !== "agent" || actor.resultDocumentEffect !== undefined) return null;
  const taskId = receipt.taskId;
  const agentId = receipt.authorizingAgentId;
  const taskProjectId = receipt.actingTaskProjectId;
  if (taskId === null || agentId === null || taskProjectId === null) return null;
  if (receipt.baseDocumentRevisionId !== input.base.id) return null;
  const [result] = await tx
    .select({ id: documentRevisions.id, version: documentRevisions.version })
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.id, row.observation.documentRevisionId),
        eq(documentRevisions.documentId, row.document.id),
      ),
    )
    .limit(1);
  if (
    !result ||
    !(await isOwnUnmergedWrite(tx, {
      receipt,
      documentId: row.document.id,
      base: input.base,
      result,
    }))
  )
    return null;
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, taskProjectId)))
    .limit(1)
    .for(TASK_ROW_LOCK);
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(eq(agents.id, agentId))
    .limit(1)
    .for("key share");
  const [documentProject] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, row.document.projectId))
    .limit(1);
  if (!task || !agent || !documentProject) return null;
  const advanced = await advanceAttachmentForDirectWriteInTransaction(tx, {
    accountId: row.integration.accountId,
    taskProjectId,
    taskId,
    documentProjectId: row.document.projectId,
    documentId: row.document.id,
    documentProjectSlug: documentProject.slug,
    documentSequence: row.document.seq,
    base: { id: input.base.id, version: input.base.version },
    written: result,
    actor: { kind: "agent", id: agentId },
  });
  return advanced ? { taskId } : null;
}

async function executeEditableSlackCanvasMutation(
  db: AppDb,
  input: {
    projectId: string;
    documentId: string;
    baseRevisionId: string;
    baseObservationId: string;
    commandId: string;
    expectedDocumentVersion?: number;
    /**
     * Result document application merges from the proposal's base, so a Slack
     * edit its own first pull imports moves `expectedDocumentVersion` with it.
     * Direct writes leave this unset and stay stale on any advance.
     */
    mergeOwnPullImport?: boolean;
    rationale?: string;
    proposed: { title: string; body: string };
    actor: CanvasMutationActor;
    /** Canonical `/mcp` tool-argument hash for direct document-command recovery. */
    documentMutationRequestHash?: string;
    excludedResultAttemptId?: string;
    reconcileOnly?: boolean;
  },
  deps: Readonly<{
    readDocument?: (
      input: Readonly<{
        scope: ProviderBindingIdentity;
        entity: ProviderEntityIdentity;
      }>,
      attempt?: ProviderAttemptOptions,
    ) => Promise<ProviderDocumentResult>;
    mutateDocument?: (
      input: Readonly<{
        scope: ProviderBindingIdentity;
        entity: ProviderEntityIdentity;
        mutation: JsonValue;
        idempotencyKey: string;
      }>,
      attempt?: ProviderAttemptOptions,
    ) => Promise<ProviderDocumentResult>;
    afterDispatch?: () => Promise<void>;
    afterProviderCall?: () => Promise<void>;
    /** Runs when the write has converged, before the receipt confirm transaction. */
    beforeReceiptConfirm?: () => Promise<void>;
    afterDispatchClaimLost?: (stepId: string) => Promise<void>;
    afterReceiptLoaded?: (receiptId: string) => Promise<void>;
    afterReconciliationClaim?: (stepId: string) => Promise<void>;
    afterUncertainReadBack?: () => Promise<void>;
    beforeDispatch?: () => Promise<void>;
    beforeStepAllocation?: (receiptId: string) => Promise<void>;
    dispatchClaimTtlMs?: number;
  }> = {},
  reconciliationClaims?: Map<string, ProviderActionStepClaim>,
): Promise<CanvasMutationOutcome | { kind: "ready_to_resume" }> {
  if (
    input.actor.kind === "agent" &&
    input.actor.resultDocumentEffect !== undefined &&
    input.actor.resultDocumentEffect.documentId !== input.documentId
  ) {
    throw new Error("provider_mutation_authority_stale");
  }
  assertDocumentBodyHasNoAttachments(input.proposed.body);
  const pullTarget = {
    projectId: input.projectId,
    documentId: input.documentId,
  };
  /**
   * The caller read `expectedDocumentVersion`. With `mergeOwnPullImport`, the
   * first pull runs before the merge plan exists. A Slack edit it imports
   * advances the document by one revision, and the three-way merge from
   * `baseRevisionId` keeps that edit, so the import moves the expected version
   * with it. Any other advance, and any import after the merge plan is stored,
   * is a concurrent change.
   */
  let expectedVersion = input.expectedDocumentVersion;
  const pullCanvas = async (beforeMergePlan: boolean) => {
    const before =
      expectedVersion === undefined || !beforeMergePlan || input.mergeOwnPullImport !== true
        ? undefined
        : await loadCanvas(db, input.projectId, input.documentId);
    const pulled = await requiredPull(
      db,
      pullTarget,
      input.actor,
      deps.readDocument,
      undefined,
      undefined,
      input.excludedResultAttemptId,
    );
    const after = await loadCanvas(db, input.projectId, input.documentId);
    if (!after) throw new Error("provider_document_unavailable");
    if (
      expectedVersion !== undefined &&
      before?.document.version === expectedVersion &&
      pulled.kind !== "unchanged" &&
      after.document.version === expectedVersion + 1 &&
      after.document.currentRevisionId === pulled.documentRevisionId
    ) {
      expectedVersion = after.document.version;
    }
    return after;
  };
  let row = await pullCanvas(true);
  await assertMutationAuthority(db, row, input.actor);
  const [existingReceipt] = await db
    .select({ id: integrationActionReceipts.id })
    .from(integrationActionReceipts)
    .where(
      and(
        eq(integrationActionReceipts.projectIntegrationId, row.projectBinding.id),
        eq(integrationActionReceipts.idempotencyKey, input.commandId),
      ),
    )
    .limit(1);
  if (input.reconcileOnly && !existingReceipt) return { kind: "ready_to_resume" };
  if (
    !existingReceipt &&
    expectedVersion !== undefined &&
    row.document.version !== expectedVersion
  ) {
    return { kind: "stale_version", version: row.document.version };
  }
  const [baseRow] = await db
    .select()
    .from(documentRevisions)
    .where(
      and(
        eq(documentRevisions.projectId, input.projectId),
        eq(documentRevisions.documentId, input.documentId),
        eq(documentRevisions.id, input.baseRevisionId),
      ),
    )
    .limit(1);
  if (!baseRow) throw new Error("provider_base_revision_missing");
  if (
    !(await observationMatchesBaseRevision(db, {
      observationId: input.baseObservationId,
      bindingId: row.binding.id,
      documentId: input.documentId,
      base: baseRow,
    }))
  )
    throw new Error("provider_base_observation_missing");
  const base = documentFromRevision(baseRow);
  const proposed: CanvasDocument = {
    title: canvasTitleText(input.proposed.title),
    body: normalizeCanvasBody(input.proposed.body),
  };
  let receipt = await receiptFor(db, row, {
    ...input,
    proposed,
    mergePlan: proposed,
    documentMutationRequestHash: input.documentMutationRequestHash,
  });
  await deps.afterReceiptLoaded?.(receipt.id);
  let execution = await loadReceiptExecution(db, receipt.id);
  receipt = execution.receipt;
  let steps = execution.steps;
  let appliedSteps = steps.filter((step) => step.state === "confirmed").length;
  if (receipt.state === "confirmed") {
    return confirmedOutcome(db, receipt, row.document.id, appliedSteps);
  }
  if (input.reconcileOnly && !steps.some((step) => step.state === "dispatch_unknown"))
    return { kind: "ready_to_resume" };
  let target: CanvasDocument;
  if (steps.length > 0) {
    const stored = canvasDocument(receipt.mergePlan);
    if (!stored) throw new Error("provider_receipt_conflict");
    assertDocumentBodyHasNoAttachments(stored.body);
    target = stored;
  } else {
    const initialLatest = currentDocument(row);
    const initialMerge = mergeCanvasDocuments(base, initialLatest, proposed);
    if (initialMerge.conflicts.length > 0) {
      return conflict(
        "conflict",
        base,
        initialLatest,
        proposed,
        initialMerge.conflicts,
        row,
        appliedSteps,
      );
    }
    target = { title: initialMerge.title, body: initialMerge.body };
    assertDocumentBodyHasNoAttachments(target.body);
    receipt = await storeReceiptMergePlan(db, receipt, target);
    if (receipt.state === "confirmed") {
      return confirmedOutcome(db, receipt, row.document.id, appliedSteps);
    }
  }

  const ownedDispatchTokens = new Map<string, string>();
  const lostReadyClaims = new Set<string>();
  const joinStartedAt = new Map<string, number>();
  const readyStepJoins = new Map<string, ContentionRetrySchedule>();
  const dispatchClaimTtlMs = deps.dispatchClaimTtlMs ?? DISPATCH_CLAIM_TTL_MS;
  if (dispatchClaimTtlMs < 1 || dispatchClaimTtlMs > DISPATCH_CLAIM_TTL_MS) {
    throw new Error("provider_dispatch_claim_ttl_invalid");
  }
  let mutationGuard = 0;
  while (mutationGuard < 200) {
    execution = await loadReceiptExecution(db, receipt.id);
    receipt = execution.receipt;
    steps = execution.steps;
    appliedSteps = steps.filter((step) => step.state === "confirmed").length;
    if (receipt.state === "confirmed") {
      return confirmedOutcome(db, receipt, row.document.id, appliedSteps);
    }
    const storedTarget = canvasDocument(receipt.mergePlan);
    if (!storedTarget) throw new Error("provider_receipt_conflict");
    target = storedTarget;

    const uncertainStep = steps.find((step) => step.state === "dispatch_unknown");
    if (uncertainStep) {
      let dispatchToken = ownedDispatchTokens.get(uncertainStep.id);
      if (!dispatchToken || dispatchToken !== uncertainStep.dispatchToken) {
        ownedDispatchTokens.delete(uncertainStep.id);
        const candidateToken = ulid();
        const claim = await db.transaction((tx) =>
          claimProviderActionStepReconciliation(tx, {
            projectId: input.projectId,
            receiptId: receipt.id,
            stepId: uncertainStep.id,
            dispatchToken: candidateToken,
            dispatchClaimTtlMs,
          }),
        );
        if (claim.step.state !== "dispatch_unknown") continue;
        if (claim.ownsReconciliation) {
          dispatchToken = candidateToken;
          ownedDispatchTokens.set(uncertainStep.id, candidateToken);
          reconciliationClaims?.set(uncertainStep.id, {
            projectId: input.projectId,
            receiptId: receipt.id,
            stepId: uncertainStep.id,
            dispatchToken: candidateToken,
          });
          joinStartedAt.delete(uncertainStep.id);
          await deps.afterReconciliationClaim?.(uncertainStep.id);
        } else {
          const startedAt = joinStartedAt.get(uncertainStep.id) ?? Date.now();
          joinStartedAt.set(uncertainStep.id, startedAt);
          if (Date.now() - startedAt >= DISPATCH_JOIN_TIMEOUT_MS) {
            throw new Error("provider_mutation_join_timeout");
          }
          await waitFor(DISPATCH_JOIN_POLL_MS);
          continue;
        }
      }
      if (!dispatchToken) throw new Error("provider_receipt_conflict");
      try {
        await requiredPull(
          db,
          pullTarget,
          input.actor,
          deps.readDocument,
          input.rationale,
          {
            receiptId: receipt.id,
            stepId: uncertainStep.id,
            dispatchToken,
          },
          input.excludedResultAttemptId,
        );
      } catch (error) {
        if (error instanceof ProviderEntityError && error.code === "receipt_conflict") {
          ownedDispatchTokens.delete(uncertainStep.id);
          continue;
        }
        throw error;
      }
      const readBack = await loadCanvas(db, input.projectId, input.documentId);
      if (!readBack) throw new Error("provider_document_unavailable");
      row = readBack;
      await assertMutationAuthority(db, row, input.actor);
      const latest = currentDocument(row);
      await deps.afterUncertainReadBack?.();
      if (!stepSatisfied(uncertainStep, row, latest, target)) {
        return conflict("ambiguous_conflict", base, latest, proposed, [], row, appliedSteps);
      }
      try {
        await db.transaction((tx) =>
          confirmProviderActionStep(tx, {
            projectId: input.projectId,
            receiptId: receipt.id,
            stepId: uncertainStep.id,
            observationId: readBack.observation.id,
            dispatchToken,
          }),
        );
      } catch (error) {
        if (error instanceof ProviderEntityError && error.code === "receipt_conflict") {
          ownedDispatchTokens.delete(uncertainStep.id);
          continue;
        }
        throw error;
      }
      joinStartedAt.delete(uncertainStep.id);
      continue;
    }

    if (input.reconcileOnly) return { kind: "ready_to_resume" };

    const readyStep = steps.find((step) => step.state === "ready");
    if (readyStep && lostReadyClaims.has(readyStep.id)) {
      const startedAt = joinStartedAt.get(readyStep.id) ?? Date.now();
      joinStartedAt.set(readyStep.id, startedAt);
      if (Date.now() - startedAt >= DISPATCH_JOIN_TIMEOUT_MS) {
        throw new Error("provider_mutation_join_timeout");
      }
      await waitFor(DISPATCH_JOIN_POLL_MS);
      continue;
    }

    const lastStep = steps.at(-1);
    if (
      lastStep?.state === "confirmed" &&
      ownedDispatchTokens.get(lastStep.id) !== lastStep.dispatchToken
    ) {
      ownedDispatchTokens.delete(lastStep.id);
      const candidateToken = ulid();
      const claim = await db.transaction((tx) =>
        claimProviderActionStepContinuation(tx, {
          projectId: input.projectId,
          receiptId: receipt.id,
          stepId: lastStep.id,
          dispatchToken: candidateToken,
          dispatchClaimTtlMs,
        }),
      );
      if (claim.step.state !== "confirmed") continue;
      if (claim.ownsContinuation) {
        ownedDispatchTokens.set(lastStep.id, candidateToken);
        joinStartedAt.delete(lastStep.id);
      } else {
        const startedAt = joinStartedAt.get(lastStep.id) ?? Date.now();
        joinStartedAt.set(lastStep.id, startedAt);
        if (Date.now() - startedAt >= DISPATCH_JOIN_TIMEOUT_MS) {
          throw new Error("provider_mutation_join_timeout");
        }
        await waitFor(DISPATCH_JOIN_POLL_MS);
        continue;
      }
    }

    row = await pullCanvas(false);
    await assertMutationAuthority(db, row, input.actor);
    execution = await loadReceiptExecution(db, receipt.id);
    receipt = execution.receipt;
    steps = execution.steps;
    appliedSteps = steps.filter((step) => step.state === "confirmed").length;
    if (receipt.state === "confirmed") {
      return confirmedOutcome(db, receipt, row.document.id, appliedSteps);
    }
    if (steps.some((step) => step.state === "dispatch_unknown")) continue;
    if (
      expectedVersion !== undefined &&
      steps.length === 0 &&
      row.document.version !== expectedVersion
    ) {
      return { kind: "stale_version", version: row.document.version };
    }
    const refreshedTarget = canvasDocument(receipt.mergePlan);
    if (!refreshedTarget) throw new Error("provider_receipt_conflict");
    target = refreshedTarget;
    const latest = currentDocument(row);

    const confirmedSteps = steps.filter((step) => step.state === "confirmed");
    const lastConfirmed = confirmedSteps.at(-1);
    const progressBase = lastConfirmed?.readBackObservationId
      ? await expectedAfterStep(db, row, lastConfirmed)
      : base;
    if (!progressBase) throw new Error("provider_receipt_conflict");
    const desired = lastConfirmed ? target : proposed;
    const merged = mergeCanvasDocuments(progressBase, latest, desired);
    if (merged.conflicts.length > 0) {
      return conflict(
        "conflict",
        progressBase,
        latest,
        desired,
        merged.conflicts,
        row,
        appliedSteps,
      );
    }
    target = { title: merged.title, body: merged.body };
    assertDocumentBodyHasNoAttachments(target.body);
    receipt = await storeReceiptMergePlan(db, receipt, target);
    if (receipt.state === "confirmed") {
      return confirmedOutcome(db, receipt, row.document.id, appliedSteps);
    }

    let operation: CanvasOperation | null;
    try {
      operation = planCanvasOperation({
        metadata: row.observation.providerMetadata,
        latest,
        target,
        confirmedSteps,
      });
    } catch (error) {
      if (!(error instanceof UnsafeCanvasRebuildError)) throw error;
      return conflict(
        "conflict",
        progressBase,
        latest,
        desired,
        [wholeBodyConflict(progressBase, latest, desired)],
        row,
        appliedSteps,
      );
    }
    if (!operation) {
      if (latest.title !== target.title || !sameBody(latest.body, target.body)) {
        throw new Error("provider_mutation_plan_unavailable");
      }
      await deps.beforeReceiptConfirm?.();
      const providerIdentity = row.entity.externalId;
      const observationId = row.observation.id;
      const confirmedRow = row;
      const attachmentAdvance: { value: WriterAttachmentAdvance | null } = { value: null };
      let confirmed: typeof integrationActionReceipts.$inferSelect | undefined;
      try {
        confirmed = await withResultInputInvalidationDrain(db, () =>
          db.transaction(async (tx) => {
            // Task-side rows before the receipt: the Result gates hold the task
            // and lock the task's ambiguous receipts last.
            attachmentAdvance.value = await advanceWriterAttachmentInTransaction(tx, {
              receipt,
              row: confirmedRow,
              actor: input.actor,
              base: baseRow,
            });
            const [receiptRow] = await tx
              .update(integrationActionReceipts)
              .set({
                state: "confirmed",
                confirmedProviderIdentity: providerIdentity,
                resultingObservationId: observationId,
                confirmedAt: new Date(),
              })
              .where(
                and(
                  eq(integrationActionReceipts.id, receipt.id),
                  eq(integrationActionReceipts.state, "ambiguous"),
                ),
              )
              .returning();
            if (!receiptRow && attachmentAdvance.value) throw new ReceiptConfirmRacedError();
            // The invalidation intent takes no task lock; the drain invalidates the acting task after commit.
            if (receiptRow?.taskId) {
              await armResultInputInvalidationIntent(tx, {
                source: "action_receipt",
                projectId: receiptRow.actingTaskProjectId ?? receiptRow.projectId,
                taskId: receiptRow.taskId,
                receiptId: receiptRow.id,
                ...(input.excludedResultAttemptId === undefined
                  ? {}
                  : { excludedAttemptId: input.excludedResultAttemptId }),
              });
            }
            return receiptRow;
          }),
        );
      } catch (error) {
        // The receipt was confirmed elsewhere; the advance rolled back with it.
        if (!(error instanceof ReceiptConfirmRacedError)) throw error;
      }
      if (confirmed) {
        const advanced = attachmentAdvance.value;
        if (advanced) {
          await publishDocumentTaskChanges(db, {
            taskIds: [advanced.taskId],
            sources: ["task_document_attachments"],
          });
        }
        return confirmedOutcome(db, confirmed, row.document.id, appliedSteps);
      }
      execution = await loadReceiptExecution(db, receipt.id);
      if (execution.receipt.state === "confirmed") {
        return confirmedOutcome(
          db,
          execution.receipt,
          row.document.id,
          execution.steps.filter((step) => step.state === "confirmed").length,
        );
      }
      throw new Error("provider_receipt_conflict");
    }

    mutationGuard += 1;
    const sequence = (lastConfirmed?.sequence ?? 0) + 1;
    await deps.beforeStepAllocation?.(receipt.id);
    const dispatchToken = ulid();
    const stepClaim = await db.transaction((tx) =>
      createProviderActionStep(tx, {
        projectId: input.projectId,
        receiptId: receipt.id,
        sequence,
        logicalRegionKind: operation.kind,
        logicalRegionId: operation.id,
        logicalIntent: operation.intent,
        dispatchToken,
        dispatchClaimTtlMs,
      }),
    );
    const step = stepClaim.step;
    if (step.state === "confirmed" || step.state === "dispatch_unknown") continue;
    if (step.state === "superseded") throw new Error("provider_mutation_step_terminal");
    if (!stepClaim.ownsReady) {
      let join = readyStepJoins.get(step.id);
      if (!join) {
        join = startContentionRetry(READY_STEP_JOIN_RETRY);
        readyStepJoins.set(step.id, join);
      }
      if (!(await join.next())) throw new LockContentionBusyError();
      continue;
    }
    if (step.dispatchToken !== dispatchToken) throw new Error("provider_receipt_conflict");
    await deps.beforeDispatch?.();
    let dispatchClaim: Awaited<ReturnType<typeof dispatchWithMutationFence>>;
    try {
      dispatchClaim = await dispatchWithMutationFence(db, row, input.actor, {
        receiptId: receipt.id,
        stepId: step.id,
        providerTargetId: operation.target,
        providerPayload: operation.payload,
        dispatchToken,
      });
    } catch (error) {
      if (isCanvasAccessCleanupPending(error)) {
        // Yield only our definitely-unsent claim; preserve the same logical step.
        await db
          .update(integrationActionReceiptSteps)
          .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP` })
          .where(
            and(
              eq(integrationActionReceiptSteps.id, step.id),
              eq(integrationActionReceiptSteps.projectId, input.projectId),
              eq(integrationActionReceiptSteps.receiptId, receipt.id),
              eq(integrationActionReceiptSteps.state, "ready"),
              eq(integrationActionReceiptSteps.dispatchToken, dispatchToken),
            ),
          );
        throw error;
      }
      const superseded = await db.transaction((tx) =>
        supersedeProviderActionStep(tx, {
          projectId: input.projectId,
          receiptId: receipt.id,
          stepId: step.id,
          state: "ready",
          dispatchToken,
        }),
      );
      if (!superseded) continue;
      throw error;
    }
    const dispatched = dispatchClaim.step;
    if (!dispatchClaim.ownsDispatch) {
      lostReadyClaims.add(step.id);
      await deps.afterDispatchClaimLost?.(step.id);
      if (dispatched.state === "superseded") throw new Error("provider_mutation_step_terminal");
      continue;
    }
    if (dispatched.dispatchToken !== dispatchToken) throw new Error("provider_receipt_conflict");
    ownedDispatchTokens.set(dispatched.id, dispatchToken);
    await deps.afterDispatch?.();
    const providerMutation = providerRegistry.require("slack", "document_mutate");
    const mutateDocument =
      deps.mutateDocument ??
      ((
        input: Parameters<NonNullable<typeof providerMutation.mutateDocument>>[0],
        attempt?: ProviderAttemptOptions,
      ) => providerMutation.mutateDocument?.(input, attempt));
    if (!dispatchClaim.dispatchLease) throw new Error("provider_dispatch_lease_missing");
    const physical = { started: false };
    try {
      const attempt = await canvasProviderAttempt(
        db,
        row.binding,
        row.entity.externalId,
        dispatchClaim.dispatchLease,
      );
      const physicalDispatch = attempt.dispatch;
      if (!physicalDispatch) throw new Error("provider_dispatch_boundary_missing");
      const providerAttempt: ProviderAttemptOptions = {
        ...attempt,
        dispatch: (send) =>
          physicalDispatch(() => {
            physical.started = true;
            return send();
          }),
      };
      await mutateDocument(
        {
          scope: providerScope(row),
          entity: providerEntity(row),
          mutation: operation.payload,
          idempotencyKey: `${receipt.id}:${dispatched.logicalStepKey}`,
        },
        providerAttempt,
      );
    } catch (error) {
      if (!physical.started) {
        // Admission is committed, but the final gate proved that no content call started.
        await db.transaction((tx) =>
          restoreUnsentProviderActionStep(tx, {
            stepId: dispatched.id,
            projectId: input.projectId,
            receiptId: receipt.id,
            dispatchToken,
          }),
        );
        ownedDispatchTokens.delete(dispatched.id);
        throw error;
      }
      // A gate or lease can refuse a later retry after an earlier callback began.
      // Only a provider response can prove that a started write was rejected.
      if (!(error instanceof SlackApiError)) throw error;
      const ambiguous =
        error instanceof SlackApiError &&
        (error.code === "timeout" ||
          error.code === "network_error" ||
          error.code === "internal_error" ||
          error.code === "fatal_error" ||
          /^http_5\d\d$/.test(error.code));
      if (ambiguous) continue;
      const superseded = await db.transaction((tx) =>
        supersedeProviderActionStep(tx, {
          projectId: input.projectId,
          receiptId: receipt.id,
          stepId: dispatched.id,
          state: "dispatch_unknown",
          dispatchToken,
        }),
      );
      if (!superseded) {
        ownedDispatchTokens.delete(dispatched.id);
        const replacementToken = ulid();
        const reclaimed = await db.transaction(async (tx) => {
          const claim = await claimProviderActionStepReconciliation(tx, {
            projectId: input.projectId,
            receiptId: receipt.id,
            stepId: dispatched.id,
            dispatchToken: replacementToken,
            dispatchClaimTtlMs,
          });
          if (!claim.ownsReconciliation) return null;
          return supersedeProviderActionStep(tx, {
            projectId: input.projectId,
            receiptId: receipt.id,
            stepId: dispatched.id,
            state: "dispatch_unknown",
            dispatchToken: replacementToken,
          });
        });
        if (reclaimed) throw error;
        continue;
      }
      throw error;
    }
    await deps.afterProviderCall?.();
  }
  throw new Error("provider_mutation_step_limit");
}

/** Resume the exact receipt; confirmed and uncertain steps never dispatch again. */
export async function mutateEditableSlackCanvas(
  db: AppDb,
  input: Omit<Parameters<typeof executeEditableSlackCanvasMutation>[1], "reconcileOnly">,
  deps: Parameters<typeof executeEditableSlackCanvasMutation>[2] = {},
): Promise<CanvasMutationOutcome> {
  const outcome = await executeEditableSlackCanvasMutation(db, input, deps);
  if (outcome.kind === "ready_to_resume") throw new Error("provider_reconcile_mode_conflict");
  return outcome;
}

/** Read back uncertain steps of an existing receipt without allocating or dispatching a write. */
export async function reconcileEditableSlackCanvasReceipt(
  db: AppDb,
  input: Omit<Parameters<typeof executeEditableSlackCanvasMutation>[1], "reconcileOnly">,
  deps: Parameters<typeof executeEditableSlackCanvasMutation>[2] = {},
): Promise<CanvasMutationOutcome | { kind: "ready_to_resume" }> {
  const claims = new Map<string, ProviderActionStepClaim>();
  try {
    return await executeEditableSlackCanvasMutation(
      db,
      { ...input, reconcileOnly: true },
      deps,
      claims,
    );
  } finally {
    // The execution pass takes fresh continuation claims instead of joining this completed read-back.
    if (claims.size > 0)
      await db.transaction(async (tx) => {
        for (const claim of claims.values())
          await releaseProviderActionStepRecoveryClaim(tx, claim);
      });
  }
}
