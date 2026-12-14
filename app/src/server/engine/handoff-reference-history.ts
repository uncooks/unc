import { eq, isNotNull, and, sql } from "drizzle-orm";
import { projects, taskHandoffs, taskChildAdmissions } from "@/server/db/schema";
import type { HandoffTargetLabelInterval } from "@/server/db/json-types";
import { LONG_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import type { Tx } from "@/server/task-state/tx";

async function historyTime(tx: Tx) {
  const result = await tx.execute<{ at: string }>(
    sql`SELECT date_trunc('milliseconds', clock_timestamp())::text AS at`,
  );
  const row = result.rows[0];
  if (!row) throw new Error("Handoff history database clock unavailable");
  return new Date(row.at);
}

export async function initialHandoffTargetLabel(tx: Tx, projectId: string, projectSlug: string) {
  const createdAt = await historyTime(tx);
  const targetLabelHistory: HandoffTargetLabelInterval[] = [
    { projectId, projectSlug, validFrom: createdAt.toISOString(), validUntil: null },
  ];
  return { createdAt, targetLabelHistory };
}

/**
 * Retry only a fresh DB mutation; external work belongs outside this boundary.
 * Exhaustion raises `LockContentionBusyError`.
 */
export async function withHandoffHistoryRetry<T>(run: () => Promise<T>) {
  return withDbRetry(run, {
    extraRetryableCodes: new Set(["55P03"]),
    ...LONG_CONTENTION_RETRY,
  });
}

/** Project identity precedes handoff rows; NOWAIT prevents inverse-owner waits. */
export async function withHandoffProjectLabelWrite<T>(
  tx: Tx,
  projectId: string,
  nextSlug: string | null | undefined,
  write: () => Promise<T>,
  didWrite: (value: T) => boolean,
): Promise<T> {
  if (nextSlug === undefined) return write();
  const [project] = await tx
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("update", { noWait: true });
  if (!project || project.slug === nextSlug) return write();
  const handoffs = await tx
    .select({ id: taskHandoffs.id, history: taskHandoffs.targetLabelHistory })
    .from(taskHandoffs)
    .where(
      and(
        eq(taskHandoffs.targetProjectIdentity, projectId),
        isNotNull(taskHandoffs.targetLabelHistory),
      ),
    )
    .orderBy(taskHandoffs.id)
    .for("update", { noWait: true });
  const admissions = await tx
    .select({ id: taskChildAdmissions.id, history: taskChildAdmissions.targetLabelHistory })
    .from(taskChildAdmissions)
    .where(eq(taskChildAdmissions.targetProjectIdentity, projectId))
    .orderBy(taskChildAdmissions.id)
    .for("update", { noWait: true });
  const value = await write();
  if (!didWrite(value)) return value;
  const at = (await historyTime(tx)).toISOString();
  for (const handoff of [
    ...handoffs.map((row) => ({ ...row, kind: "handoff" as const })),
    ...admissions.map((row) => ({ ...row, kind: "child_admission" as const })),
  ]) {
    const history = handoff.history;
    if (!history) continue;
    const open = history.filter((entry) => entry.validUntil === null);
    if (
      open.length !== 1 ||
      open[0]?.projectId !== projectId ||
      open[0].projectSlug !== project.slug
    )
      throw new Error("Handoff target label history does not match project identity");
    const next = history.map((entry) =>
      entry.validUntil === null ? { ...entry, validUntil: at } : entry,
    );
    if (nextSlug !== null)
      next.push({ projectId, projectSlug: nextSlug, validFrom: at, validUntil: null });
    if (handoff.kind === "handoff") {
      await tx
        .update(taskHandoffs)
        .set({ targetLabelHistory: next })
        .where(eq(taskHandoffs.id, handoff.id));
    } else {
      await tx
        .update(taskChildAdmissions)
        .set({ targetLabelHistory: next })
        .where(eq(taskChildAdmissions.id, handoff.id));
    }
  }
  return value;
}
