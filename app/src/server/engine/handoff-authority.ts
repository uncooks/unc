import {
  captureLinkedChildBindings,
  memoizedRefOwner,
  referenceCaptureMemo,
  type ReferenceCaptureContext,
  type ReferenceCaptureInput,
  type ReferenceCaptureMemo,
  linkedChildAdmissionIdForEvent,
  prepareLinkedChildEventProjection,
  projectLinkedChildArtifact,
} from "./linked-child-content";
import { memoryArtifactReferences } from "@/lib/artifact-view";
import { resolveCanonicalRefTaskOwner } from "./canonical-ref-owner";
import { handoffJournalReferences, isHandoffTranscriptEvent } from "./handoff-event";
import type { ChildAdmission } from "./child-admissions";
import { resolveHandoffAdmission } from "./handoff-access";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  events,
  projectLinks,
  projects,
  taskChannels,
  taskHandoffs,
  tasks,
} from "@/server/db/schema";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";

export class HandoffRefusal extends Error {
  constructor(
    readonly code:
      | "source_unavailable"
      | "target_deleted"
      | "principal_ineligible"
      | "project_link_removed"
      | "source_access_revoked",
  ) {
    super(code);
    this.name = "HandoffRefusal";
  }
}

/** Admission identifies the member; locked eligibility, never that identity alone, authorizes use. */
export async function resolveHandoffPrincipal(
  tx: Tx,
  sourceTaskId: string,
  accountId: string,
  sourceProjectId: string,
) {
  const [source] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.projectId), eq(projects.accountId, accountId)))
    .where(and(eq(tasks.id, sourceTaskId), eq(tasks.projectId, sourceProjectId)))
    .limit(1);
  if (!source) throw new HandoffRefusal("source_unavailable");
  const principalUserId = await resolveHandoffAdmission(tx, source.task);
  if (!principalUserId) throw new HandoffRefusal("principal_ineligible");
  return { source: source.task, principalUserId };
}

/** Acquire before task locks. The shared edge/member locks serialize unlink and removal. */
export async function lockHandoffAuthority(
  tx: Tx,
  input: {
    accountId: string;
    sourceProjectId: string;
    sourceTaskId: string;
    targetProjectId: string;
    principalUserId?: string;
  },
) {
  const { source, principalUserId } = await resolveHandoffPrincipal(
    tx,
    input.sourceTaskId,
    input.accountId,
    input.sourceProjectId,
  );
  if (input.principalUserId !== undefined && input.principalUserId !== principalUserId)
    throw new HandoffRefusal("principal_ineligible");
  const [edge] = await tx
    .select({ id: projectLinks.id })
    .from(projectLinks)
    .where(
      and(
        eq(projectLinks.accountId, input.accountId),
        eq(projectLinks.sourceProjectId, input.sourceProjectId),
        eq(projectLinks.targetProjectId, input.targetProjectId),
      ),
    )
    .limit(1)
    .for("share");
  if (!edge) throw new HandoffRefusal("project_link_removed");
  for (const projectId of [...new Set([input.sourceProjectId, input.targetProjectId])].sort()) {
    if (
      !(await isEligibleUncUser(tx, {
        accountId: input.accountId,
        projectId,
        userId: principalUserId,
      }))
    )
      throw new HandoffRefusal("principal_ineligible");
  }
  return { source, principalUserId };
}

export async function authorizeHandoffUse(
  tx: Tx,
  input: Parameters<typeof lockHandoffAuthority>[1],
) {
  const { source: snapshot, principalUserId } = await lockHandoffAuthority(tx, input);
  const [source] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, snapshot.id), eq(tasks.projectId, input.sourceProjectId)))
    .for(TASK_ROW_LOCK);
  if (!source) throw new HandoffRefusal("source_unavailable");
  if (source.createdBy !== snapshot.createdBy || source.loopRevisionId !== snapshot.loopRevisionId)
    throw new HandoffRefusal("principal_ineligible");
  const channels = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.taskId, source.id), ne(taskChannels.status, "closed")))
    .orderBy(asc(taskChannels.id))
    .for("share");
  return { source, principalUserId, channels };
}

