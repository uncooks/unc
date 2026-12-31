import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import type { AppDb } from "@/server/db/client";
import {
  integrationChangeEvents,
  projectGitRemotes,
  projectHookReconciles,
} from "@/server/db/schema";
import { runHeldRemoteHookPassesForE2e } from "@/server/git/remote-automation";
import {
  heldRemoteHookProjectsForE2e,
  setRemoteHookHoldForE2e,
} from "@/server/git/remote-hook-e2e-hold";
import { changedRemotes } from "@/server/integrations/change-events";
import { assertAdminOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure } from "@/server/trpc/init";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

const id = z.string().min(1);
const owner = { accountId: id, projectId: id };
const access = {
  ...owner,
  integrationId: id,
  lifecycleRevision: z.number().int().nonnegative(),
  accessRevision: z.number().int().nonnegative(),
};

async function assertFixtureProject(
  db: AppDb,
  userId: string,
  input: { accountId: string; projectId: string },
) {
  if (!e2eFixturesEnabled()) throw new TRPCError({ code: "FORBIDDEN" });
  await assertAdminOfAccount(db, userId, input.accountId);
  const project = await getProjectForUser(db, userId, input.projectId);
  if (project.accountId !== input.accountId) throw new TRPCError({ code: "NOT_FOUND" });
}

function unexpected(message: string): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

export const remoteHookE2eProcedures = {
  setRemoteHookHold: protectedProcedure
    .input(z.strictObject({ ...owner, hold: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      await assertFixtureProject(ctx.db, ctx.session.user.id, input);
      setRemoteHookHoldForE2e(input.projectId, input.hold);
      return { hold: input.hold };
    }),
  patHookCheckpoint: protectedProcedure
    .input(
      z.strictObject({
        ...access,
        targets: z
          .array(
            z.strictObject({
              remoteId: id,
              previousGeneration: z.number().int().nonnegative().optional(),
            }),
          )
          .min(1)
          .max(8),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertFixtureProject(ctx.db, ctx.session.user.id, input);
      if (!heldRemoteHookProjectsForE2e().includes(input.projectId))
        unexpected("Missing hook hold");
      const { accountId, projectId, integrationId, lifecycleRevision, accessRevision, targets } =
        input;
      const remoteIds = targets.map(({ remoteId }) => remoteId);
      const settling = targets[0]?.previousGeneration !== undefined;
      if (
        targets.some(({ previousGeneration }) => (previousGeneration !== undefined) !== settling)
      ) {
        unexpected("All attachment demands must have the same checkpoint stage");
      }

      const events = await ctx.db
        .select()
        .from(integrationChangeEvents)
        .where(
          and(
            eq(integrationChangeEvents.accountId, accountId),
            eq(integrationChangeEvents.integrationId, integrationId),
            eq(integrationChangeEvents.provider, "git_pat"),
          ),
        )
        .orderBy(asc(integrationChangeEvents.id));
      const event = events.at(-1);
      if (event?.lifecycleRevision !== lifecycleRevision || event.accessRevision !== accessRevision)
        unexpected("PAT revision is not the latest event");
      if (events.some(({ consumedAt }) => consumedAt === null)) return null;

      const demands = await ctx.db
        .select({
          remoteId: projectGitRemotes.id,
          demandGeneration:
            sql<number>`coalesce(${projectHookReconciles.demandGeneration}, 0)`.mapWith(Number),
        })
        .from(projectGitRemotes)
        .leftJoin(projectHookReconciles, eq(projectGitRemotes.id, projectHookReconciles.remoteId))
        .where(
          and(
            eq(projectGitRemotes.accountId, accountId),
            eq(projectGitRemotes.projectId, projectId),
            eq(projectGitRemotes.state, "attached"),
            inArray(projectGitRemotes.id, remoteIds),
          ),
        );
      if (demands.length !== remoteIds.length) unexpected("Unexpected fixture attachments");
      if (!settling) return demands;

      const affected = changedRemotes(event.kind);
      if (
        affected?.length !== remoteIds.length ||
        !affected.every((remoteId) => remoteIds.includes(remoteId))
      )
        unexpected("Access change did not affect the expected attachments");
      if (
        demands.some(
          ({ remoteId, demandGeneration }) =>
            targets.find((target) => target.remoteId === remoteId)?.previousGeneration !==
            demandGeneration - 1,
        )
      )
        unexpected("Access change did not arm exactly one generation for each attachment");

      const receipts = await runHeldRemoteHookPassesForE2e(ctx.db, { projectId, demands });
      if (receipts.length !== demands.length)
        unexpected("Expected hook demands could not be claimed");
      return receipts;
    }),
};
