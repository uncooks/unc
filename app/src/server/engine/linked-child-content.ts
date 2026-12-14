import { projectAccessSql } from "@/server/db/normal-work-authority";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  events,
  members,
  projects,
  taskChildAdmissions,
  tasks,
  todos,
  type TaskKind,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { JsonValue } from "@/lib/json-value";
import type { EntityRefJson } from "@/server/db/json-types";
import { formatTodoRef } from "@/lib/unc-ref";
import { resolveCanonicalRefTaskOwner, type CanonicalTaskOwner } from "./canonical-ref-owner";
import {
  mayParentLinkedChild,
  resolveAdmissionAncestry,
  type ChildAdmission,
} from "./child-admissions";
import { childAdmissionIdFromDedupeKey, handoffJournalReferences } from "./handoff-event";

export const LINKED_CHILD_UNAVAILABLE = "Linked child content unavailable";

export async function loadChildAdmissionsByIds(db: AppDb | Tx, ids: readonly string[]) {
  return ids.length
    ? db
        .select()
        .from(taskChildAdmissions)
        .where(inArray(taskChildAdmissions.id, [...new Set(ids)]))
        .orderBy(asc(taskChildAdmissions.id))
    : [];
}

export function linkedChildContentPermissions(admissions: readonly ChildAdmission[]) {
  return new Set(
    admissions.filter((admission) => admission.tombstoneState === null).map(({ id }) => id),
  );
}

interface LinkedChildTodoRow {
  taskId: string;
  content: string;
  resolution: string | null;
  childAdmissionId: string | null;
}

/**
 * Admissions whose retained todo content is hidden from these rows, except a row owned by the admission's target project
 * (the child's own copy stays readable to that project, as transcript events do).
 */
async function hiddenLinkedChildTodoAdmissions(
  tx: Tx,
  rows: readonly LinkedChildTodoRow[],
): Promise<(row: LinkedChildTodoRow) => boolean> {
  const admissions = await loadChildAdmissionsByIds(
    tx,
    rows.flatMap((row) => (row.childAdmissionId ? [row.childAdmissionId] : [])),
  );
  const allowed = linkedChildContentPermissions(admissions);
  const taskIds = [...new Set(rows.filter((row) => row.childAdmissionId).map((row) => row.taskId))];
  const owners = taskIds.length
    ? await tx
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, taskIds))
    : [];
  return (row) => {
    if (!row.childAdmissionId || allowed.has(row.childAdmissionId)) return false;
    const admission = admissions.find((candidate) => candidate.id === row.childAdmissionId);
    const owner = owners.find((candidate) => candidate.id === row.taskId);
    return !admission || owner?.projectId !== admission.targetProjectIdentity;
  };
}

function redactLinkedChildTodo<T extends LinkedChildTodoRow>(todo: T): T {
  return {
    ...todo,
    content: LINKED_CHILD_UNAVAILABLE,
    resolution: null,
    questions: null,
    choices: null,
    documentAccess: null,
    channelAttachment: null,
    linkedTodoId: null,
  };
}

/** Mirrored questions retain authority provenance even after completion or unmirroring. */
export async function projectLinkedChildTodo<T extends LinkedChildTodoRow>(
  db: AppDb | Tx,
  todo: T,
): Promise<T> {
  if (!todo.childAdmissionId) return todo;
  if ("$client" in db)
    return withDbRetry(
      () => db.transaction((tx) => projectLinkedChildTodo(tx, todo)),
      LOCK_TIMEOUT_CONTENTION_RETRY,
    );
  const hidden = await hiddenLinkedChildTodoAdmissions(db, [todo]);
  return hidden(todo) ? redactLinkedChildTodo(todo) : todo;
}

