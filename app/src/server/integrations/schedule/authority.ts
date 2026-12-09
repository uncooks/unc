import { assertAccountDeletionAuthorityHeld } from "@/server/db/account-deletion-authority";
import { readNormalWorkProjectOwner } from "@/server/db/normal-work-authority";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  projectSubscriptions,
  projectLoops,
  projectLoopRevisions,
  projects,
  tasks,
  taskStates,
  taskSubscriptions,
  integrationConnectionDefaults,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { AuthorityKindSpec, RoutingSubscription } from "../routing/registry";
import { setConnectionDefaultProject } from "../routing/admission";
import { lockRoutingKeys, releaseRoutingClaim } from "../routing/claims";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import { nextScheduleFire, scheduleConfigSchema } from "./config";

const evidenceSchema = z.strictObject({
  subscriptionId: z.uuid(),
  generation: z.number().int().positive(),
});
export async function readSchedule(tx: Tx, id: string, lock: boolean, skipLocked = false) {
  const [identity] = await tx
    .select({ loopId: projectSubscriptions.loopId })
    .from(projectSubscriptions)
    .where(eq(projectSubscriptions.id, id));
  if (!identity) return null;
  const headQuery = tx
    .select()
    .from(projectLoops)
    .where(and(eq(projectLoops.id, identity.loopId), isNull(projectLoops.deletedAt)));
  const [head] = await (lock ? headQuery.for("share") : headQuery);
  if (!head?.enabled) return null;
  const query = tx
    .select()
    .from(projectSubscriptions)
    .where(
      and(
        eq(projectSubscriptions.id, id),
        eq(projectSubscriptions.provider, "schedule"),
        eq(projectSubscriptions.authorityKind, "schedule"),
        eq(projectSubscriptions.enabled, true),
      ),
    );
  return (
    (await (lock ? query.for("update", skipLocked ? { skipLocked: true } : {}) : query))[0] ?? null
  );
}
async function overlapCheck(tx: Tx, subscription: RoutingSubscription) {
  if (subscription.overlapPolicy !== "skip") return { ok: true } as const;
  const [open] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, tasks.loopRevisionId))
    .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
    .where(
      and(
        eq(tasks.source, "schedule"),
        eq(tasks.projectId, subscription.projectId),
        eq(projectLoopRevisions.loopId, subscription.loopId),
        ne(taskStates.phase, "closed"),
      ),
    )
    .limit(1);
  return open ? { refused: "skipped: prior run open" } : ({ ok: true } as const);
}
async function destinationCheck(
  tx: Tx,
  frozen: import("@/lib/json-value").JsonValue,
  projectId: string,
  lock: boolean,
  accountId?: string,
) {
  const parsed = evidenceSchema.safeParse(frozen);
  if (!parsed.success) return { refused: "schedule_unauthenticated" };
  const subscription = await readSchedule(tx, parsed.data.subscriptionId, lock);
  if (
    !subscription ||
    subscription.projectId !== projectId ||
    (accountId !== undefined && subscription.accountId !== accountId)
  )
    return { refused: "destination_access_revoked" };
  if (subscription.scheduleGeneration !== parsed.data.generation)
    return { refused: "schedule_generation_stale" };
  const query = tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.accountId, subscription.accountId)));
  if (
    !(
      await (lock
        ? readNormalWorkProjectOwner(tx, projectId, async (takeLock) =>
            takeLock ? query.for("share") : query,
          )
        : query)
    )[0]
  )
    return { refused: "destination_access_revoked" };
  return overlapCheck(tx, subscription);
}
export const scheduleAuthority: AuthorityKindSpec = {
  kind: "schedule",
  configSchema: scheduleConfigSchema,
  fenceIdentity: ({ frozen }) => evidenceSchema.parse(frozen).subscriptionId,
  async admit(tx, { occurrence, accountId }) {
    const parsed = evidenceSchema.safeParse(occurrence.authorityEvidence);
    if (!parsed.success || parsed.data.subscriptionId !== occurrence.targetSubscriptionId)
      return { refused: "schedule_unauthenticated" };
    const subscription = await readSchedule(tx, parsed.data.subscriptionId, true);
    if (!subscription || subscription.accountId !== accountId || occurrence.accountId !== accountId)
      return { refused: "connection_inactive" };
    if (
      occurrence.connectionKey !== `subscription:${subscription.id}` ||
      subscription.connectionKey !== occurrence.connectionKey
    )
      return { refused: "connection_user_mismatch" };
    if (subscription.scheduleGeneration !== parsed.data.generation)
      return { refused: "schedule_generation_stale" };
    return { frozen: parsed.data };
  },
  lockForDestination: (tx, input) =>
    destinationCheck(tx, input.frozen, input.projectId, true, input.accountId),
  checkDestinationAccess: (tx, input) =>
    input.accessTarget.kind === "schedule"
      ? destinationCheck(tx, input.accessTarget.frozen, input.projectId, false)
      : Promise.resolve({ refused: "destination_access_revoked" }),
  async validateSubscriptionConfig(tx, input) {
    const config = scheduleConfigSchema.safeParse(input.config);
    if (!config.success) return { refused: "invalid_schedule_config" };
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, input.projectId), eq(projects.accountId, input.accountId)));
    if (!project) return { refused: "connection_unbound" };
    return {
      ok: true,
      normalized: config.data,
      connectionKey: `subscription:${input.subscriptionId}`,
    };
  },
  async onSubscriptionLifecycle(tx, notification) {
    if (notification.event === "connection_change") return;
    const { after } = notification;
    const config = scheduleConfigSchema.parse(after.config);
    if (notification.event === "publish") {
      const [revision] = notification.revisionId
        ? await tx
            .select()
            .from(projectLoopRevisions)
            .where(eq(projectLoopRevisions.id, notification.revisionId))
        : [];
      const reject = (message: string): never => {
        throw new TRPCError({ code: "BAD_REQUEST", message });
      };
      if (!revision)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Schedules require a published loop revision; none was found",
        });
      if (revision.config.action !== "create")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Schedules require a loop that creates tasks; this loop's action is ${revision.config.action}`,
        });
      if (revision.workflowKind !== "regular")
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Schedules require a finishing regular workflow; this loop uses a ${revision.workflowKind ?? "missing"} workflow`,
        });
      if (revision.config.trigger.routingKey) reject("Schedules do not accept a routing key");
      const hasKey = Boolean(revision.config.dedupeKeyTemplate?.trim());
      if (config.overlapPolicy === "follow_up" && !hasKey)
        reject("Follow-up overlap requires a dedupe key");
      if (
        config.overlapPolicy === "follow_up" &&
        (!revision.config.followups.repeats.enabled ||
          !revision.config.followups.repeats.message.trim())
      )
        reject(
          "Follow-up overlap requires Repeats on with a message. Enable Repeats or change overlap.",
        );
      if (config.overlapPolicy !== "follow_up" && hasKey)
        reject("Parallel and skip overlap refuse a dedupe key");
      const readClaims = () =>
        tx
          .select({ claim: taskSubscriptions, profile: projectLoopRevisions.config })
          .from(taskSubscriptions)
          .innerJoin(
            projectLoopRevisions,
            eq(projectLoopRevisions.id, taskSubscriptions.loopRevisionId),
          )
          .where(
            and(
              eq(taskSubscriptions.accountId, after.accountId),
              eq(taskSubscriptions.loopId, revision.loopId),
              eq(taskSubscriptions.triggerProvider, "schedule"),
              eq(taskSubscriptions.triggerConnectionKey, after.connectionKey),
              inArray(taskSubscriptions.keyScope, [
                `loop:${revision.loopId}`,
                `dedupe:loop:${revision.loopId}`,
              ]),
            ),
          );
      const currentKeyTemplate = revision.config.dedupeKeyTemplate;
      const incompatible = ({ profile }: Awaited<ReturnType<typeof readClaims>>[number]) =>
        config.overlapPolicy !== "follow_up" ||
        profile.action !== "create" ||
        profile.dedupeKeyTemplate !== currentKeyTemplate;
      const superseded = (await readClaims()).filter(incompatible);
      await lockRoutingKeys(
        tx,
        superseded.flatMap(({ claim }) => [
          { scope: `loop:${revision.loopId}`, key: claim.key },
          { scope: `dedupe:loop:${revision.loopId}`, key: claim.key },
        ]),
      );
      // Retire both business-key namespaces; superseded provenance cannot reclaim on reopen.
      // Re-read under both key fences to include provenance reconstructed by a racing reopen.
      for (const { claim } of (await readClaims()).filter(incompatible))
        if (claim.closureReason !== "superseded")
          await releaseRoutingClaim(tx, claim.id, "superseded");
    }
    const enabled = after.enabled && !after.deletedAt;
    const now = await dueWorkTime(tx);
    await tx
      .update(projectSubscriptions)
      .set({
        scheduleCron: config.cron,
        scheduleTz: config.timezone,
        overlapPolicy: config.overlapPolicy,
        misfirePolicy: "coalesce",
        scheduleGeneration: sql`coalesce(${projectSubscriptions.scheduleGeneration}, 0) + 1`,
        nextFireAt: enabled ? nextScheduleFire(config.cron, config.timezone, now) : null,
      })
      .where(eq(projectSubscriptions.id, after.id));
    // After commit, the local tick re-reads the earliest cursor at base cadence.
    if (enabled) wakeDueWorkJobs(["integration-schedule-tick"]);
    const connection = {
      accountId: after.accountId,
      provider: "schedule",
      connectionKey: after.connectionKey,
    };
    if (notification.event === "delete")
      await tx
        .delete(integrationConnectionDefaults)
        .where(
          and(
            eq(integrationConnectionDefaults.accountId, after.accountId),
            eq(integrationConnectionDefaults.provider, "schedule"),
            eq(integrationConnectionDefaults.connectionKey, after.connectionKey),
          ),
        );
    else if (notification.event === "disable") {
      const [current] = await tx
        .select({ projectId: integrationConnectionDefaults.defaultProjectId })
        .from(integrationConnectionDefaults)
        .where(
          and(
            eq(integrationConnectionDefaults.accountId, after.accountId),
            eq(integrationConnectionDefaults.provider, "schedule"),
            eq(integrationConnectionDefaults.connectionKey, after.connectionKey),
          ),
        )
        .limit(1);
      // Preserving the exact default is bookkeeping, not a new routing authority.
      if (current?.projectId === after.projectId) return;
      const account = await assertAccountDeletionAuthorityHeld(tx, after.accountId);
      const [project] = await tx
        .select({ deletionStartedAt: projects.canvasDeletionStartedAt, flags: projects.flags })
        .from(projects)
        .where(eq(projects.id, after.projectId))
        .limit(1);
      // Missing/retargeted defaults are optional positive repairs, never a reason to undo withdrawal.
      if (
        account.deletionStartedAt === null &&
        project?.deletionStartedAt === null &&
        !project.flags?.providerReportDeletionToken
      )
        await setConnectionDefaultProject(tx, connection, after.projectId);
    } else await setConnectionDefaultProject(tx, connection, after.projectId);
  },
  redactConfig: (config) => scheduleConfigSchema.parse(config),
  async testMatchAuthority(tx, input) {
    const subscription = await readSchedule(tx, input.subscriptionId, false);
    if (
      !subscription ||
      subscription.accountId !== input.accountId ||
      subscription.projectId !== input.projectId
    )
      return { refused: "connection_inactive" };
    return {
      ok: true,
      accessTarget: {
        kind: "schedule",
        frozen: { subscriptionId: subscription.id, generation: subscription.scheduleGeneration },
      },
    };
  },
};