/** Authority-only prelock for MCP/read/return fences; no task/channel locks or side effects. */
export async function lockRecordedHandoffAuthority(
  tx: Tx,
  handoff: typeof taskHandoffs.$inferSelect,
) {
  if (handoff.tombstoneState === "source_deleted") throw new HandoffRefusal("source_unavailable");
  if (handoff.tombstoneState === "target_deleted") throw new HandoffRefusal("target_deleted");
  return lockHandoffAuthority(tx, {
    accountId: handoff.accountId,
    sourceProjectId: handoff.sourceProjectIdentity,
    sourceTaskId: handoff.sourceTaskIdentity,
    targetProjectId: handoff.targetProjectIdentity,
    principalUserId: handoff.principalUserId,
  });
}

export async function authorizeRecordedHandoff(tx: Tx, handoff: typeof taskHandoffs.$inferSelect) {
  if (handoff.tombstoneState === "source_deleted") throw new HandoffRefusal("source_unavailable");
  if (handoff.tombstoneState === "target_deleted") throw new HandoffRefusal("target_deleted");
  return authorizeHandoffUse(tx, {
    accountId: handoff.accountId,
    sourceProjectId: handoff.sourceProjectIdentity,
    sourceTaskId: handoff.sourceTaskIdentity,
    targetProjectId: handoff.targetProjectIdentity,
    principalUserId: handoff.principalUserId,
  });
}

/** Batch projections prelock all edges/members before any projection locks its source task. */
export async function prelockSourceHandoffAuthorities(tx: Tx, sourceTaskId: string) {
  const rows = await tx
    .select()
    .from(taskHandoffs)
    .where(
      or(eq(taskHandoffs.sourceTaskId, sourceTaskId), eq(taskHandoffs.targetTaskId, sourceTaskId)),
    )
    .orderBy(asc(taskHandoffs.id));
  for (const handoff of rows) {
    try {
      await lockRecordedHandoffAuthority(tx, handoff);
    } catch (error) {
      if (!(error instanceof HandoffRefusal)) throw error;
      // Denied projections are redacted individually, not omitted from the artifact list.
    }
  }
}

/** Artifact storage is only a pointer. Resolve the target afresh, or return a content-free projection. */
export async function projectHandoffArtifact<
  T extends {
    title: string;
    taskId: string;
    type?: string;
    refData: Readonly<Record<string, import("@/lib/json-value").JsonValue>>;
  },
>(db: AppDb | Tx, artifact: T, viewerUserId?: string): Promise<T> {
  artifact = memoryArtifactReferences(artifact);
  if (typeof artifact.refData.child_admission_id === "string")
    return projectLinkedChildArtifact(db, artifact);
  const handoffId = artifact.refData.handoff_id;
  if (typeof handoffId !== "string") return artifact;
  if ("$client" in db)
    return db.transaction((tx) => projectHandoffArtifact(tx, artifact, viewerUserId));
  const project = async (tx: Tx): Promise<T> => {
    const [handoff] = await tx
      .select()
      .from(taskHandoffs)
      .where(
        and(
          eq(taskHandoffs.id, handoffId),
          artifact.refData.handoff_direction === "source"
            ? eq(taskHandoffs.targetTaskId, artifact.taskId)
            : eq(taskHandoffs.sourceTaskId, artifact.taskId),
        ),
      )
      .limit(1);
    if (handoff) {
      try {
        const authority = await authorizeRecordedHandoff(tx, handoff);
        const reverse = artifact.refData.handoff_direction === "source";
        return {
          ...artifact,
          ...(reverse ? { title: `Source: ${authority.source.title}` } : {}),
          refData: {
            ...(reverse ? { handoff_direction: "source" } : {}),
            handoff_id: handoff.id,
            target_task_id: reverse ? handoff.sourceTaskIdentity : handoff.targetTaskIdentity,
            target_project_id: reverse
              ? handoff.sourceProjectIdentity
              : handoff.targetProjectIdentity,
          },
        };
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
      }
    }
    return {
      ...artifact,
      title: "Development task unavailable",
      refData: { handoff_id: handoffId },
    };
  };
  return project(db);
}

interface JournalHandoffTargets {
  handoffs: (typeof taskHandoffs.$inferSelect)[];
  unavailable: boolean;
}

