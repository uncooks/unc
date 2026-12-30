import {
  connectRemoteForgeAutomationInput,
  disconnectRemoteForgeAutomationInput,
  remoteForgeAutomationRefInput,
} from "@/server/integrations/forge/automation-input";
import { hasStagedMutation } from "@/server/engine/deletion-work";
import { canRecover, lockRemoteActor, type SetupActor } from "@/server/git/setup-actor";
import { admitSettingsRefresh, refreshSettingsBranchRules } from "@/server/git/remote-branch-rules";
import { saveRemoteDefaultBranch } from "@/server/git/remote-default-branch";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { normalizeBranchName } from "@/lib/git-ref";
import { sealedSecretInputSchema, type SealedSecretInput } from "@/lib/sealed-secret";
import { projectSlugFieldSchema } from "@/lib/slug-regex";
import type { AppDb } from "@/server/db/client";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { projectGitRemotes, PROJECT_DESCRIPTION_MAX } from "@/server/db/schema";
import {
  publishProjectChanged,
  publishProjectListChanged,
  publishLoopChanged,
  publishNoticesToConnectedMembers,
} from "@/server/engine/user-signals";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GitProviderError } from "@/server/git/errors";
import {
  confirmOnboardingPat,
  insertVerifiedPat,
  prepareVerifiedPat,
  onboardingRepository,
} from "@/server/git/pat-lifecycle";
import { requirePatToken } from "@/server/git/pat-verification";
import { probeProjectRepository } from "@/server/git/probe-repository";
import {
  setDefaultProjectRemote,
  retireProjectRemote,
  insertProjectRemote,
} from "@/server/git/project-remotes";
import {
  lockRemoteCoverage,
  remoteConnections,
  type SetupRequest,
} from "@/server/git/remote-connection";
import {
  checkSetupBranch,
  confirmRemoteProbe,
  probeRemote,
  recoverRemoteRepository,
} from "@/server/git/remote-credentials";
import {
  remoteViews,
  orphanedHooks,
  matchingHistory,
  removalBlockers,
  lockRemoteSettings,
  stale,
} from "@/server/git/remote-settings";
import { effectiveGitRepoUrl, repositoryCoordinates } from "@/server/git/repo-url";
import { type RemoteHookRetirementStatus } from "@/server/git/remote-hook-cleanup";
import { remoteLifecycle } from "@/server/git/remote-lifecycle";
import { armRemoteHookReconcile } from "@/server/git/remote-hook-jobs";
import { hookProcedures } from "./remote-hooks";
import type { RemoteRef } from "@/server/git/remote-connection";
import { remoteHookDelivery } from "@/server/git/remote-hook-delivery";

import { eq, and } from "drizzle-orm";