export async function projectLinkedChildTodos<T extends LinkedChildTodoRow>(
  db: AppDb | Tx,
  rows: T[],
): Promise<T[]> {
  if ("$client" in db)
    return withDbRetry(
      () => db.transaction((tx) => projectLinkedChildTodos(tx, rows)),
      LOCK_TIMEOUT_CONTENTION_RETRY,
    );
  const hidden = await hiddenLinkedChildTodoAdmissions(db, rows);
  return rows.map((row) => (hidden(row) ? redactLinkedChildTodo(row) : row));
}

/** Projection of a stored linked-child artifact pointer, never a grant from refData. */
export async function projectLinkedChildArtifact<
  T extends { title: string; taskId: string; refData: Readonly<Record<string, JsonValue>> },
>(db: AppDb | Tx, artifact: T): Promise<T> {
  const id = artifact.refData.child_admission_id;
  if (typeof id !== "string") return artifact;
  if ("$client" in db)
    return withDbRetry(
      () => db.transaction((tx) => projectLinkedChildArtifact(tx, artifact)),
      LOCK_TIMEOUT_CONTENTION_RETRY,
    );
  const [admission] = await loadChildAdmissionsByIds(db, [id]);
  if (admission?.tombstoneState === null && admission.parentTaskIdentity === artifact.taskId)
    return {
      ...artifact,
      refData: {
        child_admission_id: id,
        target_task_id: admission.childTaskIdentity,
        target_project_id: admission.targetProjectIdentity,
      },
    };
  return { ...artifact, title: LINKED_CHILD_UNAVAILABLE, refData: { child_admission_id: id } };
}

const todoArgsSchema = z.object({ id: z.number().int().positive() });

/**
 * Reads shared by reference captures over one unchanged snapshot (one capture,
 * or consecutive captures in a transaction with no write between them).
 */
export interface ReferenceCaptureMemo {
  owners: Map<string, Promise<CanonicalTaskOwner | null>>;
  ancestry: Map<string, Promise<ChildAdmission | null>>;
}

export function referenceCaptureMemo(): ReferenceCaptureMemo {
  return { owners: new Map(), ancestry: new Map() };
}

/**
 * A later capture of the same call keeps the earlier capture's resolved task
 * owners: task numbers and projects never move. Unresolved refs are re-read,
 * since the tool may have created their task; ancestry is always re-read.
 */
export async function carryResolvedRefOwners(
  memo: ReferenceCaptureMemo,
): Promise<ReferenceCaptureMemo> {
  const next = referenceCaptureMemo();
  for (const [key, owner] of memo.owners) {
    const resolved = await owner;
    if (resolved?.taskId) next.owners.set(key, Promise.resolve(resolved));
  }
  return next;
}

async function resolvedTaskProject(
  memo: ReferenceCaptureMemo,
  taskId: string,
): Promise<string | null> {
  for (const owner of memo.owners.values()) {
    const resolved = await owner;
    if (resolved?.taskId === taskId) return resolved.projectId;
  }
  return null;
}

export function memoizedRefOwner(
  db: AppDb | Tx,
  ref: Parameters<typeof resolveCanonicalRefTaskOwner>[1] & { canonicalRef: string },
  accountId: string,
  memo: ReferenceCaptureMemo,
): Promise<CanonicalTaskOwner | null> {
  const key = JSON.stringify([ref.canonicalRef, accountId]);
  let owner = memo.owners.get(key);
  if (!owner) {
    owner = resolveCanonicalRefTaskOwner(db, ref, accountId);
    memo.owners.set(key, owner);
  }
  return owner;
}

function memoizedAncestry(
  db: AppDb | Tx,
  taskId: string,
  memo: ReferenceCaptureMemo,
): Promise<ChildAdmission | null> {
  let admission = memo.ancestry.get(taskId);
  if (!admission) {
    admission = resolveAdmissionAncestry(db, taskId);
    memo.ancestry.set(taskId, admission);
  }
  return admission;
}