/** Capture argument identity before executing a tool; later slug ownership cannot rebind its journal. */
export async function captureMcpTaskReferences(
  db: AppDb,
  accountId: string,
  input: ReferenceCaptureInput,
  context?: ReferenceCaptureContext,
  memo: ReferenceCaptureMemo = referenceCaptureMemo(),
) {
  const { refs } = handoffJournalReferences({ type: "McpToolCall", tool: "", args: input.args });
  const linkedBindings = await captureLinkedChildBindings(db, accountId, input, context, memo);
  if (!refs.length) return linkedBindings;
  const bindings = [];
  for (const ref of refs) {
    const owner = await memoizedRefOwner(db, ref, accountId, memo);
    if (!owner) continue; // Project-shared resources retain their independent authority.
    bindings.push({
      projectSlug: ref.projectSlug,
      taskNumber: ref.kind === "task" || ref.kind === "todo" ? ref.taskNumber : owner.taskNumber,
      taskDbId: owner.taskId,
      ...(ref.kind === "task" ? {} : { ref: ref.canonicalRef }),
    });
  }
  return [...bindings, ...linkedBindings];
}

type McpTaskReferenceBinding = Awaited<ReturnType<typeof captureMcpTaskReferences>>[number];

/** One journal binding per task identity; admission ids from repeated captures are unioned. */
export function mergeMcpTaskReferences(
  ...captures: readonly (readonly McpTaskReferenceBinding[])[]
): McpTaskReferenceBinding[] {
  const merged = new Map<string, McpTaskReferenceBinding>();
  for (const binding of captures.flat()) {
    const key = JSON.stringify([
      binding.projectSlug,
      binding.taskNumber,
      binding.taskDbId,
      binding.ref ?? null,
    ]);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, binding);
      continue;
    }
    const ids = [
      ...new Set([
        ...("childAdmissionIds" in existing ? existing.childAdmissionIds : []),
        ...("childAdmissionIds" in binding ? binding.childAdmissionIds : []),
      ]),
    ];
    if (ids.length) merged.set(key, { ...existing, childAdmissionIds: ids });
  }
  return [...merged.values()];
}