import {
  isForgeRemoteActivated,
  lockForgeRemoteMember,
  prepareForgeRemoteAuthority,
  readForgeRemote,
} from "@/server/integrations/forge/remote-authority";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import { setForgeRepositoryDefaultProject } from "@/server/integrations/routing/forge-defaults";
import { isRuntimeAbsentError } from "@/server/git/runtime-required";
import {
  connectRemoteForgeAutomation,
  disconnectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
  remoteForgeAuthorityVersion,
} from "@/server/integrations/forge/automation";
import { lockOnboarding, writeOnboarding } from "@/server/onboarding/progress";
import type { Tx } from "@/server/task-state/tx";
import { getProjectForAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";
import { setupAccountProject } from "./project";

const id = z.string().min(1);
const url = z
  .string()
  .max(4096)
  .transform((value, ctx) => {
    try {
      const repo = repositoryCoordinates(value);
      if (repo.repoUrl.startsWith("https://")) return repo.repoUrl;
    } catch {
      /* Do not echo a credential-bearing URL. */
    }
    ctx.addIssue({ code: "custom", message: "Enter an HTTPS repository URL." });
    return z.NEVER;
  });
const discovery = z.strictObject({ accountId: id, projectId: id.optional(), repoUrl: url });
const preview = z.strictObject({
  repoUrl: url,
  gitProvider: z.enum(["github", "gitlab"]),
  origin: id,
  forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  defaultBranch: id,
});
const creation = z.strictObject({
  accountId: id,
  slug: projectSlugFieldSchema(),
  description: z.string().max(PROJECT_DESCRIPTION_MAX).optional(),
  memoryEnabled: z.boolean().optional(),
  playbookIds: z.array(z.string().min(1).max(64)).max(20).optional(),
  defaultKinds: z.boolean().optional(),
  preview: preview.optional(),
});
const onboarding = {
  revision: z.number().int().nonnegative(),
  gitToken: sealedSecretInputSchema.optional(),
};
interface FirstRun {
  revision: number;
  step: "git" | "project";
  gitToken?: SealedSecretInput;
}
interface Winner {
  kind: string | null;
  integrationId: string | null;
}

async function guard(
  tx: Tx,
  userId: string,
  accountId: string,
  repoUrl?: string,
  first?: FirstRun,
) {
  await lockRemoteActor(tx, accountId, userId, !!first);
  if (!first) return;
  const { draft, sources } = await lockOnboarding(
    tx,
    userId,
    first.revision,
    accountId,
    first.step,
  );
  if (first.step === "project" && draft.connectRepository !== !!repoUrl) stale();
  if (!repoUrl) {
    if (first.gitToken) stale();
    return;
  }
  if (
    !sources[draft.source] ||
    url.safeParse(draft.repoUrl).data !== repoUrl ||
    (draft.source === "pat") !== !!first.gitToken
  )
    stale();
  if (draft.source !== "pat")
    return {
      kind: draft.source === "github" ? "github_app" : "gitlab_bot",
      integrationId: draft.integrationId,
    };
  return;
}

async function discover(db: AppDb, userId: string, request: SetupRequest) {
  return db.transaction(async (tx) => {
    await lockRemoteActor(tx, request.accountId, userId);
    if (request.projectId) await getProjectForAccount(tx, request.projectId, request.accountId);
    const [view] = await remoteConnections(tx, [request]);
    if (!view) stale();
    return view;
  });
}

function setupError(error: Error): never {
  if (
    error instanceof Error &&
    (isRuntimeAbsentError(error) || error.message === "git_pat_runtime_required")
  )
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "repository_runtime_required" });
  if (error instanceof CoverageChangedError) stale();
  // Contention says nothing about access: the base procedure answers it as busy.
  if (error instanceof LockContentionBusyError) throw error;
  if (error instanceof TRPCError) {
    if (error.code === "PRECONDITION_FAILED")
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    throw error;
  }
  throw new TRPCError({
    code: "BAD_REQUEST",
    message:
      error instanceof GitProviderError && error.errorClass === "git_pat_refresh_required"
        ? "Refresh the account PAT in Integrations before retrying."
        : "Could not verify repository access. Check Integrations and retry.",
  });
}

type Preview = z.infer<typeof preview>;
function compare(actual: Preview, expected?: Preview) {
  if (
    expected &&
    (actual.repoUrl !== expected.repoUrl ||
      actual.gitProvider !== expected.gitProvider ||
      actual.origin !== expected.origin ||
      actual.forgeRepoId !== expected.forgeRepoId ||
      actual.defaultBranch !== expected.defaultBranch)
  )
    stale();
}

