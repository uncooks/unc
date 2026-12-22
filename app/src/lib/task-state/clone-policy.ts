/** Canonical interactive duplication field, attribution and upload-rewrite contract. */

import { z } from "zod";

import { jsonValueSchema } from "@/lib/json-value";
import { collabStartMode } from "@/lib/task-policy";
import type { TaskKind, tasks } from "@/server/db/schema";

export const taskClonePurposeEnum = ["interactive_duplicate"] as const;
export type TaskClonePurpose = (typeof taskClonePurposeEnum)[number];

export const taskCloneDispositionEnum = ["copy", "derive", "exclude"] as const;
export type TaskCloneDisposition = (typeof taskCloneDispositionEnum)[number];

export type TaskCloneColumn = keyof typeof tasks.$inferSelect;

export interface TaskCloneFieldRule {
  readonly disposition: TaskCloneDisposition;
  readonly note: string;
}

const taskRetryEpisodeClonePolicy = {
  interactive_duplicate: {
    disposition: "exclude",
    note: "A new task starts its own retry episode.",
  },
} as const;

export const TASK_CLONE_FIELD_POLICY = {
  id: {
    interactive_duplicate: {
      disposition: "derive",
      note: "Fresh task id minted by the caller (crypto.randomUUID today); never reuse the source id.",
    },
  },
  loopRepeatCount: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A new task starts its own loop Repeats allowance.",
    },
  },
  creationCommandScope: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Creation command identity belongs to the clone's own create request.",
    },
  },
  creationCommandScopeId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Creation command scope identity is supplied by the clone caller.",
    },
  },
  creationCommandId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Creation command identity is supplied by the clone caller.",
    },
  },
  creationRequestHash: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "The create helper derives this digest from the clone request.",
    },
  },
  slug: {
    interactive_duplicate: { disposition: "copy", note: "User-authored setup field." },
  },
  projectId: {
    interactive_duplicate: { disposition: "copy", note: "A clone never leaves its project." },
  },
  number: {
    interactive_duplicate: {
      disposition: "derive",
      note: "Next project-scoped number allocated at insert.",
    },
  },
  kind: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Travels with workflowId to keep the goal-kind/goal-workflow pairing intact; gated by TASK_CLONE_ALLOWED_KINDS.",
    },
  },
  source: {
    interactive_duplicate: {
      disposition: "copy",
      note: "The task definition carries this field to the clone.",
    },
  },
  executionPolicy: {
    interactive_duplicate: {
      disposition: "copy",
      note: "The task definition carries this field to the clone; a collab clone's start mode follows its copied plan approval.",
    },
  },
  loopRevisionId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Integration routing identity belongs to the original task, not its clone.",
    },
  },
  inboxDeliveryId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Integration routing identity belongs to the original task, not its clone.",
    },
  },
  integrationOriginChannelKey: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Clones attach no inherited channels; the origin routing identity belongs to the original task.",
    },
  },
  automaticResultChannelKey: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Clones attach no inherited channels; automatic delivery routing belongs to the original task.",
    },
  },
  integrationProvenance: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Trust provenance travels with the copied task text.",
    },
  },
  codeTargetRemoteHeadSha: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone starts its own code-target execution episode.",
    },
  },
  codeTargetAdoptFromSha: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone starts its own code-target execution episode.",
    },
  },
  codeTargetPushRefusedAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone starts its own code-target execution episode.",
    },
  },
  entityRefWarnedAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone gets its own once-per-task entity-ref check on submit_result.",
    },
  },
  codeTargetEpoch: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone starts its own code-target execution episode.",
    },
  },
  codeTarget: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A prepared trigger head belongs to its originating occurrence.",
    },
  },
  integrationDedupeKey: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Integration routing identity belongs to the original task, not its clone.",
    },
  },
  origin: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Behavioral axis; the external-binding gate runs FIRST, so an origin='channel' source never reaches the copy.",
    },
  },
  deliveryCode: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Product delivery policy belongs to the task definition.",
    },
  },
  resultRequirement: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Result submission policy belongs to the task definition.",
    },
  },
  workflowId: {
    interactive_duplicate: { disposition: "copy", note: "Workflow identity travels with kind." },
  },
  autoStartRequestedAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Routed first-start demand belongs only to the original creation.",
    },
  },
  runtimeId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Runtime pin is re-derived on the clone's first spawn; a user restart must not inherit a stale/disconnected pin.",
    },
  },
  relatedTaskId: {
    interactive_duplicate: { disposition: "derive", note: "Always set to source.id." },
  },
  parentTaskId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A standalone duplicate has independent orchestration.",
    },
  },
  userManaged: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A standalone duplicate has independent orchestration.",
    },
  },
  startPointRequestSha: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "An interactive duplicate has no exact remote replacement start request.",
    },
  },
  goalTaskId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Goal-child wiring is provisioned by goal startup, never cloned.",
    },
  },
  replacementSourceAttemptId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Replacement provenance and its uniqueness fence belong only to the generated goal child.",
    },
  },
  promotedToBacklogAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Promotion belongs to the source task's goal triage; a user duplicate starts as a fresh standalone task.",
    },
  },
  errorArchivedAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "The decision to retire a failure is about that run. A duplicate is the way forward FROM an archived failure, so it must start unarchived or the escape hatch would clone itself shut.",
    },
  },
  progressPct: {
    interactive_duplicate: { disposition: "exclude", note: "Run-specific goalie progress report." },
  },
  progressNote: {
    interactive_duplicate: { disposition: "exclude", note: "Run-specific goalie progress report." },
  },
  dormantReleasedAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Dormancy park marker is run-specific.",
    },
  },
  dormancyStartedAt: {
    interactive_duplicate: { disposition: "exclude", note: "Conversational rest-cycle anchor." },
  },
  dormancyBlockedReason: {
    interactive_duplicate: { disposition: "exclude", note: "Diagnostic dormancy marker." },
  },
  redNotifiedAt: {
    interactive_duplicate: { disposition: "exclude", note: "Red notification episode marker." },
  },
  ciGreenNotifiedAt: {
    interactive_duplicate: { disposition: "exclude", note: "Run-specific notification claim." },
  },
  goalMilestoneNotifiedAt: {
    interactive_duplicate: { disposition: "exclude", note: "Run-specific notification throttle." },
  },
  title: {
    interactive_duplicate: {
      disposition: "copy",
      note: "User-authored text; blank in the brief-only (quick) mode, where fill_task_details repopulates it.",
    },
  },
  content: {
    interactive_duplicate: {
      disposition: "copy",
      note: "User-authored markdown; blank in the brief-only (quick) mode. Upload refs are rewritten.",
    },
  },
  brief: {
    interactive_duplicate: {
      disposition: "copy",
      note: "User-authored markdown; blank in the full (content) mode. Upload refs are rewritten.",
    },
  },
  requirePlanApproval: {
    interactive_duplicate: { disposition: "copy", note: "User-selected setup field." },
  },
  runDevServer: {
    interactive_duplicate: { disposition: "copy", note: "User-selected setup field." },
  },
  validationEffort: {
    interactive_duplicate: { disposition: "copy", note: "User-selected validation policy." },
  },
  automaticReverificationCutoffValidationNumber: {
    interactive_duplicate: { disposition: "exclude", note: "Validation history is not cloned." },
  },
  planValidationPassOffset: {
    interactive_duplicate: { disposition: "exclude", note: "Validation history is not cloned." },
  },
  resultValidationPassOffset: {
    interactive_duplicate: { disposition: "exclude", note: "Validation history is not cloned." },
  },
  goalChildValidationEffort: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Per-goal-child validation policy survives duplicate/restart.",
    },
  },
  remoteId: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Standalone Code clones retain the source repository pin.",
    },
  },
  baseBranch: {
    interactive_duplicate: {
      disposition: "copy",
      note: "User-facing base target. For a goal this is NOT the goalie's local goal branch, which goal startup provisions.",
    },
  },
  coordinatorAgentOverride: {
    interactive_duplicate: {
      disposition: "copy",
      note: "Per-task coordinator agent config override.",
    },
  },
  workerAgentOverrides: {
    interactive_duplicate: { disposition: "copy", note: "Per-worker-role agent config overrides." },
  },
  dirty: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Worktree dirtiness marker of the source's run.",
    },
  },
  metadata: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Internal bookkeeping such as a replacement first-assignment snapshot belongs to the source run.",
    },
  },
  createdBy: {
    interactive_duplicate: {
      disposition: "derive",
      note: "Set to actor.userId so ownership and notifications belong to the invoking user.",
    },
  },
  eventsVisibleAfterId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Event-history reset marker scoped to the source's journal.",
    },
  },
  initialAssignmentHandedOffAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Initial-assignment consumption belongs to the source run.",
    },
  },
  createdAt: {
    interactive_duplicate: { disposition: "derive", note: "Stamped at insert." },
  },
  updatedAt: {
    interactive_duplicate: { disposition: "derive", note: "Stamped at insert." },
  },
  cardChangeSeq: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Run-specific card cursor identity is allocated independently for the clone.",
    },
  },
  textSeq: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Text revisions count edits after creation; a clone starts at 0.",
    },
  },
  labelId: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "A clone starts unlabeled. Not copying the label keeps the clone insert free of any race with a concurrent label delete.",
    },
  },
  reviewNotifyRetryAttempts: taskRetryEpisodeClonePolicy,
  reviewNotifyRetryFirstFailedAt: taskRetryEpisodeClonePolicy,
  reviewNotifyRetryNotBefore: taskRetryEpisodeClonePolicy,
  reviewNotifyRetryGaveUpAt: taskRetryEpisodeClonePolicy,
  reviewNotifyRetryLastError: taskRetryEpisodeClonePolicy,
  quiescenceRetryAttempts: taskRetryEpisodeClonePolicy,
  quiescenceRetryFirstFailedAt: taskRetryEpisodeClonePolicy,
  quiescenceRetryNotBefore: taskRetryEpisodeClonePolicy,
  quiescenceRetryGaveUpAt: taskRetryEpisodeClonePolicy,
  quiescenceRetryLastError: taskRetryEpisodeClonePolicy,
  conditionCheckRetryAttempts: taskRetryEpisodeClonePolicy,
  conditionCheckRetryFirstFailedAt: taskRetryEpisodeClonePolicy,
  conditionCheckRetryNotBefore: taskRetryEpisodeClonePolicy,
  conditionCheckRetryGaveUpAt: taskRetryEpisodeClonePolicy,
  conditionCheckRetryLastError: taskRetryEpisodeClonePolicy,
  taskDataRetentionRetryAttempts: taskRetryEpisodeClonePolicy,
  taskDataRetentionRetryFirstFailedAt: taskRetryEpisodeClonePolicy,
  taskDataRetentionRetryNotBefore: taskRetryEpisodeClonePolicy,
  taskDataRetentionRetryGaveUpAt: taskRetryEpisodeClonePolicy,
  taskDataRetentionRetryLastError: taskRetryEpisodeClonePolicy,
  conversationRetentionRetryAttempts: taskRetryEpisodeClonePolicy,
  conversationRetentionRetryFirstFailedAt: taskRetryEpisodeClonePolicy,
  conversationRetentionRetryNotBefore: taskRetryEpisodeClonePolicy,
  conversationRetentionRetryGaveUpAt: taskRetryEpisodeClonePolicy,
  conversationRetentionRetryLastError: taskRetryEpisodeClonePolicy,
  reviewNotifyDueAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  reviewNotifyClaimToken: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  reviewNotifyClaimUntil: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  quiescenceDueAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  quiescenceClaimToken: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  quiescenceClaimUntil: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  conditionCheckDueAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  conditionCheckClaimToken: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  conditionCheckClaimUntil: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Scheduler metadata belongs to the clone's own producers.",
    },
  },
  taskDataRetentionDueAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  taskDataRetentionClaimToken: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  taskDataRetentionClaimUntil: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  conversationRetentionDueAt: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  conversationRetentionClaimToken: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  conversationRetentionClaimUntil: {
    interactive_duplicate: {
      disposition: "exclude",
      note: "Retention scheduling belongs to the clone's own producers.",
    },
  },
  searchVec: {
    interactive_duplicate: {
      disposition: "derive",
      note: "Generated always by Postgres from the clone's own title/brief/content.",
    },
  },
} as const satisfies Record<TaskCloneColumn, Record<TaskClonePurpose, TaskCloneFieldRule>>;

