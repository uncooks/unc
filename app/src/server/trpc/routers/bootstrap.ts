import { assertKbsKeyReady } from "@/server/kbs/key-pending";
import { withRuntimeMutationRetry } from "../runtime-mutation-retry";
import { emailEnabled } from "@/server/email";
import { lockRuntimeAdministrator } from "@/server/runtime/management";
import {
  deleteLockedRuntimes,
  lockRuntimeDeletion,
  publishRuntimeDeletion,
} from "@/server/runtime/delete-runtimes";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { runtimeAuthorityGates } from "@/server/db/schema";
import { count, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import { z } from "zod";
import { runtimes, runtimeSignalReceiptRetention, users } from "@/server/db/schema";
import { publicProcedure, protectedProcedure, router } from "@/server/trpc/init";
import { lockOnboarding, readOnboarding, writeOnboarding } from "@/server/onboarding/progress";
import {
  onboardingDraftPatchSchema,
  onboardingDraftSchema,
  onboardingSourcesSchema,
} from "@/lib/onboarding";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { publishForRuntime } from "@/server/engine/user-signals";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";

class OnboardingRuntimeChanged extends Error {}

export const bootstrapRouter = router({
  status: publicProcedure.query(async ({ ctx }) => {
    const [row] = await ctx.db.select({ n: count() }).from(users);
    return {
      isFirstRun: row?.n === 0,
      progress: await readOnboarding(ctx.db, ctx.session?.user.id),
      /** Onboarding signup ends at a verification email instead of a session. */
      emailVerification: emailEnabled(),
    };
  }),
  save: protectedProcedure
    .input(
      z
        .object({
          revision: z.number().int().nonnegative(),
          step: z.enum(["runtime", "connect", "git", "project"]).optional(),
          sources: onboardingSourcesSchema
            .refine(
              (sources) => Object.values(sources).filter(Boolean).length <= 1,
              "Choose at most one repository source",
            )
            .optional(),
          draft: onboardingDraftPatchSchema.optional(),
          complete: z.boolean().optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      ctx.db.transaction(async (tx) => {
        const row = await lockOnboarding(tx, ctx.session.user.id, input.revision);
        const transitions: Record<string, string[]> = {
          organization: [],
          runtime: ["git"],
          connect: ["git", "runtime"],
          git: ["project", "runtime", "connect"],
          project: ["git", "connect", "runtime"],
        };
        const allowed = transitions[row.step] ?? [];
        if (input.step && input.step !== row.step && !allowed.includes(input.step))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Setup is at the ${row.step} step and cannot go to ${input.step} (allowed: ${allowed.length > 0 ? allowed.join(", ") : "none"})`,
          });
        if (input.step === "runtime" && row.runtimeId)
          throw new TRPCError({ code: "BAD_REQUEST", message: "A runtime is already saved" });
        if (row.step === "git" && input.step === "connect" && !row.runtimeId)
          throw new TRPCError({ code: "BAD_REQUEST", message: "No runtime is saved" });
        if (input.complete && row.step !== "project")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Finishing setup needs the project step; setup is at the ${row.step} step`,
          });
        if (input.sources && row.step !== "git")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Sources can only be saved at the git step; setup is at the ${row.step} step`,
          });
        if (input.draft && row.step !== "project" && row.step !== "git")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `The project draft can only be saved at the git or project step; setup is at the ${row.step} step`,
          });
        return writeOnboarding(tx, {
          step: input.step === "connect" && !row.runtimeId ? "runtime" : (input.step ?? row.step),
          ...(input.sources ? { sources: input.sources } : {}),
          ...(input.draft
            ? { draft: onboardingDraftSchema.parse({ ...row.draft, ...input.draft }) }
            : {}),
          ...(input.complete ? { completedAt: new Date() } : {}),
        });
      }),
    ),
  replaceOnboardingRuntime: protectedProcedure
    .input(z.object({ revision: z.number().int().nonnegative() }).strict())
    .mutation(async ({ ctx, input }) => {
      const apiKey = `rt_${ulid()}`;
      const id = ulid();
      const userId = ctx.session.user.id;
      const replace = async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const discovered = await readOnboarding(ctx.db, userId);
          const publication = captureValidationEntityPublication(ctx.db);
          try {
            return await ctx.db.transaction(async (tx) => {
              const locked = await lockRuntimeDeletion(
                tx,
                discovered?.runtimeId ? [discovered.runtimeId] : [],
              );
              if (discovered?.accountId)
                await lockRuntimeAdministrator(tx, discovered.accountId, userId);
              const progress = await lockOnboarding(
                tx,
                userId,
                input.revision,
                undefined,
                "connect",
              );
              if (
                !discovered ||
                progress.runtimeId !== discovered.runtimeId ||
                progress.accountId !== discovered.accountId
              )
                throw new OnboardingRuntimeChanged();
              if (!progress.runtimeId || !progress.accountId)
                throw new TRPCError({ code: "CONFLICT", message: "No runtime to replace" });
              if (!locked.runtimes.some((row) => row.id === progress.runtimeId))
                throw new TRPCError({ code: "CONFLICT", message: "The runtime no longer exists" });
              const [old] = await tx
                .select()
                .from(runtimes)
                .where(eq(runtimes.id, progress.runtimeId));
              if (!old || old.connectedAt)
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "The runtime has already connected or no longer exists",
                });
              const accountId = progress.accountId;
              if (
                old.accountId !== accountId ||
                (old.assigneeUserId !== null && old.assigneeUserId !== userId)
              )
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "The runtime does not belong to this onboarding setup",
                });
              await lockAccountKeyGenerations(tx, accountId);
              await assertKbsKeyReady(tx, accountId);
              const deleted = await deleteLockedRuntimes(tx, locked, publication);
              await tx.insert(runtimes).values({
                id,
                apiKeyHash: hashApiKey(apiKey),
                name: old.name,
                accountId,
                assigneeUserId: userId,
                status: "disconnected",
                availableAdapters: [],
              });
              await tx.insert(runtimeAuthorityGates).values({ runtimeId: id });
              await tx
                .insert(runtimeSignalReceiptRetention)
                .values({ runtimeId: id, completedCount: 0 });
              const next = await writeOnboarding(tx, { runtimeId: id });
              return {
                publication,
                deleted,
                created: {
                  id,
                  apiKey,
                  name: old.name,
                  kind: "dedicated" as const,
                  assigneeUserId: userId,
                  progress: next,
                  accountId,
                },
              };
            });
          } catch (error) {
            if (!(error instanceof OnboardingRuntimeChanged)) throw error;
          }
        }
        throw new TRPCError({ code: "CONFLICT", message: "This runtime cannot be replaced" });
      };
      const { created, deleted, publication } = await withRuntimeMutationRetry(replace);
      await publication.publish();
      await publishRuntimeDeletion(ctx.db, deleted);
      await publishForRuntime(ctx.db, id);
      return created;
    }),
});