/**
 * The journal owner's identity. Projection ignores admissions targeting the
 * owner's own project, so references resolving there bind nothing. A numeric
 * todo binds only for a tool call of a task kind that may parent a linked child.
 */
/** Tool arguments are scanned for canonical refs; result task identities arrive typed. */
export interface ReferenceCaptureInput {
  args: string;
  entityRef?: EntityRefJson;
}

export interface ReferenceCaptureContext {
  projectId: string;
  call?: { taskId: string; tool: string; taskKind?: TaskKind };
}

/** Bind admission identities at execution, including numeric reads/answers of hub mirrors. */
export async function captureLinkedChildBindings(
  db: AppDb | Tx,
  accountId: string,
  input: ReferenceCaptureInput,
  context?: ReferenceCaptureContext,
  memo: ReferenceCaptureMemo = referenceCaptureMemo(),
) {
  const bindings: {
    projectSlug: string;
    taskNumber: number | null;
    taskDbId: string | null;
    ref?: string;
    childAdmissionIds: string[];
  }[] = [];
  const references = handoffJournalReferences({
    type: "McpToolCall",
    tool: context?.call?.tool ?? "",
    args: input.args,
    ...(input.entityRef ? { entityRef: input.entityRef } : {}),
  });
  for (const ref of references.refs) {
    const owner = await memoizedRefOwner(db, ref, accountId, memo);
    if (!owner?.taskId) continue;
    const ids = new Set<string>();
    // Ancestry from the owner's project reaches only admissions targeting it;
    // a hub-owned mirror todo still carries its remote child's admission.
    if (owner.projectId !== context?.projectId) {
      const admission = await memoizedAncestry(db, owner.taskId, memo);
      if (admission) ids.add(admission.id);
    }
    if (ref.kind === "todo") {
      const [todo] = await db
        .select({ admissionId: todos.childAdmissionId })
        .from(todos)
        .where(and(eq(todos.taskId, owner.taskId), eq(todos.seq, ref.todoSequence)))
        .limit(1);
      if (todo?.admissionId) ids.add(todo.admissionId);
    }
    if (ids.size)
      bindings.push({
        projectSlug: ref.projectSlug,
        taskNumber: owner.taskNumber,
        taskDbId: owner.taskId,
        ref: ref.canonicalRef,
        childAdmissionIds: [...ids],
      });
  }
  for (const taskId of references.taskIds) {
    // Parent edges without an admission stay in one project, so a task already
    // resolved into the owner's project reaches only admissions targeting it.
    if ((await resolvedTaskProject(memo, taskId)) === context?.projectId) continue;
    const admission = await memoizedAncestry(db, taskId, memo);
    if (
      !admission ||
      admission.accountId !== accountId ||
      admission.targetProjectIdentity === context?.projectId
    )
      continue;
    const [owner] = await db
      .select({ slug: projects.slug, number: tasks.number })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(eq(tasks.id, taskId))
      .limit(1);
    if (owner)
      bindings.push({
        projectSlug: owner.slug,
        taskNumber: owner.number,
        taskDbId: taskId,
        childAdmissionIds: [admission.id],
      });
  }
  const call = context?.call;
  if (
    call &&
    mayParentLinkedChild(call.taskKind) &&
    ["get_todo", "answer_question", "complete_todo"].includes(call.tool)
  ) {
    let parsed: z.infer<typeof todoArgsSchema> | null = null;
    try {
      const result = todoArgsSchema.safeParse(JSON.parse(input.args));
      parsed = result.success ? result.data : null;
    } catch {
      /* Malformed args bind no numeric todo. */
    }
    if (parsed) {
      const [row] = await db
        .select({ admissionId: todos.childAdmissionId, slug: projects.slug, number: tasks.number })
        .from(todos)
        .innerJoin(tasks, eq(tasks.id, todos.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(
          and(
            eq(projects.accountId, accountId),
            eq(todos.taskId, call.taskId),
            eq(todos.seq, parsed.id),
          ),
        )
        .limit(1);
      if (row?.admissionId)
        bindings.push({
          projectSlug: row.slug,
          taskNumber: row.number,
          taskDbId: call.taskId,
          ref: formatTodoRef(row.slug, row.number, parsed.id),
          childAdmissionIds: [row.admissionId],
        });
    }
  }
  return bindings;
}

type EventRow = typeof events.$inferSelect;
export function linkedChildAdmissionIdForEvent(row: EventRow): string | null {
  const id = childAdmissionIdFromDedupeKey(row.dedupeKey);
  if (id) return id;
  if (row.payload.type !== "SystemInput" || !row.payload.commandId?.startsWith("outbound-notice:"))
    return null;
  try {
    const parsed = z
      .object({ data: z.object({ childAdmissionId: z.string() }) })
      .safeParse(JSON.parse(row.payload.commandId.slice(16)));
    return parsed.success ? parsed.data.data.childAdmissionId : null;
  } catch {
    return null;
  }
}

/** Prepare before legacy handoff projection takes any source-task locks. */
export async function prepareLinkedChildEventProjection(
  tx: Tx,
  rows: EventRow[],
  viewerUserId?: string,
) {
  // Read-only preparation: every lookup below sees the same snapshot.
  const memo = referenceCaptureMemo();
  const journals = rows.flatMap((row) =>
    row.payload.type === "McpToolCall"
      ? [{ row, payload: row.payload, refs: handoffJournalReferences(row.payload) }]
      : [],
  );
  // Candidates: markers, saved bindings and admissions labelled with a referenced slug.
  const candidateIds = [
    ...new Set([
      ...rows.flatMap((row) => linkedChildAdmissionIdForEvent(row) ?? []),
      ...journals.flatMap(({ payload }) =>
        (payload.taskRefBindings ?? []).flatMap((binding) => binding.childAdmissionIds ?? []),
      ),
    ]),
  ];
  // Historical matching needs the child number for task/todo refs, the slug alone otherwise.
  const journalRefs = journals.flatMap(({ refs }) => refs.refs);
  const numbered = new Map<string, { slug: string; number: number }>();
  const slugs = new Set<string>();
  for (const ref of journalRefs)
    if (ref.kind === "task" || ref.kind === "todo")
      numbered.set(`${ref.projectSlug}#${ref.taskNumber}`, {
        slug: ref.projectSlug,
        number: ref.taskNumber,
      });
    else slugs.add(ref.projectSlug);
  const label = (match: SQL) =>
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${taskChildAdmissions.targetLabelHistory}) label WHERE ${match})`;
  const candidates = [
    ...(candidateIds.length ? [inArray(taskChildAdmissions.id, candidateIds)] : []),
    ...(slugs.size
      ? [
          label(
            sql`label->>'projectSlug' IN (${sql.join(
              [...slugs].map((slug) => sql`${slug}`),
              sql`, `,
            )})`,
          ),
        ]
      : []),
    ...(numbered.size
      ? [
          label(
            sql`(label->>'projectSlug', ${taskChildAdmissions.childNumber}) IN (${sql.join(
              [...numbered.values()].map(
                ({ slug, number }) => sql`(${slug}::text, ${number}::integer)`,
              ),
              sql`, `,
            )})`,
          ),
        ]
      : []),
  ];
  // Owner tasks, whether their account has any admission, and the candidates, in one read.
  const ownedRows = rows.length
    ? await tx
        .select({
          taskId: tasks.id,
          projectId: projects.id,
          accountId: projects.accountId,
          accountAdmits: journals.length
            ? sql<boolean>`EXISTS (SELECT 1 FROM ${taskChildAdmissions} account_admission
                WHERE account_admission.account_id = ${projects.accountId})`
            : sql<boolean>`false`,
          admission: taskChildAdmissions,
        })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .leftJoin(
          taskChildAdmissions,
          and(
            eq(taskChildAdmissions.accountId, projects.accountId),
            candidates.length ? or(...candidates) : sql`false`,
          ),
        )
        .where(inArray(tasks.id, [...new Set(rows.map((row) => row.taskId))]))
    : [];
  const owned = [
    ...new Map(
      ownedRows.map(({ taskId, projectId, accountId }) => [
        taskId,
        { taskId, projectId, accountId },
      ]),
    ).values(),
  ];
  const admittingAccounts = new Set(
    ownedRows.flatMap((row) => (row.accountAdmits ? [row.accountId] : [])),
  );
  const known = new Map(
    ownedRows.flatMap(({ admission }) => (admission ? [[admission.id, admission] as const] : [])),
  );
  const byEvent = new Map<string, Set<string>>();
  const missing = new Set<string>();
  // Resolved after the loop, once admissions found by capture and ancestry are loaded.
  const pending: { row: EventRow; id: string; force: boolean }[] = [];
  const add = (row: EventRow, id: string, force = false) => pending.push({ row, id, force });
  for (const row of rows) {
    const marker = linkedChildAdmissionIdForEvent(row);
    if (marker) add(row, marker, true);
  }
  for (const { row, payload, refs } of journals) {
    const owner = owned.find((candidate) => candidate.taskId === row.taskId);
    if (!owner) {
      missing.add(row.id);
      continue;
    }
    for (const binding of payload.taskRefBindings ?? [])
      for (const id of binding.childAdmissionIds ?? []) add(row, id);
    // Admissions live in their child's account and references resolve only in
    // the owner's account: without an admission there, nothing can bind.
    if (!admittingAccounts.has(owner.accountId)) continue;
    const bound = await captureLinkedChildBindings(
      tx,
      owner.accountId,
      { args: payload.args, ...(payload.entityRef ? { entityRef: payload.entityRef } : {}) },
      { projectId: owner.projectId, call: { taskId: row.taskId, tool: payload.tool } },
      memo,
    );
    // Existing immutable bindings prevent later slug owners from replacing argument authority.
    for (const binding of bound) {
      if (
        payload.taskRefBindings?.some(
          (saved) =>
            saved.ref === binding.ref ||
            (saved.projectSlug === binding.projectSlug &&
              saved.taskNumber === binding.taskNumber &&
              saved.taskDbId !== binding.taskDbId),
        )
      )
        continue;
      for (const id of binding.childAdmissionIds) add(row, id);
    }
    for (const taskId of refs.taskIds) {
      const admission = await memoizedAncestry(tx, taskId, memo);
      if (admission && admission.createdAt <= row.createdAt) add(row, admission.id);
    }
    for (const ref of refs.refs) {
      if (
        payload.taskRefBindings?.some(
          (binding) =>
            binding.ref === ref.canonicalRef ||
            (!binding.ref &&
              binding.projectSlug === ref.projectSlug &&
              (ref.kind === "task" || ref.kind === "todo") &&
              binding.taskNumber === ref.taskNumber),
        )
      )
        continue;
      const at = row.createdAt.getTime();
      const historical = [...known.values()].filter(
        (admission) =>
          admission.accountId === owner.accountId &&
          admission.createdAt.getTime() <= at &&
          admission.targetLabelHistory.some(
            (label) =>
              label.projectId === admission.targetProjectIdentity &&
              label.projectSlug === ref.projectSlug &&
              Date.parse(label.validFrom) <= at &&
              (label.validUntil === null || at < Date.parse(label.validUntil)),
          ) &&
          ((ref.kind !== "task" && ref.kind !== "todo") ||
            admission.childNumber === ref.taskNumber),
      );
      if (ref.kind === "task" || ref.kind === "todo") {
        for (const admission of historical) add(row, admission.id);
      } else {
        const currentOwner = await memoizedRefOwner(tx, ref, owner.accountId, memo);
        if (currentOwner === null) continue; // Project-shared resources have their own authority.
        const currentAdmission = currentOwner.taskId
          ? await memoizedAncestry(tx, currentOwner.taskId, memo)
          : null;
        for (const admission of historical) {
          if (
            currentAdmission?.id === admission.id ||
            currentOwner.projectId !== admission.targetProjectIdentity
          )
            add(row, admission.id);
        }
      }
    }
  }
  for (const ancestry of memo.ancestry.values()) {
    const admission = await ancestry;
    if (admission) known.set(admission.id, admission);
  }
  // Capture can name a todo's admission that no candidate predicate covered.
  const unloaded = [...new Set(pending.map(({ id }) => id))].filter((id) => !known.has(id));
  if (unloaded.length)
    for (const admission of await tx
      .select()
      .from(taskChildAdmissions)
      .where(inArray(taskChildAdmissions.id, unloaded)))
      known.set(admission.id, admission);
  for (const { row, id, force } of pending) {
    const admission = known.get(id);
    const owner = owned.find((candidate) => candidate.taskId === row.taskId);
    if (!admission || admission.accountId !== owner?.accountId) {
      missing.add(row.id);
      continue;
    }
    if (
      owner.projectId === admission.targetProjectIdentity ||
      (!force && admission.createdAt > row.createdAt)
    )
      continue;
    const ids = byEvent.get(row.id) ?? new Set<string>();
    ids.add(id);
    byEvent.set(row.id, ids);
  }
  const ids = [...new Set([...byEvent.values()].flatMap((value) => [...value]))];
  return {
    owners: owned,
    async project(projected: EventRow[]): Promise<EventRow[]> {
      const allowed = linkedChildContentPermissions(await loadChildAdmissionsByIds(tx, ids));
      const childIds = projected.flatMap((row) =>
        row.payload.type === "ChildTaskTransition" &&
        linkedChildAdmissionIdForEvent(row) &&
        row.payload.childTaskId
          ? [
              row.payload.childTaskId,
              ...(row.payload.relatedTaskId ? [row.payload.relatedTaskId] : []),
            ]
          : [],
      );
      const visibleChildIds =
        viewerUserId && childIds.length
          ? new Set(
              (
                await tx
                  .select({ id: tasks.id })
                  .from(tasks)
                  .innerJoin(projects, eq(projects.id, tasks.projectId))
                  .innerJoin(
                    members,
                    and(
                      eq(members.organizationId, projects.accountId),
                      eq(members.userId, viewerUserId),
                    ),
                  )
                  .where(
                    and(
                      inArray(tasks.id, childIds),
                      projectAccessSql(tasks.projectId),
                      taskVisibleToUserSql(viewerUserId),
                    ),
                  )
              ).map(({ id }) => id),
            )
          : new Set<string>();
      return projected.map((row) => {
        const admitted =
          !missing.has(row.id) && [...(byEvent.get(row.id) ?? [])].every((id) => allowed.has(id));
        if (row.payload.type === "ChildTaskTransition") {
          const marker = linkedChildAdmissionIdForEvent(row);
          if (!marker) return row;
          if (
            admitted &&
            allowed.has(marker) &&
            known.get(marker)?.parentTaskIdentity === row.taskId &&
            row.payload.childTaskId &&
            visibleChildIds.has(row.payload.childTaskId)
          ) {
            const { relatedTaskId, ...payload } = row.payload;
            return !relatedTaskId || visibleChildIds.has(relatedTaskId) ? row : { ...row, payload };
          }
          return {
            ...row,
            payload: {
              type: "ChildTaskTransition",
              transition: row.payload.transition,
              childTaskId: null,
            },
          };
        }
        return admitted
          ? row
          : {
              ...row,
              eventType: "SystemInput",
              payload: { type: "SystemInput", kind: "task_notice", text: LINKED_CHILD_UNAVAILABLE },
            };
      });
    },
  };
}