/** Resolve journal references in the journal owner's account, never by an unscoped project slug. */
async function journalHandoffs(
  db: AppDb | Tx,
  rows: (typeof events.$inferSelect)[],
  /** The rows' owner tasks with their accounts, already read in this transaction. */
  knownOwners: readonly { taskId: string; accountId: string }[],
) {
  const references = rows
    .filter((row) => row.payload.type === "McpToolCall")
    .map((row) => ({ row, ...handoffJournalReferences(row.payload) }));
  const taskIds = [...new Set(references.flatMap((entry) => entry.taskIds))];
  const refs = references.flatMap((entry) => entry.refs);
  const taskRefs = refs.filter((ref) => ref.kind === "task" || ref.kind === "todo");
  if (!taskIds.length && !refs.length) return new Map<string, JournalHandoffTargets>();
  const unboundRefs = references.flatMap(({ row, refs }) => {
    const bindings = row.payload.type === "McpToolCall" ? row.payload.taskRefBindings : undefined;
    return refs.filter(
      (ref) =>
        !bindings?.some(
          (bound) =>
            bound.ref === ref.canonicalRef ||
            (!bound.ref &&
              (ref.kind === "task" || ref.kind === "todo") &&
              bound.projectSlug === ref.projectSlug &&
              bound.taskNumber === ref.taskNumber),
        ),
    );
  });
  const ownerTaskIdsForRows = [...new Set(rows.map((row) => row.taskId))];
  const owners = knownOwners.filter((owner) => ownerTaskIdsForRows.includes(owner.taskId));
  const accounts = new Map(owners.map((owner) => [owner.taskId, owner.accountId]));
  const ownerRefs = new Map<string, Awaited<ReturnType<typeof resolveCanonicalRefTaskOwner>>>();
  for (const accountId of new Set(accounts.values())) {
    for (const ref of unboundRefs) {
      if (ref.kind === "task" || ref.kind === "todo") continue;
      const key = `${accountId}:${ref.canonicalRef}`;
      if (!ownerRefs.has(key))
        ownerRefs.set(key, await resolveCanonicalRefTaskOwner(db, ref, accountId));
    }
  }
  const ownerTaskIds = [
    ...new Set([...ownerRefs.values()].flatMap((owner) => (owner?.taskId ? [owner.taskId] : []))),
  ];
  taskIds.push(...ownerTaskIds);
  const derivedRefs = unboundRefs.filter((ref) => ref.kind !== "task" && ref.kind !== "todo");
  const ownerProjects = derivedRefs.length
    ? await db
        .select({ id: projects.id, slug: projects.slug, accountId: projects.accountId })
        .from(projects)
        .where(
          and(
            inArray(projects.accountId, [...new Set(accounts.values())]),
            inArray(projects.slug, [...new Set(derivedRefs.map((ref) => ref.projectSlug))]),
          ),
        )
    : [];
  const targets =
    taskIds.length || unboundRefs.length
      ? await db
          .select({ handoff: taskHandoffs })
          .from(taskHandoffs)
          .where(
            and(
              inArray(taskHandoffs.accountId, [...new Set(accounts.values())]),
              or(
                taskIds.length ? inArray(taskHandoffs.targetTaskIdentity, taskIds) : undefined,
                ...unboundRefs.map((ref) =>
                  and(
                    ref.kind === "task" || ref.kind === "todo"
                      ? eq(taskHandoffs.targetNumber, ref.taskNumber)
                      : undefined,
                    sql`EXISTS (SELECT 1 FROM jsonb_array_elements(${taskHandoffs.targetLabelHistory}) AS label
              WHERE label->>'projectId' = ${taskHandoffs.targetProjectIdentity}
                AND label->>'projectSlug' = ${ref.projectSlug})`,
                  ),
                ),
              ),
            ),
          )
      : [];
  const liveTasks =
    taskIds.length || taskRefs.length
      ? await db
          .select({
            id: tasks.id,
            number: tasks.number,
            projectSlug: projects.slug,
            accountId: projects.accountId,
            createdAt: tasks.createdAt,
          })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              inArray(projects.accountId, [...new Set(accounts.values())]),
              or(
                taskIds.length ? inArray(tasks.id, taskIds) : undefined,
                ...taskRefs.map((ref) =>
                  and(eq(tasks.number, ref.taskNumber), eq(projects.slug, ref.projectSlug)),
                ),
              ),
            ),
          )
      : [];
  return new Map(
    references.map((entry) => {
      const accountId = accounts.get(entry.row.taskId);
      const at = entry.row.createdAt.getTime();
      const scopedTargets = targets.filter(
        ({ handoff }) => handoff.accountId === accountId && handoff.createdAt.getTime() <= at,
      );
      const scopedTasks = liveTasks.filter(
        (task) => task.accountId === accountId && task.createdAt.getTime() <= at,
      );
      const matchesLabel = (handoff: (typeof targets)[number]["handoff"], projectSlug: string) =>
        handoff.targetLabelHistory?.some(
          (label) =>
            label.projectId === handoff.targetProjectIdentity &&
            label.projectSlug === projectSlug &&
            Date.parse(label.validFrom) <= at &&
            (label.validUntil === null || at < Date.parse(label.validUntil)),
        ) ?? false;
      const matchesRef = ({ handoff }: (typeof targets)[number], ref: (typeof refs)[number]) =>
        (ref.kind === "task" || ref.kind === "todo") &&
        ref.taskNumber === handoff.targetNumber &&
        matchesLabel(handoff, ref.projectSlug);
      const resolvedRefs = entry.refs.map((ref) => {
        const payload = entry.row.payload;
        const binding =
          payload.type === "McpToolCall"
            ? payload.taskRefBindings?.find(
                (bound) =>
                  bound.ref === ref.canonicalRef ||
                  (!bound.ref &&
                    (ref.kind === "task" || ref.kind === "todo") &&
                    bound.projectSlug === ref.projectSlug &&
                    bound.taskNumber === ref.taskNumber),
              )
            : undefined;
        if (binding)
          return {
            task: scopedTasks.find((task) => task.id === binding.taskDbId),
            targets: scopedTargets.filter(
              (target) => target.handoff.targetTaskIdentity === binding.taskDbId,
            ),
          };
        if (ref.kind !== "task" && ref.kind !== "todo") {
          const owner = ownerRefs.get(`${accountId}:${ref.canonicalRef}`);
          const currentProjectId =
            owner?.projectId ??
            ownerProjects.find(
              (project) => project.accountId === accountId && project.slug === ref.projectSlug,
            )?.id;
          // Historical label ownership cannot be transferred by a later project rename.
          if (
            scopedTargets.some(
              ({ handoff }) =>
                handoff.targetProjectIdentity !== currentProjectId &&
                matchesLabel(handoff, ref.projectSlug),
            )
          )
            return { task: undefined, targets: [], shared: false };
          const task =
            owner?.createdAt && owner.createdAt.getTime() <= at
              ? scopedTasks.find((task) => task.id === owner.taskId)
              : undefined;
          const exactTargets = scopedTargets.filter(
            (target) => target.handoff.targetTaskIdentity === owner?.taskId,
          );
          const historical = exactTargets.filter(
            ({ handoff }) =>
              handoff.targetProjectIdentity === owner?.projectId &&
              matchesLabel(handoff, ref.projectSlug),
          );
          return {
            task: exactTargets.length ? undefined : task,
            targets: historical,
            shared: owner === null,
          };
        }
        // Result metadata is independent evidence, never a replacement for an argument identity.
        const historical = scopedTargets.filter((target) => matchesRef(target, ref));
        return {
          task: historical.length
            ? undefined
            : scopedTasks.find(
                (task) => task.number === ref.taskNumber && task.projectSlug === ref.projectSlug,
              ),
          targets: historical,
        };
      });
      const referencedHandoffs = new Set(
        resolvedRefs.flatMap(({ targets }) => targets.map(({ handoff }) => handoff.id)),
      );
      return [
        entry.row.id,
        {
          handoffs: scopedTargets
            .filter(
              (target) =>
                entry.taskIds.includes(target.handoff.targetTaskIdentity) ||
                referencedHandoffs.has(target.handoff.id),
            )
            .map(({ handoff }) => handoff),
          // A missing/deleted identity is not a grant, including a renamed project whose live label is gone.
          unavailable:
            entry.taskIds.some(
              (id) =>
                !scopedTargets.some(({ handoff }) => handoff.targetTaskIdentity === id) &&
                !scopedTasks.some((task) => task.id === id),
            ) ||
            resolvedRefs.some(
              (resolved) =>
                !resolved.task &&
                !resolved.targets.length &&
                !("shared" in resolved && resolved.shared),
            ),
        },
      ];
    }),
  );
}

