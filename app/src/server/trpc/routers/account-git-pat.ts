import { z } from "zod";
import { sealedSecretInputSchema } from "@/lib/sealed-secret";
import {
  createGitPat,
  editGitPatRepositories,
  probeGitPat,
  refreshGitPat,
  removeGitPat,
  replaceGitPat,
  setGitPatAccess,
} from "@/server/git/pat-lifecycle";
import { gitPatAccessSchema, gitPatRepoUrlsSchema } from "@/server/git/pat-management-input";
import {
  getAccountGitPat,
  listAccountGitPats,
  listGitPatsForProject,
  previewAccountGitPatImpact,
} from "@/server/git/pat-projections";
import { protectedProcedure, router } from "@/server/trpc/init";

const id = z.string().min(1).max(255);
const revision = z.number().int().min(0).max(2147483647);
const account = z.strictObject({ accountId: id });
const target = account.extend({ integrationId: id });
const baseline = target.extend({ lifecycleRevision: revision, accessRevision: revision });
const unsaved = account.extend({
  gitProvider: z.enum(["github", "gitlab"]),
  repoUrls: gitPatRepoUrlsSchema,
  token: sealedSecretInputSchema,
});

export const accountGitPatRouter = router({
  probe: protectedProcedure
    .input(unsaved)
    .mutation(({ ctx, input }) =>
      probeGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  create: protectedProcedure
    .input(unsaved.extend({ access: gitPatAccessSchema.optional() }))
    .mutation(({ ctx, input }) =>
      createGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  editRepositories: protectedProcedure
    .input(baseline.extend({ repoUrls: gitPatRepoUrlsSchema }))
    .mutation(({ ctx, input }) =>
      editGitPatRepositories(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  refresh: protectedProcedure
    .input(baseline)
    .mutation(({ ctx, input }) =>
      refreshGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  replace: protectedProcedure
    .input(baseline.extend({ token: sealedSecretInputSchema }))
    .mutation(({ ctx, input }) =>
      replaceGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  setAccess: protectedProcedure
    .input(baseline.extend({ access: gitPatAccessSchema }))
    .mutation(({ ctx, input }) =>
      setGitPatAccess(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  remove: protectedProcedure
    .input(baseline)
    .mutation(({ ctx, input }) =>
      removeGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  list: protectedProcedure
    .input(account)
    .query(({ ctx, input }) =>
      listAccountGitPats(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  get: protectedProcedure
    .input(target)
    .query(({ ctx, input }) =>
      getAccountGitPat(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  previewImpact: protectedProcedure
    .input(
      target.extend({
        access: gitPatAccessSchema.optional(),
        repoUrls: gitPatRepoUrlsSchema.optional(),
      }),
    )
    .query(({ ctx, input }) =>
      previewAccountGitPatImpact(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),

  listForProject: protectedProcedure
    .input(z.strictObject({ projectId: id }))
    .query(({ ctx, input }) =>
      listGitPatsForProject(ctx.db, { ...input, actorUserId: ctx.session.user.id }),
    ),
});