export const TASK_CLONE_COLUMNS = Object.keys(
  TASK_CLONE_FIELD_POLICY,
) as readonly TaskCloneColumn[];

type ColumnsWithDisposition<P extends TaskClonePurpose, D extends TaskCloneDisposition> = {
  [K in TaskCloneColumn]: (typeof TASK_CLONE_FIELD_POLICY)[K][P]["disposition"] extends D
    ? K
    : never;
}[TaskCloneColumn];

export type TaskCloneCopyColumnFor<P extends TaskClonePurpose> = P extends TaskClonePurpose
  ? ColumnsWithDisposition<P, "copy">
  : never;

export type TaskCloneCopyColumn = TaskCloneCopyColumnFor<TaskClonePurpose>;

export const taskCloneIdKindEnum = ["uuid"] as const;
export type TaskCloneIdKind = (typeof taskCloneIdKindEnum)[number];
export const taskCloneIdKindSchema = z.enum(taskCloneIdKindEnum);

export const taskCloneAttributionEnum = ["actor"] as const;
export type TaskCloneAttribution = (typeof taskCloneAttributionEnum)[number];

export interface TaskCloneIdentityPolicy {
  readonly idKind: TaskCloneIdKind;

  readonly allocatesNewNumber: true;

  readonly linksRelatedTaskToSource: true;
  readonly createdByAttribution: TaskCloneAttribution;
  readonly uploadedByAttribution: TaskCloneAttribution;

