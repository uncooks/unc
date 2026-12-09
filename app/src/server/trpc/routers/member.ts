import {
  deleteLockedRuntimes,
  lockRuntimeDeletion,
  publishRuntimeDeletion,
} from "@/server/runtime/delete-runtimes";
import { enclosedValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { parentFirstTaskOrder } from "@/server/task-state/task-batch-locks";
import { withRuntimeMutationRetry } from "../runtime-mutation-retry";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import {
  appendCanvasAccessDemand,
  discoverSlackCanvasMembershipWithdrawal,
} from "@/server/integrations/slack/canvas-lifecycle";
import { settleOwnedHandoffReturns } from "@/server/engine/handoff-return";
import { handoffRevocationDemand } from "@/server/engine/handoff-return-inputs";
import {
  collectNotificationPublicationKeys,
  resolveUserAccountNotifications,
  withNotificationPublicationTransaction,
} from "@/server/notifications/notifications";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { repointSessionsAfterMembershipRemoval } from "@/server/auth/active-organization";
import { z } from "zod";
import {
  members,
  tasks,
  taskHandoffs,
  runtimes,
  uiMembershipInvalidations,
  users,
  userApiTokens,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { assertAdminOfAccount, assertMemberOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { deliverLocalMembershipInvalidation } from "@/server/ui/membership-invalidation";
import { lockCanvasTasksInTransaction } from "@/server/integrations/slack/canvas-lock";
import {
  productionTaskEntityMutationBoundary,
  publishRuntimeChangedToAccounts,
  publishNoticesToConnectedMembers,
  publishProjectListChanged,
} from "@/server/engine/user-signals";
import type { Tx } from "@/server/task-state/tx";

class MembershipPrelockChanged extends Error {}

const settableRoleSchema = z.enum(["admin", "member"]);

export const memberRouter = router({
  /**
   * List members of an org. Membership-only. Ordered by role precedence
   * (owner → admin → member) then `createdAt`. Plain `ORDER BY role`
   * would alphabetize incorrectly (admin < member < owner).
   */
  list: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertMemberOfAccount(ctx.db, userId, input.accountId);

      const rows = await ctx.db
        .select({
          memberId: members.id,
          userId: users.id,
          name: users.name,
          email: users.email,
          image: users.image,
          role: members.role,
          createdAt: members.createdAt,
        })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(eq(members.organizationId, input.accountId))
        .orderBy(
          sql`(CASE ${members.role} WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END)`,
          asc(members.createdAt),
        );
      return rows;
    }),

  /**
   * Set a member's role. Admin-or-owner gate. Cannot change a member whose
   * current role is `owner` (separate ownership-transfer flow, out of scope).
   */
  setRole: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        memberId: z.string().min(1),
        role: settableRoleSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const actorId = ctx.session.user.id;
      await assertAdminOfAccount(ctx.db, actorId, input.accountId);

      const [target] = await ctx.db
        .select({ id: members.id, role: members.role, userId: members.userId })
        .from(members)
        .where(and(eq(members.id, input.memberId), eq(members.organizationId, input.accountId)))
        .limit(1);
      if (!target) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Member ${input.memberId} not found in this organization`,
        });
      }
      if (target.role === "owner") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Member ${target.id} is the organization owner; the owner's role cannot be changed`,
        });
      }

      if (target.role === input.role) {
        return { memberId: target.id, role: input.role };
      }

      await ctx.db.update(members).set({ role: input.role }).where(eq(members.id, target.id));
      await publishProjectListChanged(ctx.db, input.accountId);
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);

      return { memberId: target.id, role: input.role };
    }),

  /**
   * Remove a member. Admin-or-owner gate. Cannot remove yourself (no
   * self-leave path here) or the org owner.
   */
  remove: protectedProcedure
    .input(z.object({ accountId: z.string().min(1), memberId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const actorId = ctx.session.user.id;
      await assertAdminOfAccount(ctx.db, actorId, input.accountId);

      const [target] = await ctx.db
        .select({ id: members.id, role: members.role, userId: members.userId })
        .from(members)
        .where(and(eq(members.id, input.memberId), eq(members.organizationId, input.accountId)))
        .limit(1);
      if (!target) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Member ${input.memberId} not found in this organization`,
        });
      }
      if (target.userId === actorId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "You cannot remove yourself from this organization",
        });
      }
      if (target.role === "owner") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Member ${target.id} is the organization owner; the owner cannot be removed`,
        });
      }

      const boundary = productionTaskEntityMutationBoundary(ctx.db);
      const settledTaskIds: string[] = [];
      const revoke = async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          settledTaskIds.length = 0;
          try {
            return await withNotificationPublicationTransaction(ctx.db, async (tx) => {
              const discoveredCanvas = await discoverSlackCanvasMembershipWithdrawal(tx, {
                accountId: input.accountId,
                userId: target.userId,
              });
              const affectedHandoffs = () =>
                tx
                  .select({
                    sourceTaskId: taskHandoffs.sourceTaskId,
                    targetTaskId: taskHandoffs.targetTaskId,
                  })
                  .from(taskHandoffs)
                  .where(
                    and(
                      eq(taskHandoffs.accountId, input.accountId),
                      eq(taskHandoffs.principalUserId, target.userId),
                    ),
                  );
              const discoveredHandoffs = await affectedHandoffs();
              const canvasTasks = new Set([
                ...discoveredCanvas.taskIds,
                ...discoveredHandoffs.flatMap((row) =>
                  [row.sourceTaskId, row.targetTaskId].filter((id): id is string => id !== null),
                ),
              ]);
              // Canvas precedes authority gates for SpawnFailed and MCP mutations.
              await lockCanvasTasksInTransaction(tx, [...canvasTasks]);
              const assignedRuntimes = () =>
                tx
                  .select({ id: runtimes.id })
                  .from(runtimes)
                  .where(
                    and(
                      eq(runtimes.accountId, input.accountId),
                      eq(runtimes.assigneeUserId, target.userId),
                    ),
                  );
              const lockedDeletion = await lockRuntimeDeletion(
                tx,
                (await assignedRuntimes()).map(({ id }) => id),
              );
              // Lock both authorities in id order: two admins can remove each other.
              // Hold the target before locking task owners, as handoff reads lock it FOR SHARE.
              const lockedMemberships = await tx
                .select({ id: members.id, userId: members.userId, role: members.role })
                .from(members)
                .where(
                  and(
                    eq(members.organizationId, input.accountId),
                    or(eq(members.userId, actorId), eq(members.id, target.id)),
                  ),
                )
                .orderBy(asc(members.id))
                .for("update");
              const actingMembership = lockedMemberships.find(({ userId }) => userId === actorId);
              if (actingMembership?.role !== "admin" && actingMembership?.role !== "owner")
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message: "Only organization admins can remove members",
                });
              const lockedMember = lockedMemberships.find(
                ({ id, userId }) => id === target.id && userId === target.userId,
              );
              if (!lockedMember)
                throw new TRPCError({
                  code: "NOT_FOUND",
                  message: `Member ${target.id} was removed from this organization meanwhile`,
                });
              if (lockedMember.role === "owner")
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: `Member ${target.id} became the organization owner meanwhile; the owner cannot be removed`,
                });
              // Creation retains a share lock on the assignee's membership.
              // A runtime committed while this transaction was taking the member
              // lock must be included on a retry, before locking any task owners.
              const deletionIds = new Set(lockedDeletion.runtimes.map(({ id }) => id));
              if ((await assignedRuntimes()).some(({ id }) => !deletionIds.has(id)))
                throw new MembershipPrelockChanged();
              const currentCanvas = await discoverSlackCanvasMembershipWithdrawal(tx, {
                accountId: input.accountId,
                userId: target.userId,
              });
              const canvasAuthorities = new Set(discoveredCanvas.authorityKeys);
              if (currentCanvas.authorityKeys.some((key) => !canvasAuthorities.has(key)))
                throw new MembershipPrelockChanged();
              const handoffs = await affectedHandoffs();
              const candidateTaskIds = [
                ...new Set([
                  ...currentCanvas.taskIds,
                  ...handoffs.flatMap((row) =>
                    [row.sourceTaskId, row.targetTaskId].filter((id): id is string => id !== null),
                  ),
                ]),
              ].sort();
              if (candidateTaskIds.some((taskId) => !canvasTasks.has(taskId)))
                throw new MembershipPrelockChanged();
              // Retained cleanup provenance may name a physically deleted task.
              const ownerTaskIds = [...new Set([...candidateTaskIds, ...lockedDeletion.taskIds])];
              const liveTasks = ownerTaskIds.length
                ? await tx
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(inArray(tasks.id, ownerTaskIds))
                    .orderBy(...parentFirstTaskOrder)
                    .for(TASK_ROW_LOCK)
                : [];
              const lockedTaskIds = liveTasks.map((task) => task.id);
              settledTaskIds.push(...lockedTaskIds);
              const membership = {
                membershipId: target.id,
                accountId: input.accountId,
                userId: target.userId,
              };
              const sources = new Set<TaskEntityDependencySource>([
                "task_channels",
                "artifacts",
                "todos",
                "result_items",
              ]);
              const finishMembershipRemoval = async (ownerTx: Tx) => {
                const deleted = await deleteLockedRuntimes(
                  ownerTx,
                  lockedDeletion,
                  enclosedValidationEntityPublication(sources),
                );
                if (deleted.runtimes.length > 0) {
                  sources.add("tasks");
                  sources.add("agents");
                }
                await appendCanvasAccessDemand(ownerTx, currentCanvas.documentKeys);
                await ownerTx
                  .insert(uiMembershipInvalidations)
                  .values(membership)
                  .onConflictDoNothing({ target: uiMembershipInvalidations.membershipId });
                collectNotificationPublicationKeys(
                  ownerTx,
                  await resolveUserAccountNotifications(ownerTx, target.userId, input.accountId),
                );
                await ownerTx
                  .update(userApiTokens)
                  .set({ revokedAt: dbNow() })
                  .where(
                    and(
                      eq(userApiTokens.accountId, input.accountId),
                      eq(userApiTokens.userId, target.userId),
                      isNull(userApiTokens.revokedAt),
                    ),
                  );
                await ownerTx.delete(members).where(eq(members.id, target.id));
                await repointSessionsAfterMembershipRemoval(ownerTx, {
                  userId: target.userId,
                  organizationId: input.accountId,
                });
                await settleOwnedHandoffReturns(
                  ownerTx,
                  handoffs.flatMap((row) => (row.sourceTaskId ? [row.sourceTaskId] : [])),
                  "principal_ineligible",
                  { accountId: input.accountId, principalUserId: target.userId },
                );
                await ownerTx
                  .update(taskHandoffs)
                  .set(handoffRevocationDemand())
                  .where(
                    and(
                      eq(taskHandoffs.accountId, input.accountId),
                      eq(taskHandoffs.principalUserId, target.userId),
                    ),
                  );
                return { membership, deleted };
              };
              if (lockedTaskIds.length === 0) {
                return { value: await finishMembershipRemoval(tx), installs: [] };
              }
              return boundary.mutateBatchInTransaction(tx, lockedTaskIds, async (ownerTx) => {
                for (const channelId of currentCanvas.channelIds)
                  await closeTaskChannel(ownerTx, channelId, "member_removed");
                return {
                  value: await finishMembershipRemoval(ownerTx),
                  // Channel closure changes the task's available provider actions.
                  targets: lockedTaskIds.map((taskId) => ({
                    taskId,
                    sources: [...sources],
                    committed: true,
                  })),
                };
              });
            });
          } catch (error) {
            if (!(error instanceof MembershipPrelockChanged)) throw error;
          }
        }
        throw new TRPCError({
          code: "CONFLICT",
          message: "Membership changed during removal; retry",
        });
      };
      const revocation = await boundary.settle(withRuntimeMutationRetry(revoke), settledTaskIds);

      await deliverLocalMembershipInvalidation(revocation.membership);
      await publishProjectListChanged(ctx.db, input.accountId);
      await publishNoticesToConnectedMembers(ctx.db, input.accountId);

      if (revocation.deleted.runtimes.length > 0) {
        // The enclosing task boundary already publishes the pin and validation changes.
        await publishRuntimeDeletion(ctx.db, { ...revocation.deleted, pinnedTaskIds: [] });
        await publishRuntimeChangedToAccounts(ctx.db, [input.accountId]);
      }

      return { removed: true as const };
    }),
});