async function prepare(
  db: AppDb,
  userId: string,
  request: SetupRequest,
  first?: FirstRun,
  expected?: Preview,
) {
  const { accountId, repoUrl, projectId } = request;
  const repo = repositoryCoordinates(repoUrl);
  const actor: SetupActor = {
    userId,
    onboarding: first ? { revision: first.revision, step: first.step } : undefined,
  };
  const check = async (tx: Tx, winner?: Winner) => {
    const choice = await guard(tx, userId, accountId, repoUrl, first);
    if (projectId) await getProjectForAccount(tx, projectId, accountId);
    if (
      choice &&
      winner &&
      (winner.kind !== choice.kind || winner.integrationId !== choice.integrationId)
    )
      stale();
  };
  try {
    if (first?.gitToken) {
      const admit = () => db.transaction((tx) => check(tx));
      await admit();
      const token = requirePatToken(first.gitToken, repo.origin);
      const probe = await probeProjectRepository(accountId, repoUrl, token.envelope, db, actor);
      const branch = normalizeBranchName(probe.defaultBranch);
      if (!branch.ok || !branch.value || probe.gitProvider !== repo.gitProvider || !probe.repoId)
        stale();
      const witness = await prepareVerifiedPat(
        db,
        {
          accountId,
          actorUserId: userId,
          setupActor: actor,
          gitProvider: repo.gitProvider,
          repoUrls: [repoUrl],
          token,
        },
        admit,
      );
      const identity = onboardingRepository(witness, { ...repo, forgeRepoId: probe.repoId });
      const result = { ...identity, defaultBranch: branch.value };
      await db.transaction(async (tx) => {
        await guard(tx, userId, accountId, repoUrl, first);
        await confirmOnboardingPat(tx, witness);
      });
      compare(result, expected);
      return { preview: result, witness, accountId };
    }
    const connection = await discover(db, userId, request);
    if (!connection.ready)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: connection.problems[0]?.message ?? "Check repository coverage in Integrations.",
      });
    const handle = await probeRemote(
      db,
      request,
      async (tx, winner) => {
        if (winner.kind !== connection.kind || winner.integrationId !== connection.integrationId)
          stale();
        await check(tx, winner);
      },
      actor,
    );
    const result = { ...handle, origin: repo.origin };
    compare(result, expected);
    return { preview: result, handle, request };
  } catch (error) {
    setupError(error as Error);
  }
}

async function confirm(
  tx: Tx,
  prepared: Awaited<ReturnType<typeof prepare>>,
  lock?: () => Promise<void>,
) {
  if (!prepared.handle) {
    await lockRemoteCoverage(tx, prepared.accountId, { sessionGate: lock });
    return prepared.preview;
  }
  try {
    return await confirmRemoteProbe(tx, prepared.request, prepared.handle, lock);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw new TRPCError({
      code: "CONFLICT",
      message: "Repository setup changed. Reload and verify again.",
    });
  }
}

async function create(
  db: AppDb,
  userId: string,
  input: z.infer<typeof creation>,
  first?: FirstRun,
) {
  const { accountId, preview, ...fields } = input;
  const check = async (tx: Tx) => {
    await guard(tx, userId, accountId, preview?.repoUrl, first);
  };
  const prepared = preview
    ? await prepare(
        db,
        userId,
        { accountId, projectId: null, repoUrl: preview.repoUrl },
        first,
        preview,
      )
    : null;
  if (!prepared) await db.transaction(check);
  let confirmed: Preview | undefined;
  let remoteId: string | undefined;
  const projectId = await setupAccountProject(
    db,
    accountId,
    { ...fields, createdBy: userId },
    {
      hasRepository: !!prepared,
      async lock(tx) {
        if (prepared) confirmed = await confirm(tx, prepared, () => check(tx));
        else await check(tx);
      },
      async attach(tx, projectId) {
        if (confirmed)
          remoteId = (
            await insertProjectRemote(tx, { accountId, projectId, ...confirmed, state: "attached" })
          ).id;
      },
      async finish(tx, projectId) {
        if (remoteId) await armRemoteHookReconcile(tx, { accountId, projectId, remoteId });
        if (first) await writeOnboarding(tx, { completedAt: new Date() });
        if (prepared?.witness) {
          if (!remoteId) stale();
          const { integrationId } = await insertVerifiedPat(tx, prepared.witness, {
            actorUserId: userId,
            requireOwner: true,
            access: { mode: "selected_projects", projectIds: [projectId] },
          });
          const [winner] = await remoteConnections(tx, [{ accountId, projectId, remoteId }]);
          // The saved PAT proves setup; a unique native connection takes operational priority.
          if (!winner?.ready || (winner.kind === "pat" && winner.integrationId !== integrationId))
            throw new TRPCError({
              code: "CONFLICT",
              message: "The repository needs one active connection. Check Integrations.",
            });
        } else if (prepared) await confirm(tx, prepared);
      },
    },
  );
  await publishProjectListChanged(db, accountId);
  await publishNoticesToConnectedMembers(db, accountId);
  return { id: projectId, slug: input.slug, accountId };
}