/** Retained handoff transcript rows are history, not a current content grant. */
export async function projectHandoffEvents(
  db: AppDb | Tx,
  rows: (typeof events.$inferSelect)[],
  viewerUserId?: string,
  deliver?: (tx: Tx, rows: (typeof events.$inferSelect)[]) => Promise<void>,
): Promise<(typeof events.$inferSelect)[]> {
  const candidates = rows.filter(isHandoffTranscriptEvent);
  if (!candidates.length) {
    if (deliver) {
      if ("$client" in db) await db.transaction((tx) => deliver(tx, rows));
      else await deliver(db, rows);
    }
    return rows;
  }
  const sourceTaskId = candidates[0]?.taskId;
  if (!sourceTaskId) return rows;
  if ("$client" in db) {
    return db.transaction((tx) => projectHandoffEvents(tx, rows, viewerUserId, deliver));
  }
  const project = async (tx: Tx) => {
    const linked = await prepareLinkedChildEventProjection(tx, rows, viewerUserId);
    const legacyCandidates = candidates.filter(
      (row) => linkedChildAdmissionIdForEvent(row) === null,
    );
    const journals = await journalHandoffs(tx, legacyCandidates, linked.owners);
    const identities = new Map<string, string[]>();
    const unavailable = new Set<string>();
    for (const row of legacyCandidates) {
      if (row.payload.type === "McpToolCall") {
        const targets = journals.get(row.id);
        const ids = (targets?.handoffs ?? []).map((handoff) => handoff.id);
        if (targets?.unavailable) unavailable.add(row.id);
        // Unresolved references fail closed. Authorized unrelated task journals keep their payload.
        if (ids.length || targets?.unavailable) identities.set(row.id, ids);
      } else {
        // Source artifacts and returns carry their handoff in the dedupe key.
        const id = row.dedupeKey?.split(
          row.eventType === "ArtifactCreated" ? ":source-event" : ":return:",
        )[0];
        identities.set(row.id, id ? [id] : []);
      }
    }
    const ids = [...new Set([...identities.values()].flat())].sort();
    const journalIds = [
      ...new Set([...journals.values()].flatMap(({ handoffs }) => handoffs.map((row) => row.id))),
    ];
    const handoffs = ids.length
      ? await tx
          .select()
          .from(taskHandoffs)
          .where(
            and(
              inArray(taskHandoffs.id, ids),
              or(
                eq(taskHandoffs.sourceTaskIdentity, sourceTaskId),
                journalIds.length ? inArray(taskHandoffs.id, journalIds) : undefined,
              ),
            ),
          )
          .orderBy(asc(taskHandoffs.sourceTaskIdentity), asc(taskHandoffs.id))
      : [];
    for (const handoff of [...handoffs].sort((a, b) => a.id.localeCompare(b.id))) {
      try {
        await lockRecordedHandoffAuthority(tx, handoff);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
      }
    }
    const allowed = new Set<string>();
    const denied = new Map<string, string>();
    for (const handoff of handoffs) {
      try {
        await authorizeRecordedHandoff(tx, handoff);
        allowed.add(handoff.id);
      } catch (error) {
        if (!(error instanceof HandoffRefusal)) throw error;
        denied.set(handoff.id, error.code);
      }
    }
    const projected = rows.map((row) => {
      if (!identities.has(row.id)) return row;
      const references = identities.get(row.id) ?? [];
      if (
        !unavailable.has(row.id) &&
        references.length &&
        references.every((id) => allowed.has(id))
      ) {
        if (row.payload.type === "ArtifactCreated" && references.length === 1) {
          const handoff = handoffs.find((candidate) => candidate.id === references[0]);
          if (handoff)
            return {
              ...row,
              payload: {
                ...row.payload,
                title: handoff.targetTitle,
                taskDbId: handoff.targetTaskIdentity,
                targetProjectId: handoff.targetProjectIdentity,
              },
            };
        }
        return row;
      }
      const id = unavailable.has(row.id) ? undefined : references.find((id) => !allowed.has(id));
      return {
        ...row,
        eventType: "SystemInput" as const,
        payload: {
          type: "SystemInput" as const,
          kind: "task_notice" as const,
          text:
            (row.payload.type === "McpToolCall" && typeof id !== "string") ||
            (typeof id === "string" && denied.get(id) === "viewer_denied")
              ? "Development task unavailable"
              : typeof id === "string" && denied.get(id) === "project_link_removed"
                ? "Result withheld: project link removed"
                : typeof id === "string" && denied.get(id) === "target_deleted"
                  ? "Result withheld: target deleted"
                  : "Result withheld: execution principal is no longer authorized",
        },
      };
    });
    const visible = await linked.project(projected);
    if (deliver) await deliver(tx, visible);
    return visible;
  };
  return project(db);
}