  readonly initialPhase: "setup";
  readonly initialCycle: 1;

  readonly requiresActor: boolean;

  readonly rejectsActor: boolean;

  readonly idempotencyKeyParts: null;
  readonly note: string;
}

export const TASK_CLONE_IDENTITY_POLICY = {
  interactive_duplicate: {
    idKind: "uuid",
    allocatesNewNumber: true,
    linksRelatedTaskToSource: true,
    createdByAttribution: "actor",
    uploadedByAttribution: "actor",
    initialPhase: "setup",
    initialCycle: 1,
    requiresActor: true,
    rejectsActor: false,
    idempotencyKeyParts: null,
    note: "User-invoked duplicate/restart: the invoking user owns the clone and every cloned upload row. No idempotency identity — the user clicking twice legitimately produces two tasks.",
  },
} as const satisfies Record<TaskClonePurpose, TaskCloneIdentityPolicy>;

export const TASK_CLONE_ALLOWED_KINDS = {
  interactive_duplicate: ["regular", "goal", "collab"],
} as const satisfies Record<TaskClonePurpose, readonly TaskKind[]>;

export function isExternallyBound(
  source: Pick<TaskCloneSource, "integrationOriginChannelKey">,
): boolean {
  return source.integrationOriginChannelKey != null;
}