const owner = z.strictObject({ accountId: id, projectId: id });
const edit = owner.extend({ version: id });
const target = edit.extend({ remoteId: id });
async function readViews(db: AppDb, userId: string, accountId: string, projectId?: string) {
  return db.transaction(
    async (tx) => {
      const actor = await lockRemoteActor(tx, accountId, userId);
      return remoteViews(tx, accountId, canRecover(actor.role), projectId);
    },
    { isolationLevel: "repeatable read" },
  );
}

type PendingOwner = (tx: Tx, ref: RemoteRef) => Promise<boolean>;
type RemoteRow = typeof projectGitRemotes.$inferSelect;
type Settings = Awaited<ReturnType<typeof lockRemoteSettings>>;

async function checkWork(
  tx: Tx,
  settings: Settings,
  row: RemoteRow,
  pending: PendingOwner,
  recovering?: boolean,
) {
  const reasons = await removalBlockers(tx, settings, row, recovering);
  if (await pending(tx, { accountId: row.accountId, projectId: row.projectId, remoteId: row.id }))
    reasons.push("Finish pending repository deliveries before removal.");
  return reasons;
}

/** Work on removed rows that must settle before `repo` can be attached again. */
async function checkHistory(
  tx: Tx,
  settings: Settings,
  repo: Parameters<typeof matchingHistory>[1],
  pending: PendingOwner,
  replacing = false,
) {
  const history = matchingHistory(settings.history, repo);
  // Migrated rows share the quarantine exception for closed tasks. Rows a user removed do not.
  const recovery = replacing || history.some((r) => !r.forgeRepoId);
  const reasons = new Set<string>();
  for (const prior of history) {
    const migrated = prior.name === "history-" + prior.id;
    const recovering = !prior.forgeRepoId || (recovery && migrated);
    for (const reason of await checkWork(tx, settings, prior, pending, recovering))
      reasons.add(reason);
  }
  return [...reasons];
}

function refuseWork(reasons: string[]) {
  if (reasons.length)
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: reasons.join(" ") });
}

/** Attach a proven repository. `replaced` is the row this same transaction retired. */
async function attach(
  tx: Tx,
  settings: Settings,
  input: { accountId: string; projectId: string; name?: string },
  proof: Awaited<ReturnType<typeof confirm>>,
  pending: PendingOwner,
  replaced?: RemoteRow,
) {
  const rows = settings.rows.filter((r) => r.id !== replaced?.id);
  const { repoUrlKey } = repositoryCoordinates(proof.repoUrl);
  if (rows.length && !input.name)
    throw new TRPCError({ code: "BAD_REQUEST", message: "Enter a remote name." });
  if (
    rows.some(
      (r) =>
        r.name === input.name ||
        r.repoUrlKey === repoUrlKey ||
        (r.origin === proof.origin &&
          r.gitProvider === proof.gitProvider &&
          r.forgeRepoId === proof.forgeRepoId),
    )
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "Remote name or repository already in use.",
    });
  refuseWork(await checkHistory(tx, settings, proof, pending, !!replaced));
  return insertProjectRemote(tx, {
    accountId: input.accountId,
    projectId: input.projectId,
    ...proof,
    name: input.name,
    state: "attached",
  });
}

