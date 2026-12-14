import { getTransactionParent } from "@/server/db/transaction-scope";
import { McpToolError } from "./mcp-tool-error";
import { and, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { pendingAgentInputs, taskChildAdmissions, taskStates, tasks } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  mayHoldLinkedChildInput,
  resolveAdmissionAncestry,
  type ChildAdmission,
  type LinkedInputRecipient,
} from "./child-admissions";
import { authorizeLinkedChild, HandoffRefusal } from "./handoff-authority";
import { childAdmissionIdFromDedupeKey } from "./handoff-event";
import { lockTaskParentRows } from "./goal-child-locks";
import {
  pendingInputTerminalRemovalIdentity,
  terminallyRemovePendingInput,
} from "./pending-input-outbox";

export class LinkedChildInputRefusedError extends McpToolError {
  constructor() {
    super("linked child unavailable");
  }
}

export interface LinkedChildInputSubject {
  taskId: string;
  sourceChildTaskId?: string | null;
  notificationId?: string | null;
}
export interface LinkedChildInputPermission {
  admissionId: string;
  admission: ChildAdmission | null;
  refusal?: HandoffRefusal;
}

/** Original notification identity still owns source-specific freshness and consumption. */
export function linkedChildInputIdentity(value: string | null | undefined): string | null {
  return value?.replace(/^child-admission:[^:]+:/, "") ?? null;
}

/**
 * Tasks never change project, and a linked child's descendants stay in its
 * admission's target project, so only a cross-project source can carry a linked
 * admission. `admission` is null when that source has none governing this recipient.
 */
export async function sourceChildAdmission(
  db: AppDb | Tx,
  input: { taskId: string; sourceChildTaskId: string },
): Promise<{ crossProject: boolean; admission: ChildAdmission | null }> {
  const rows = await db
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, [input.sourceChildTaskId, input.taskId]));
  const source = rows.find((row) => row.id === input.sourceChildTaskId);
  const recipient = rows.find((row) => row.id === input.taskId);
  if (!source || !recipient || source.projectId === recipient.projectId)
    return { crossProject: false, admission: null };
  const admission = await resolveAdmissionAncestry(db, input.sourceChildTaskId);
  // Local orchestration inside the target project is independent of hub admission.
  return {
    crossProject: true,
    admission:
      admission && recipient.projectId !== admission.targetProjectIdentity ? admission : null,
  };
}

/** Read provenance and structural absence before task ownership. */
export async function childInputAdmission(
  tx: AppDb | Tx,
  input: LinkedChildInputSubject,
): Promise<LinkedChildInputPermission | null> {
  const markedId = childAdmissionIdFromDedupeKey(input.notificationId);
  let admission: ChildAdmission;
  if (markedId) {
    const [marked] = await tx
      .select()
      .from(taskChildAdmissions)
      .where(eq(taskChildAdmissions.id, markedId))
      .limit(1);
    if (!marked)
      return {
        admissionId: markedId,
        admission: null,
        refusal: new HandoffRefusal("target_deleted"),
      };
    admission = marked;
  } else {
    if (!input.sourceChildTaskId) return null;
    const source = await sourceChildAdmission(tx, {
      taskId: input.taskId,
      sourceChildTaskId: input.sourceChildTaskId,
    });
    if (!source.crossProject) return null;
    if (!source.admission)
      return {
        admissionId: input.sourceChildTaskId,
        admission: null,
        refusal: new HandoffRefusal("source_unavailable"),
      };
    admission = source.admission;
  }
  return { admissionId: markedId ?? admission.id, admission };
}

/** Acquire after all authority prefixes, before recipient/child task owners. */
export async function lockLinkedChildInputParent(
  tx: Tx,
  permission: LinkedChildInputPermission | null,
): Promise<void> {
  if (permission?.admission?.parentTaskId)
    await lockTaskParentRows(tx, {
      parentTaskId: permission.admission.parentTaskIdentity,
      coordinatorAgentId: null,
    });
}

export async function linkedChildInputAllowed(
  tx: Tx,
  permission: LinkedChildInputPermission | null,
): Promise<boolean> {
  if (!permission) return true;
  if (!permission.admission || permission.refusal) return false;
  try {
    await authorizeLinkedChild(tx, permission.admission);
    return true;
  } catch (error) {
    if (!(error instanceof HandoffRefusal)) throw error;
    return false;
  }
}

export async function authorizePendingLinkedChildInput(
  tx: Tx,
  pending: typeof pendingAgentInputs.$inferSelect,
  permission: LinkedChildInputPermission | null,
): Promise<boolean> {
  if (await linkedChildInputAllowed(tx, permission)) return true;
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, pending.taskId))
    .for("no key update");
  await tx
    .select({ taskId: taskStates.taskId })
    .from(taskStates)
    .where(eq(taskStates.taskId, pending.taskId))
    .for("update");
  await terminallyRemovePendingInput(tx, {
    identity: pendingInputTerminalRemovalIdentity(pending),
    reason: "dropped",
    cause: "refused",
  });
  return false;
}

/** Provenance evidence read before acquiring the input's task owners. */
interface LinkedChildInputPrefix {
  /** Marker admission id → admission, null when the marker names a missing admission. */
  marked: Map<string, ChildAdmission | null>;
  /** Unmarked source child → its governing admission. */
  sources: Map<string, { crossProject: boolean; admission: ChildAdmission | null }>;
}