type TaskCloneReadColumn =
  | "goalTaskId"
  | "id"
  | "createdBy"
  | "loopRevisionId"
  | "integrationOriginChannelKey";

export type TaskCloneSource = Readonly<
  Pick<typeof tasks.$inferSelect, TaskCloneCopyColumn | TaskCloneReadColumn>
>;

export interface TaskCloneActor {
  readonly userId: string;
}

export const taskCloneActorSchema = z.strictObject({ userId: z.string().min(1) }).readonly();

export interface TaskCloneInteractiveRequest {
  readonly purpose: "interactive_duplicate";
  readonly source: TaskCloneSource;
  readonly actor: TaskCloneActor;
}

export type TaskCloneRequest = TaskCloneInteractiveRequest;

export const taskCloneRejectionCodeEnum = [
  "kind_not_cloneable",
  "externally_bound_source",
  "actor_required",
  "source_not_set_up",
] as const;
export type TaskCloneRejectionCode = (typeof taskCloneRejectionCodeEnum)[number];

export interface TaskCloneRejection {
  readonly ok: false;
  readonly code: TaskCloneRejectionCode;
  readonly reason: string;
}

interface TaskCloneIdentityBase {
  readonly idKind: TaskCloneIdKind;
  readonly createdBy: string;
  readonly relatedTaskId: string;
  readonly initialPhase: "setup";
  readonly initialCycle: 1;
}