async function retire(
  tx: Tx,
  ref: { accountId: string; projectId: string; remoteId: string },
  row: RemoteRow,
) {
  const { cleanup } = remoteLifecycle();
  const retirement: RemoteHookRetirementStatus =
    row.state === "retiring"
      ? await cleanup.retirementStatus(tx, ref)
      : await cleanup.beginRetirement(tx, ref);
  if (retirement.kind === "settled")
    await retireProjectRemote(tx, { ...ref, id: ref.remoteId }, "retired");
  return retirement;
}

/** The HTTPS clone URL of a quarantined row, or a refusal that names the way out. */
function recoveryUrl(row: RemoteRow) {
  try {
    return repositoryCoordinates(effectiveGitRepoUrl(row.repoUrl)).repoUrl;
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "The saved repository URL cannot be used. Remove it, then add the repository again.",
    });
  }
}

/** The saved branch in a form the provider can check, or a refusal that names the way out. */
function recoveryBranch(row: RemoteRow) {
  const branch = normalizeBranchName(row.defaultBranch);
  if (branch.ok && branch.value) return branch.value;
  throw new TRPCError({
    code: "PRECONDITION_FAILED",
    message:
      "The saved default branch name cannot be used. Remove this repository, then add it again.",
  });
}

/** Replace a quarantined row with a new attachment of the repository its URL proves to be. */
async function verifyQuarantined(
  pending: PendingOwner,
  db: AppDb,
  userId: string,
  input: z.infer<typeof target>,
) {
  const { accountId, projectId, remoteId, version } = input;
  const locked = async (tx: Tx) => {
    const settings = await lockRemoteSettings(tx, input, version);
    const row = settings.rows.find((r) => r.id === remoteId);
    if (row?.state !== "quarantined") stale();
    return { settings, row };
  };
  const saved = await db.transaction(async (tx) => {
    await lockRemoteActor(tx, accountId, userId);
    return (await locked(tx)).row;
  });
  const repoUrl = recoveryUrl(saved);
  const branch = recoveryBranch(saved);
  const prepared = await prepare(db, userId, { accountId, projectId, repoUrl });
  if (!prepared.handle) stale();
  // Settle the branch before the write, so no task can pin a temporary default.
  // Only the provider's own "no such branch" selects its default instead.
  let { defaultBranch } = prepared.preview;
  let missingBranch: string | null = null;
  if (branch !== defaultBranch) {
    const exists = await checkSetupBranch(db, prepared.handle, { userId }, branch).catch(
      setupError,
    );
    if (exists) defaultBranch = branch;
    else missingBranch = branch;
  }
  const attached = await db.transaction(async (tx) => {
    const proof = await confirm(tx, prepared, async () => {
      await lockRemoteActor(tx, accountId, userId);
    });
    const { settings, row } = await locked(tx);
    refuseWork(await checkWork(tx, settings, row, pending));
    if ((await retire(tx, input, row)).kind !== "settled")
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "An earlier webhook operation is still running. Try again shortly.",
      });
    const next = await attach(
      tx,
      settings,
      { accountId, projectId, name: row.name },
      { ...proof, defaultBranch },
      pending,
      row,
    );
    await confirm(tx, prepared);
    await armRemoteHookReconcile(tx, { accountId, projectId, remoteId: next.id });
    return next;
  });
  await publishProjectChanged(db, projectId);
  return { remoteId: attached.id, defaultBranch, missingBranch };
}