/** Read structural provenance without taking task, link, or membership locks. */
export async function readLinkedChildStructure(tx: AppDb | Tx, admission: ChildAdmission) {
  if (admission.tombstoneState === "source_deleted") throw new HandoffRefusal("source_unavailable");
  if (admission.tombstoneState === "target_deleted") throw new HandoffRefusal("target_deleted");
  if (
    admission.admissionSource.parentTaskId !== admission.parentTaskIdentity ||
    admission.admissionSource.principalSource.sourceTaskId !== admission.parentTaskIdentity ||
    admission.sourceProjectIdentity === admission.targetProjectIdentity ||
    admission.parentTaskId !== admission.parentTaskIdentity ||
    admission.sourceProjectId !== admission.sourceProjectIdentity
  ) {
    throw new HandoffRefusal("source_unavailable");
  }

  const [source] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, admission.accountId),
        eq(tasks.id, admission.parentTaskIdentity),
        eq(tasks.projectId, admission.sourceProjectIdentity),
      ),
    )
    .limit(1);
  if (
    source?.task.kind !== "collab" ||
    source.task.loopRevisionId !== admission.admissionSource.principalSource.loopRevisionId ||
    (await resolveHandoffAdmission(tx, source.task)) !== admission.principalUserId
  ) {
    throw new HandoffRefusal("source_unavailable");
  }

  const [child] = await tx
    .select({ task: tasks })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, admission.accountId),
        eq(tasks.id, admission.childTaskIdentity),
        eq(tasks.projectId, admission.targetProjectIdentity),
        eq(tasks.parentTaskId, admission.parentTaskIdentity),
        eq(tasks.number, admission.childNumber),
      ),
    )
    .limit(1);
  if (
    !child ||
    admission.childTaskId !== admission.childTaskIdentity ||
    admission.targetProjectId !== admission.targetProjectIdentity
  ) {
    throw new HandoffRefusal("target_deleted");
  }
  return { source: source.task, principalUserId: admission.principalUserId, child: child.task };
}

/** Recheck the exact admission while its relevant task owners are held. */
export async function authorizeLinkedChild(tx: Tx, admission: ChildAdmission) {
  return readLinkedChildStructure(tx, admission);
}