export interface TaskCloneInteractiveIdentity extends TaskCloneIdentityBase {
  readonly idempotencyKey?: never;
}

const identityBaseShape = {
  idKind: taskCloneIdKindSchema,
  createdBy: z.string().min(1),
  relatedTaskId: z.string().min(1),
  initialPhase: z.literal("setup"),
  initialCycle: z.literal(1),
} as const;

export const taskCloneInteractiveIdentitySchema = z.strictObject(identityBaseShape).readonly();

export const taskCloneMarkdownFieldEnum = ["title", "content", "brief"] as const;
export type TaskCloneMarkdownField = (typeof taskCloneMarkdownFieldEnum)[number];
export const taskCloneMarkdownFieldSchema = z.enum(taskCloneMarkdownFieldEnum);

export interface TaskCloneUploadOwnership {
  readonly uploadedBy: string;
}

export const taskCloneUploadOwnershipSchema = z
  .strictObject({ uploadedBy: z.string().min(1) })
  .readonly();

export type TaskCloneFields = Readonly<
  Partial<typeof tasks.$inferInsert> & {
    executionPolicy: (typeof tasks.$inferSelect)["executionPolicy"];
    deliveryCode: NonNullable<(typeof tasks.$inferInsert)["deliveryCode"]>;
    resultRequirement: NonNullable<(typeof tasks.$inferInsert)["resultRequirement"]>;
  }
>;

export type TaskCloneMarkdownToRewrite = Readonly<Partial<Record<TaskCloneMarkdownField, string>>>;

interface TaskCloneSpecBase {
  readonly ok: true;

  readonly fields: TaskCloneFields;

  readonly markdownNeedingUploadRewrite: TaskCloneMarkdownToRewrite;
  readonly uploadOwnership: TaskCloneUploadOwnership;

  readonly derived: readonly string[];
}

export interface TaskCloneInteractiveSpec extends TaskCloneSpecBase {
  readonly purpose: "interactive_duplicate";
  readonly identity: TaskCloneInteractiveIdentity;
}

export type TaskCloneSpec = TaskCloneInteractiveSpec;

const cloneFieldsSchema = z.record(z.string(), jsonValueSchema);

const specBaseShape = {
  ok: z.literal(true),
  fields: cloneFieldsSchema,
  markdownNeedingUploadRewrite: z.partialRecord(taskCloneMarkdownFieldSchema, z.string()),
  uploadOwnership: taskCloneUploadOwnershipSchema,
  derived: z.array(z.string()).readonly(),
} as const;

export const taskCloneInteractiveSpecSchema = z
  .strictObject({
    ...specBaseShape,
    purpose: z.literal("interactive_duplicate"),
    identity: taskCloneInteractiveIdentitySchema,
  })
  .readonly();

export const taskCloneSpecSchema = z.discriminatedUnion("purpose", [
  taskCloneInteractiveSpecSchema,
]);

export type TaskCloneResult = TaskCloneSpec | TaskCloneRejection;

function projectDispositions(
  purpose: TaskClonePurpose,
): Readonly<Record<TaskCloneColumn, TaskCloneDisposition>> {
  const out = {} as Record<TaskCloneColumn, TaskCloneDisposition>;
  for (const column of TASK_CLONE_COLUMNS) {
    out[column] = TASK_CLONE_FIELD_POLICY[column][purpose].disposition;
  }
  return Object.freeze(out);
}