async function publishRoutingPeers(
  db: AppDb,
  ref: { accountId: string; projectId: string; remoteId: string },
) {
  const [identity] = await db
    .select({
      origin: projectGitRemotes.origin,
      provider: projectGitRemotes.gitProvider,
      id: projectGitRemotes.forgeRepoId,
    })
    .from(projectGitRemotes)
    .where(
      and(
        eq(projectGitRemotes.id, ref.remoteId),
        eq(projectGitRemotes.accountId, ref.accountId),
        eq(projectGitRemotes.projectId, ref.projectId),
      ),
    );
  const ids = new Set([ref.projectId]);
  if (identity?.id) {
    const peers = await db
      .select({ id: projectGitRemotes.projectId })
      .from(projectGitRemotes)
      .where(
        and(
          eq(projectGitRemotes.accountId, ref.accountId),
          eq(projectGitRemotes.state, "attached"),
          eq(projectGitRemotes.origin, identity.origin),
          eq(projectGitRemotes.gitProvider, identity.provider),
          eq(projectGitRemotes.forgeRepoId, identity.id),
        ),
      );
    for (const peer of peers) ids.add(peer.id);
  }
  for (const id of ids) await publishProjectChanged(db, id);
}

async function change(
  pending: PendingOwner,
  db: AppDb,
  userId: string,
  input: z.infer<typeof target>,
  action: { kind: "default" | "remove" | "preflight" },
) {
  const { accountId, projectId, remoteId, version } = input;
  const result = await db.transaction(async (tx) => {
    const removal = action.kind === "remove" || action.kind === "preflight";
    const lock = async () => {
      if (!removal) await lockRemoteActor(tx, accountId, userId);
      else if (!(await lockForgeRemoteMember(tx, accountId, userId, true)))
        throw new TRPCError({ code: "FORBIDDEN" });
    };
    if (removal) await lockRemoteCoverage(tx, accountId, { sessionGate: lock });
    else await lock();
    const settings = await lockRemoteSettings(tx, input, version);
    const orphan = async () =>
      (
        await orphanedHooks(tx, accountId, [projectId], [...settings.rows, ...settings.history])
      ).remoteIds.has(remoteId);
    if (removal && settings.history.some((r) => r.id === remoteId))
      return { blockers: [], retirement: { kind: "settled" as const, orphan: await orphan() } };
    const row = settings.rows.find((r) => r.id === remoteId);
    if (!row || (row.state !== "attached" && !removal)) stale();
    let retirement: RemoteHookRetirementStatus | null = null;
    const ref = { accountId, projectId, id: remoteId };
    if (action.kind === "default") await setDefaultProjectRemote(tx, ref);
    else {
      const reasons = await checkWork(tx, settings, row, pending);
      // Name every obstacle to adding the repository again while the URL still identifies it.
      if (!row.forgeRepoId)
        for (const reason of await checkHistory(tx, settings, row, pending, true))
          if (!reasons.includes(reason)) reasons.push(reason);
      if (action.kind === "preflight") {
        const status =
          row.state === "retiring"
            ? await remoteLifecycle().cleanup.retirementStatus(tx, input, { resume: false })
            : null;
        return {
          blockers: reasons,
          retirement: status,
        };
      }
      refuseWork(reasons);
      retirement = await retire(tx, input, row);
    }
    return {
      blockers: [],
      retirement:
        retirement?.kind === "settled" ? { ...retirement, orphan: await orphan() } : retirement,
    };
  });
  if (action.kind === "remove") {
    await publishRoutingPeers(db, input);
    await publishNoticesToConnectedMembers(db, accountId);
  }
  if (action.kind === "default") await publishProjectChanged(db, projectId);
  return result;
}