const inputPrefixes = new WeakMap<Tx, Map<string, LinkedChildInputPrefix>>();

/**
 * Read the input provenance, then acquire its admission parents before the recipient owner.
 * `recipient` is the task row when the caller already holds it; unknown recipients scan.
 */
export async function lockLinkedChildInputsForTask(
  tx: Tx,
  taskId: string,
  recipient: LinkedInputRecipient | undefined,
): Promise<void> {
  if (!mayHoldLinkedChildInput(recipient)) return;
  const prefix = await linkedChildInputPrefixForTask(tx, taskId);
  const admissions = [
    ...new Map(
      [...prefix.marked.values(), ...[...prefix.sources.values()].map((row) => row.admission)]
        .filter((admission): admission is ChildAdmission => admission !== null)
        .map((admission) => [admission.id, admission]),
    ).values(),
  ];
  let prefixes = inputPrefixes.get(tx);
  if (!prefixes) {
    prefixes = new Map();
    inputPrefixes.set(tx, prefixes);
  }
  prefixes.set(taskId, prefix);
  const parentIds = [
    ...new Set(
      admissions
        .filter((admission) => admission.parentTaskId !== null)
        .map((admission) => admission.parentTaskIdentity),
    ),
  ].sort();
  for (const parentTaskId of parentIds)
    await lockTaskParentRows(tx, { parentTaskId, coordinatorAgentId: null });
}

/** One statement projects distinct provenance and joins marker admissions. */
async function linkedChildInputPrefixForTask(
  tx: Tx,
  taskId: string,
): Promise<LinkedChildInputPrefix> {
  const markerId = sql<
    string | null
  >`substring(${pendingAgentInputs.notificationId} from '^child-admission:([^:]+):')`;
  const rows = await tx
    .selectDistinct({
      markerId,
      sourceChildTaskId: sql<
        string | null
      >`CASE WHEN ${markerId} IS NULL THEN ${pendingAgentInputs.sourceChildTaskId} END`,
      admission: taskChildAdmissions,
    })
    .from(pendingAgentInputs)
    .leftJoin(taskChildAdmissions, eq(taskChildAdmissions.id, markerId))
    .where(
      and(
        eq(pendingAgentInputs.taskId, taskId),
        or(
          sql`starts_with(${pendingAgentInputs.notificationId}, 'child-admission:')`,
          isNotNull(pendingAgentInputs.sourceChildTaskId),
        ),
      ),
    );
  const prefix: LinkedChildInputPrefix = {
    marked: new Map(),
    sources: new Map(),
  };
  const sourceIds = new Set<string>();
  for (const row of rows) {
    if (row.markerId) prefix.marked.set(row.markerId, row.admission);
    else if (row.sourceChildTaskId) sourceIds.add(row.sourceChildTaskId);
  }
  if (!sourceIds.size) return prefix;
  const projects = new Map(
    (
      await tx
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, [...sourceIds, taskId]))
    ).map((row) => [row.id, row.projectId]),
  );
  const recipientProjectId = projects.get(taskId);
  for (const sourceId of [...sourceIds].sort()) {
    const sourceProjectId = projects.get(sourceId);
    if (!sourceProjectId || !recipientProjectId || sourceProjectId === recipientProjectId) {
      prefix.sources.set(sourceId, { crossProject: false, admission: null });
      continue;
    }
    const admission = await resolveAdmissionAncestry(tx, sourceId);
    prefix.sources.set(sourceId, {
      crossProject: true,
      admission:
        admission && recipientProjectId !== admission.targetProjectIdentity ? admission : null,
    });
  }
  return prefix;
}

/** `childInputAdmission` over this transaction's task prefix, when it covers the input. */
function prefixedPermission(
  tx: Tx,
  input: LinkedChildInputSubject,
): { permission: LinkedChildInputPermission | null } | undefined {
  let prefix: LinkedChildInputPrefix | undefined;
  for (
    let current: Tx | undefined = tx;
    current && !prefix;
    current = getTransactionParent(current)
  )
    prefix = inputPrefixes.get(current)?.get(input.taskId);
  if (!prefix) return undefined;
  const markedId = childAdmissionIdFromDedupeKey(input.notificationId);
  if (markedId) {
    if (!prefix.marked.has(markedId)) return undefined;
    const admission = prefix.marked.get(markedId) ?? null;
    return {
      permission: admission
        ? { admissionId: markedId, admission }
        : { admissionId: markedId, admission: null, refusal: new HandoffRefusal("target_deleted") },
    };
  }
  if (!input.sourceChildTaskId) return { permission: null };
  const source = prefix.sources.get(input.sourceChildTaskId);
  if (!source) return undefined;
  if (!source.crossProject) return { permission: null };
  return {
    permission: source.admission
      ? {
          admissionId: source.admission.id,
          admission: source.admission,
        }
      : {
          admissionId: input.sourceChildTaskId,
          admission: null,
          refusal: new HandoffRefusal("source_unavailable"),
        },
  };
}

/**
 * Post-owner revalidation of an input the task prefix already covered reuses its
 * evidence; `linkedChildInputAllowed` still authorizes it live. Inputs admitted
 * after the prefix read are rediscovered without taking additional locks.
 */
export async function readLinkedChildInputForTask(
  tx: Tx,
  input: LinkedChildInputSubject,
): Promise<LinkedChildInputPermission | null> {
  const covered = prefixedPermission(tx, input);
  return covered ? covered.permission : childInputAdmission(tx, input);
}