function columnsWith(
  purpose: TaskClonePurpose,
  disposition: TaskCloneDisposition,
): readonly string[] {
  return Object.freeze(
    TASK_CLONE_COLUMNS.filter(
      (column) => TASK_CLONE_FIELD_POLICY[column][purpose].disposition === disposition,
    ),
  );
}

export const TASK_CLONE_DISPOSITIONS: Readonly<
  Record<TaskClonePurpose, Readonly<Record<TaskCloneColumn, TaskCloneDisposition>>>
> = Object.freeze({
  interactive_duplicate: projectDispositions("interactive_duplicate"),
});

const DERIVED_PROJECTION: Readonly<Record<TaskClonePurpose, readonly string[]>> = Object.freeze({
  interactive_duplicate: columnsWith("interactive_duplicate", "derive"),
});

export function taskCloneColumnsWith(
  purpose: TaskClonePurpose,
  disposition: TaskCloneDisposition,
): readonly string[] {
  return columnsWith(purpose, disposition);
}

function copyColumnsFor(purpose: TaskClonePurpose): readonly TaskCloneCopyColumn[] {
  return Object.freeze(
    TASK_CLONE_COLUMNS.filter(
      (column): column is TaskCloneCopyColumn =>
        TASK_CLONE_FIELD_POLICY[column][purpose].disposition === "copy",
    ),
  );
}

const COPY_COLUMNS: Readonly<Record<TaskClonePurpose, readonly TaskCloneCopyColumn[]>> =
  Object.freeze({
    interactive_duplicate: copyColumnsFor("interactive_duplicate"),
  });

export function taskCloneCopyColumns(purpose: TaskClonePurpose): readonly TaskCloneCopyColumn[] {
  return COPY_COLUMNS[purpose];
}

function copyInto<K extends TaskCloneCopyColumn>(
  target: Partial<typeof tasks.$inferInsert>,
  source: Pick<TaskCloneSource, K>,
  column: K,
): void {
  target[column] = source[column];
}

function materializeFields(source: TaskCloneSource, purpose: TaskClonePurpose): TaskCloneFields {
  const fields: Partial<typeof tasks.$inferInsert> = {};
  for (const column of COPY_COLUMNS[purpose]) {
    copyInto(fields, source, column);
  }
  if (source.deliveryCode !== "required") {
    fields.remoteId = null;
    fields.baseBranch = null;
  } else if (source.goalTaskId && source.remoteId != null) {
    // Only a pinned child can resolve an ordinary base on its own remote.
    fields.baseBranch = null;
  }
  if (fields.integrationProvenance?.forgeStart) {
    const { title, brief, content } = fields.integrationProvenance;
    fields.integrationProvenance = { title, brief, content };
  }
  if (fields.integrationProvenance === null && source.loopRevisionId != null) {
    fields.integrationProvenance = {
      title: [{ text: source.title, trusted: false }],
      brief: [{ text: source.brief, trusted: false }],
      content: [{ text: source.content, trusted: false }],
    };
  }
  {
    const quick = isQuickMode(source);
    fields.title = quick ? "" : source.title;
    fields.content = quick ? "" : source.content;
    fields.brief = quick ? source.brief : "";
  }
  if (
    fields.executionPolicy == null ||
    fields.deliveryCode == null ||
    fields.resultRequirement == null
  ) {
    throw new Error("[task-clone] clone policy axes are missing from the copied task fields");
  }
  // A collab duplicate derives its start mode from its copied plan approval.
  const executionPolicy =
    fields.kind === "collab"
      ? {
          ...fields.executionPolicy,
          startMode: collabStartMode(fields.executionPolicy.planApproval),
        }
      : fields.executionPolicy;
  return Object.freeze({
    ...fields,
    executionPolicy,
    deliveryCode: fields.deliveryCode,
    resultRequirement: fields.resultRequirement,
  });
}