export function createProjectRemotesRouter(pending: PendingOwner) {
  if (typeof pending !== "function") throw new Error("Missing repository work owner");
  return router({
    ...hookProcedures,
    forgeAutomation: protectedProcedure
      .input(remoteForgeAutomationRefInput)
      .query(({ ctx, input }) =>
        getRemoteForgeAutomationStatus(ctx.db, input, ctx.session.user.id),
      ),
    connectForgeAutomation: protectedProcedure
      .input(connectRemoteForgeAutomationInput)
      .mutation(async ({ ctx, input }) => {
        const result = await connectRemoteForgeAutomation(ctx.db, input, ctx.session.user.id);
        await publishLoopChanged(ctx.db, input.projectId);
        await publishRoutingPeers(ctx.db, input);
        return result;
      }),
    disconnectForgeAutomation: protectedProcedure
      .input(disconnectRemoteForgeAutomationInput)
      .mutation(async ({ ctx, input }) => {
        const result = await disconnectRemoteForgeAutomation(ctx.db, input, ctx.session.user.id);
        await publishRoutingPeers(ctx.db, input);
        return result;
      }),
    setForgeRoutingDefault: protectedProcedure
      .input(
        disconnectRemoteForgeAutomationInput.extend({
          expectedAuthorityVersion:
            connectRemoteForgeAutomationInput.shape.expectedAuthorityVersion,
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const { accountId, projectId } = input;
        await ctx.db.transaction(async (tx) => {
          await lockRemoteCoverage(tx, accountId, {
            sessionGate: async () => {
              if (!(await lockForgeRemoteMember(tx, accountId, ctx.session.user.id, true)))
                throw new TRPCError({ code: "FORBIDDEN" });
            },
          });
          const row = await readForgeRemote(tx, input);
          const frozen = await prepareForgeRemoteAuthority(tx, input);
          if (
            !row ||
            !frozen ||
            frozen.activationEpoch !== input.expectedEpoch ||
            remoteForgeAuthorityVersion(frozen) !== input.expectedAuthorityVersion ||
            !isForgeRemoteActivated(row, frozen)
          )
            stale();

          const connection = {
            accountId,
            provider: frozen.provider,
            connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
          };
          await setForgeRepositoryDefaultProject(
            tx,
            connection,
            {
              origin: row.origin,
              id: frozen.repository.id,
            },
            projectId,
            frozen,
          );
        });
        await publishRoutingPeers(ctx.db, input);
        return { updated: true as const };
      }),
    list: protectedProcedure
      .input(z.strictObject({ accountId: id }))
      .query(({ ctx, input }) => readViews(ctx.db, ctx.session.user.id, input.accountId)),
    get: protectedProcedure.input(owner).query(async ({ ctx, input }) => {
      const [view] = await readViews(ctx.db, ctx.session.user.id, input.accountId, input.projectId);
      if (!view) throw new TRPCError({ code: "NOT_FOUND" });
      return view;
    }),
    reverify: protectedProcedure
      .input(owner.extend({ remoteId: id, recoveryVersion: z.string().regex(/^[a-f0-9]{64}$/) }))
      .mutation(async ({ ctx, input }) => {
        const status = await recoverRemoteRepository(ctx.db, {
          ...input,
          actorUserId: ctx.session.user.id,
        }).catch(() => "unresolved" as const);
        switch (status) {
          case "denied":
            throw new TRPCError({ code: "FORBIDDEN", message: "You cannot reverify this remote." });
          case "stale":
            throw new TRPCError({
              code: "CONFLICT",
              message: "This conflict changed. Reload the project before verifying again.",
            });
          case "unresolved":
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "Could not verify the original repository. Check the repository, Integrations and runtime, then reload.",
            });
          case "verified":
            await publishProjectChanged(ctx.db, input.projectId);
            return { status };
        }
      }),
    setDefault: protectedProcedure
      .input(target)
      .mutation(({ ctx, input }) =>
        change(pending, ctx.db, ctx.session.user.id, input, { kind: "default" }),
      ),
    updateBranch: protectedProcedure
      .input(target.extend({ defaultBranch: id.max(256) }))
      .mutation(async ({ ctx, input }) => {
        if (await saveRemoteDefaultBranch(ctx.db, ctx.session.user.id, input))
          await publishProjectChanged(ctx.db, input.projectId);
        return { blockers: [] };
      }),
    verify: protectedProcedure
      .input(target)
      .mutation(({ ctx, input }) => verifyQuarantined(pending, ctx.db, ctx.session.user.id, input)),
    /**
     * Only admission refuses. Branches are saved one by one, so a refresh that
     * ends early answers with what stopped it instead of an error.
     */
    refreshBranchRules: protectedProcedure
      .input(owner.extend({ remoteId: id }))
      .mutation(async ({ ctx, input }) => {
        const admitted = await admitSettingsRefresh(ctx.db, input, ctx.session.user.id).catch(
          setupError,
        );
        try {
          return await refreshSettingsBranchRules(ctx.db, admitted);
        } finally {
          await publishProjectChanged(ctx.db, input.projectId);
        }
      }),
    removalPreflight: protectedProcedure
      .input(target)
      .query(({ ctx, input }) =>
        change(pending, ctx.db, ctx.session.user.id, input, { kind: "preflight" }),
      ),
    remove: protectedProcedure
      .input(target)
      .mutation(({ ctx, input }) =>
        change(pending, ctx.db, ctx.session.user.id, input, { kind: "remove" }),
      ),
    coverage: protectedProcedure
      .input(discovery)
      .query(({ ctx, input }) =>
        discover(ctx.db, ctx.session.user.id, { ...input, projectId: input.projectId ?? null }),
      ),
    probe: protectedProcedure.input(discovery).mutation(
      async ({ ctx, input }) =>
        (
          await prepare(ctx.db, ctx.session.user.id, {
            ...input,
            projectId: input.projectId ?? null,
          })
        ).preview,
    ),
    probeOnboarding: protectedProcedure
      .input(
        z.strictObject({
          accountId: id,
          repoUrl: url,
          ...onboarding,
          step: z.enum(["git", "project"]),
        }),
      )
      .mutation(
        async ({ ctx, input }) =>
          (
            await prepare(
              ctx.db,
              ctx.session.user.id,
              { accountId: input.accountId, repoUrl: input.repoUrl, projectId: null },
              input,
            )
          ).preview,
      ),
    createForAccount: protectedProcedure
      .input(creation)
      .mutation(({ ctx, input }) => create(ctx.db, ctx.session.user.id, input)),
    createOnboarding: protectedProcedure
      .input(creation.extend(onboarding))
      .mutation(({ ctx, input }) => {
        const { revision, gitToken, ...fields } = input;
        return create(ctx.db, ctx.session.user.id, fields, { revision, gitToken, step: "project" });
      }),
    add: protectedProcedure
      .input(
        edit.extend({
          preview,
          name: z
            .string()
            .trim()
            .toLowerCase()
            .regex(/^[a-z0-9][a-z0-9._-]*$/)
            .optional(),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        const { accountId, projectId, name, version, preview } = input;
        const userId = ctx.session.user.id;
        const prepared = await prepare(
          ctx.db,
          userId,
          { accountId, projectId, repoUrl: preview.repoUrl },
          undefined,
          preview,
        );
        const remoteId = await ctx.db.transaction(async (tx) => {
          const proof = await confirm(tx, prepared, async () => {
            await lockRemoteActor(tx, accountId, userId);
          });
          const settings = await lockRemoteSettings(tx, input, version);
          const row = await attach(tx, settings, { accountId, projectId, name }, proof, pending);
          await confirm(tx, prepared);
          await armRemoteHookReconcile(tx, { accountId, projectId, remoteId: row.id });
          return row.id;
        });
        await publishProjectChanged(ctx.db, projectId);
        return { remoteId };
      }),
  });
}
export const hasPendingRepositoryWork: PendingOwner = async (tx, ref) =>
  (await remoteHookDelivery.hasPending(tx, ref)) || hasStagedMutation(tx, ref);

export const projectRemotesRouter = createProjectRemotesRouter(hasPendingRepositoryWork);