function isQuickMode(source: TaskCloneSource): boolean {
  return Boolean(source.brief) && source.workflowId != null;
}

function markdownFieldsFor(source: TaskCloneSource): readonly TaskCloneMarkdownField[] {
  return isQuickMode(source)
    ? Object.freeze<TaskCloneMarkdownField[]>(["brief"])
    : Object.freeze<TaskCloneMarkdownField[]>(["title", "content"]);
}

function markdownNeedingRewrite(
  fields: TaskCloneFields,
  columns: readonly TaskCloneMarkdownField[],
): TaskCloneMarkdownToRewrite {
  const out: Partial<Record<TaskCloneMarkdownField, string>> = {};
  for (const column of columns) {
    out[column] = fields[column] ?? "";
  }
  return Object.freeze(out);
}

export function taskCloneInsertFields(
  spec: TaskCloneSpec,
  rewrittenMarkdown: TaskCloneMarkdownToRewrite,
): TaskCloneFields {
  const required = Object.keys(spec.markdownNeedingUploadRewrite) as TaskCloneMarkdownField[];
  const missing = required.filter((column) => typeof rewrittenMarkdown[column] !== "string");
  if (missing.length > 0) {
    throw new Error(
      `[task-clone] rewritten markdown missing for ${missing.join(", ")}; every field named by spec.markdownNeedingUploadRewrite must be rewritten (upload refs re-pointed at the clone's own uploads) before insert.`,
    );
  }
  const unexpected = Object.keys(rewrittenMarkdown).filter(
    (column) => !required.includes(column as TaskCloneMarkdownField),
  );
  if (unexpected.length > 0) {
    throw new Error(
      `[task-clone] rewritten markdown names ${unexpected.join(", ")}, which this clone does not copy; only ${required.join(", ") || "no fields"} may be supplied.`,
    );
  }
  return Object.freeze({ ...spec.fields, ...rewrittenMarkdown });
}

function reject(code: TaskCloneRejectionCode, reason: string): TaskCloneRejection {
  return Object.freeze({ ok: false as const, code, reason });
}

export function buildTaskCloneSpec(request: TaskCloneRequest): TaskCloneResult {
  const { purpose, source } = request;
  const parsedActor = taskCloneActorSchema.safeParse(request.actor);
  const identityPolicy = TASK_CLONE_IDENTITY_POLICY[purpose];
  if (isExternallyBound(source)) {
    return reject(
      "externally_bound_source",
      "The source task is bound to an external workspace conversation; a duplicate cannot carry the channel/thread binding.",
    );
  }
  const allowed: readonly TaskKind[] = TASK_CLONE_ALLOWED_KINDS[purpose];
  if (!allowed.includes(source.kind)) {
    return reject(
      "kind_not_cloneable",
      `Task kind '${source.kind}' is not cloneable for purpose '${purpose}'; allowed: ${allowed.join(", ")}.`,
    );
  }
  if (!source.brief && !source.content) {
    return reject("source_not_set_up", "Cannot duplicate a task that hasn't been set up yet.");
  }
  if (!parsedActor.success)
    return reject("actor_required", "An interactive duplicate requires an authenticated actor.");
  const createdBy = parsedActor.data.userId;
  const uploadedBy = parsedActor.data.userId;

  const fields = materializeFields(source, purpose);
  const base = {
    fields,
    markdownNeedingUploadRewrite: markdownNeedingRewrite(fields, markdownFieldsFor(source)),
    uploadOwnership: Object.freeze({ uploadedBy }),
    derived: DERIVED_PROJECTION[purpose],
  };
  const identityBase = {
    idKind: identityPolicy.idKind,
    createdBy,
    relatedTaskId: source.id,
    initialPhase: identityPolicy.initialPhase,
    initialCycle: identityPolicy.initialCycle,
  };

  return Object.freeze({
    ok: true as const,
    purpose: "interactive_duplicate" as const,
    ...base,
    identity: Object.freeze(identityBase),
  });
}
