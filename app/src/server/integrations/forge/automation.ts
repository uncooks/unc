import { runtimeActorEligibleSql } from "@/server/runtime/ownership";
import { runtimePresentation, type RuntimeChoice } from "@/lib/runtime-choice";
import {
  isRuntimeReachableByProject,
  runtimeMatchesTaskOwner,
} from "@/server/engine/runtime-pinning";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  applicableForgeAutomation,
  sameForgeAutomationChoices,
  forgeAutomationChoicesSchema,
  storedForgeAutomationChoicesSchema,
  forgeAutomationSchema,
  type ForgeAutomation,
  type ForgeAutomationChoices,
  type ForgeAutomationFieldErrors,
  ForgeAutomationChoicesError,
} from "@/lib/forge-automation";
import type { AppDb } from "@/server/db/client";
import {
  members,
  projectGitRemotes,
  projects,
  runtimes,
  users,
  workflows,
} from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import { digest } from "@/server/git/legacy-authority";
import {
  lockRemoteCoverage,
  remoteConnections,
  type RemoteRef,
} from "@/server/git/remote-connection";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import type { Tx } from "@/server/task-state/tx";
import { projectRepoSelection } from "@/server/engine/repo";
import { resolveProjectConnections, resolveProjectRepositoryId } from "@/server/git/connection";
import { parseGitLabRepoUrl } from "@/server/git/repo-url";
import { lockWorkflowForKind } from "@/server/engine/workflow-kind";
import {
  assessRuntimeDispatchabilityFor,
  lockRuntimeForRouting,
} from "@/server/engine/runtime-dispatchability";
import { isEligibleUncUser } from "../routing/eligibility";
import { prepareLoopSeed, withRoutingMetadataRetry } from "../routing/metadata-authority";
import { seedLoopsForBinding } from "../routing/loop-seeds";
import { freezeForgeConnection, revalidateForgeConnection } from "./authority";
import {
  adoptForgeLoops,
  discoverForgeLoopAdoptions,
  rebindForgeTaskChannels,
} from "./connection-migration";
import { forgeConnectionKey, forgeHostSchema, type ForgeRemoteAuthority } from "./contracts";
import {
  isForgeRemoteActivated,
  lockForgeRemoteMember,
  lockForgeRemoteTargets,
  prepareForgeRemoteAuthority,
  readForgeRemote,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import { withForgeRemotePublication } from "./remote-publication";

export const connectForgeAutomationInput = forgeAutomationChoicesSchema.extend({
  projectId: z.string().min(1),
  expectedChoices: storedForgeAutomationChoicesSchema.optional(),
  connectionKey: z.string().min(1),
  host: forgeHostSchema,
  repositoryId: z.string().min(1),
});

function refuse(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

export async function currentForgeConnection(db: AppDb | Tx, projectId: string) {
  const [project] = await db
    .select({
      ...projectRepoSelection(),
      forgeAutomation: projects.forgeAutomation,
      forgeAutomationEpoch: projects.forgeAutomationEpoch,
      slug: projects.slug,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project?.repoUrl || !project.gitProvider) return null;
  const [connection] = await resolveProjectConnections(db, [project]);
  const config = connection?.integrationId
    ? { via: "installation" as const, integrationId: connection.integrationId }
    : { via: "pat" as const, projectId };
  return {
    project,
    connection,
    config,
    provider: project.gitProvider,
    host: forgeHostSchema.parse(new URL(project.repoUrl).host),
    repositoryId: await resolveProjectRepositoryId(db, project),
    connectionKey: forgeConnectionKey(project.gitProvider, config),
  };
}
export { applicableForgeAutomation } from "@/lib/forge-automation";

export async function forgeAutomationChoiceErrors(
  db: AppDb | Tx,
  projectId: string,
  choices: ForgeAutomation,
): Promise<ForgeAutomationFieldErrors> {
  const reasons: ForgeAutomationFieldErrors = {};
  const [runtime] = choices.runtimeId
    ? await db.select().from(runtimes).where(eq(runtimes.id, choices.runtimeId)).limit(1)
    : [];
  if (!runtime) reasons.runtime = "Needs a runtime";
  else if (
    !runtimeMatchesTaskOwner(runtime, choices.runAsUserId) ||
    !(await isRuntimeReachableByProject(db, runtime.id, projectId))
  )
    reasons.runtime = dispatchMessage("runtime_ineligible");
  for (const [id, collab, label, field] of [
    [choices.implementWorkflowId, false, "Code workflow", "implementWorkflow"],
    [choices.converseWorkflowId, true, "Conversation workflow", "converseWorkflow"],
  ] as const) {
    const [workflow] = await db.select().from(workflows).where(eq(workflows.id, id)).limit(1);
    if (!workflow || workflow.projectId !== projectId)
      reasons[field] = `${label} is no longer available.`;
    else if (workflow.deletedAt) reasons[field] = `${label} “${workflow.name}” is archived.`;
    else if (
      workflow.isManagerWorkflow ||
      workflow.isGoalWorkflow ||
      workflow.isCollabWorkflow !== collab
    )
      reasons[field] = `${label} “${workflow.name}” has the wrong kind.`;
    else if (runtime) {
      const assessment = await assessRuntimeDispatchabilityFor(db, {
        projectId,
        runtimeId: runtime.id,
        workflowId: workflow.id,
      });
      if (assessment.kind === "blocked")
        if (assessment.reason === "models_unavailable")
          reasons[field] = `${label}: ${dispatchMessage(assessment.reason)}`;
        else reasons.runtime ??= dispatchMessage(assessment.reason);
    }
  }
  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(
          members.organizationId,
          (
            await db
              .select({ accountId: projects.accountId })
              .from(projects)
              .where(eq(projects.id, projectId))
              .limit(1)
          )[0]?.accountId ?? "",
        ),
        eq(members.userId, choices.runAsUserId),
      ),
    )
    .limit(1);
  if (!member) reasons.runAs = "Run as member is no longer in this organization.";
  return reasons;
}
function refuseChoices(fields: ForgeAutomationFieldErrors): never {
  const cause = new ForgeAutomationChoicesError(fields);
  throw new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause });
}
function dispatchMessage(reason: string): string {
  return (
    (
      {
        no_runtime_bound: "Choose a runtime.",
        runtime_ineligible:
          "A dedicated runtime can only run tasks created by its assignee — choose a shared runtime or use Initiator routing.",
        models_unavailable: "This runtime does not support the workflow's models.",
      } as Record<string, string>
    )[reason] ?? reason
  );
}
export async function getForgeAutomationStatus(db: AppDb, projectId: string) {
  const current = await currentForgeConnection(db, projectId);
  if (!current) return null;
  const saved = current.project.forgeAutomation;
  const applicable = applicableForgeAutomation(saved, current);
  const invalidFields =
    applicable && saved ? await forgeAutomationChoiceErrors(db, projectId, saved) : {};
  const invalid = Object.values(invalidFields);
  const workflowRows = await db
    .select({ id: workflows.id, name: workflows.name })
    .from(workflows)
    .where(eq(workflows.projectId, projectId));
  const [runtime] = saved?.runtimeId
    ? await db
        .select({ name: runtimes.name })
        .from(runtimes)
        .where(eq(runtimes.id, saved.runtimeId))
        .limit(1)
    : [];
  const [user] = saved
    ? await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, saved.runAsUserId))
        .limit(1)
    : [];
  return {
    ready: Boolean(current.connection?.ready && current.repositoryId),
    state: applicable
      ? invalid.length
        ? ("invalid" as const)
        : ("configured" as const)
      : saved
        ? ("stale" as const)
        : ("unconfigured" as const),
    connectionKey: current.connectionKey,
    host: current.host,
    repositoryId: current.repositoryId,
    projectSlug: current.project.slug,
    repositoryPath: parseGitLabRepoUrl(current.project.repoUrl ?? "").projectPath,
    connectionLabel: current.connection?.label ?? "No connection",
    invalid,
    invalidFields,
    choices: applicable ? saved : null,
    summary: saved
      ? ({
          runtime: runtime?.name ?? "Needs a runtime",
          codeWorkflow:
            workflowRows.find((row) => row.id === saved.implementWorkflowId)?.name ??
            "Unavailable workflow",
          conversationWorkflow:
            workflowRows.find((row) => row.id === saved.converseWorkflowId)?.name ??
            "Unavailable workflow",
          runAs: user?.name ?? "Unavailable member",
        } satisfies ForgeAutomationRuntimeSummary)
      : null,
  };
}
export async function forgeAutomationOptions(
  db: AppDb | Tx,
  projectId: string,
  accountId: string,
  actorUserId: string,
) {
  const runtimeRows = await db
    .select({
      id: runtimes.id,
      name: runtimes.name,
      assigneeUserId: runtimes.assigneeUserId,
      assignee: { id: users.id, name: users.name, email: users.email },
    })
    .from(runtimes)
    .leftJoin(users, eq(users.id, runtimes.assigneeUserId))
    .where(runtimeActorEligibleSql("runtimes", sql`${accountId}`, sql`${actorUserId}`))
    .orderBy(asc(runtimes.name), asc(runtimes.id));
  const assignees = new Map(
    runtimeRows.flatMap((row) => (row.assignee ? [[row.assignee.id, row.assignee] as const] : [])),
  );
  const runtimeOptions: ForgeAutomationRuntimeOptions = {
    runtimes: runtimeRows.map((row) => ({
      id: row.id,
      name: row.name,
      ...runtimePresentation(row, assignees),
    })),
  };
  return {
    ...runtimeOptions,
    workflows: await db
      .select({
        id: workflows.id,
        name: workflows.name,
        isCollabWorkflow: workflows.isCollabWorkflow,
      })
      .from(workflows)
      .where(
        and(
          eq(workflows.projectId, projectId),
          eq(workflows.isManagerWorkflow, false),
          eq(workflows.isGoalWorkflow, false),
          isNull(workflows.deletedAt),
        ),
      ),
    members: await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(eq(members.organizationId, accountId)),
  };
}

/** Explicit caller owns admin authorization; all choices and seeds commit atomically. */
export async function connectForgeAutomation(
  db: AppDb,
  raw: z.input<typeof connectForgeAutomationInput>,
  actorUserId: string,
) {
  const input = connectForgeAutomationInput.parse(raw);
  return withRoutingMetadataRetry(() =>
    db.transaction(async (tx) => {
      const current = await currentForgeConnection(tx, input.projectId);
      if (!current?.repositoryId || !current.connection?.ready)
        refuse("Set a Git token or grant App access first");
      if (
        input.connectionKey !== current.connectionKey ||
        input.host !== current.host ||
        input.repositoryId !== current.repositoryId
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Repository changed — reopen Configure automation",
        });
      const choiceIds: ForgeAutomationChoices = forgeAutomationChoicesSchema.parse({
        runtimeId: input.runtimeId,
        implementWorkflowId: input.implementWorkflowId,
        converseWorkflowId: input.converseWorkflowId,
        runAsUserId: input.runAsUserId,
      });
      const choices = forgeAutomationSchema.parse({
        ...choiceIds,
        provider: current.provider,
        connectionKey: input.connectionKey,
        host: input.host,
        repositoryId: input.repositoryId,
      });
      const target = {
        projectId: input.projectId,
        createdBy: input.runAsUserId,
        connection: {
          accountId: current.project.accountId,
          provider: current.provider,
          connectionKey: current.connectionKey,
        },
      };
      const migration = {
        projectId: input.projectId,
        provider: current.provider,
        repository: { host: input.host, id: input.repositoryId },
        connectionKey: current.connectionKey,
      };
      const adoptions = await discoverForgeLoopAdoptions(tx, migration);
      // Connect writes the project row below; holding it FOR SHARE until then
      // would let two Connects deadlock on that UPDATE. A rival Connect waits here.
      await prepareLoopSeed(tx, target, {
        projectRowLock: "no key update",
        principals: adoptions.flatMap((adoption) =>
          adoption.runAsUserId ? [adoption.runAsUserId] : [],
        ),
      });
      const fresh = await currentForgeConnection(tx, input.projectId);
      if (!fresh || !applicableForgeAutomation(choices, fresh) || !fresh.connection?.ready)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Repository changed — reopen Configure automation",
        });
      const saved = fresh.project.forgeAutomation;
      if (
        input.expectedChoices &&
        (!saved ||
          !applicableForgeAutomation(saved, fresh) ||
          !sameForgeAutomationChoices(saved, input.expectedChoices))
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "Automation choices changed — reopen Change and try again.",
        });
      const changingChoices = Boolean(
        applicableForgeAutomation(saved, fresh) &&
        saved &&
        !sameForgeAutomationChoices(saved, choices),
      );
      if (changingChoices && !input.expectedChoices)
        refuse(
          "Automation is already configured. Edit individual loops, or reconnect with the saved defaults.",
        );
      const frozen = await freezeForgeConnection(tx, {
        accountId: fresh.project.accountId,
        projectId: input.projectId,
        provider: fresh.provider,
        config: fresh.config,
        repository: {
          host: fresh.host,
          id: input.repositoryId,
          fullPath: parseGitLabRepoUrl(fresh.project.repoUrl ?? "").projectPath,
          url: fresh.project.repoUrl ?? "",
        },
      });
      if (!frozen || !(await revalidateForgeConnection(tx, frozen, input.projectId)))
        refuse("The forge connection is no longer available");
      for (const id of [...new Set([input.implementWorkflowId, input.converseWorkflowId])].sort())
        await lockWorkflowForKind(tx, id, "share");
      const runtime = await lockRuntimeForRouting(tx, {
        runtimeId: input.runtimeId,
        projectId: input.projectId,
        accountId: current.project.accountId,
        actorUserId,
        creatorUserId: input.runAsUserId,
      });
      if (runtime.kind === "blocked") refuseChoices({ runtime: dispatchMessage(runtime.reason) });
      if (
        !(await isEligibleUncUser(tx, {
          accountId: current.project.accountId,
          projectId: input.projectId,
          userId: input.runAsUserId,
        }))
      )
        refuseChoices({ runAs: "Run as member is no longer in this organization." });
      const invalid = await forgeAutomationChoiceErrors(tx, input.projectId, choices);
      if (Object.keys(invalid).length) refuseChoices(invalid);
      await tx
        .update(projects)
        .set({ forgeAutomation: choices, forgeAutomationEpoch: randomUUID() })
        .where(eq(projects.id, input.projectId));
      // One cutover: loops, seeds and open conversations move with the activation itself.
      await adoptForgeLoops(tx, {
        ...migration,
        config: fresh.config,
        createdBy: actorUserId,
        adoptions,
      });
      await seedLoopsForBinding(tx, { ...target, refreshUntouched: changingChoices });
      await rebindForgeTaskChannels(tx, {
        ...migration,
        accountId: current.project.accountId,
        frozen,
      });
      return { configured: true as const };
    }),
  );
}

/** Runtime choices use the acting user's project picker eligibility. */
export interface ForgeAutomationRuntimeOptions {
  runtimes: RuntimeChoice[];
}

export interface ForgeAutomationRuntimeSummary {
  runtime: string;
  codeWorkflow: string;
  conversationWorkflow: string;
  runAs: string;
}

export const remoteForgeAutomationRefInput = z.strictObject({
  accountId: z.string().min(1).max(1024),
  projectId: z.string().min(1).max(1024),
  remoteId: z.string().min(1).max(1024),
});
export const disconnectRemoteForgeAutomationInput = remoteForgeAutomationRefInput.extend({
  expectedEpoch: z.string().min(1).max(1024),
});
export const connectRemoteForgeAutomationInput = disconnectRemoteForgeAutomationInput.extend({
  ...forgeAutomationChoicesSchema.shape,
  expectedAuthorityVersion: z.string().regex(/^[a-f0-9]{64}$/),
  expectedChoices: storedForgeAutomationChoicesSchema.optional(),
});

export function remoteForgeAuthorityVersion(frozen: ForgeRemoteAuthority): string {
  return digest([frozen.anchor, frozen.config, frozen.activationEpoch]);
}

async function requireForgeSettingsMember(tx: Tx, ref: RemoteRef, userId: string, admin = false) {
  if (!(await lockForgeRemoteMember(tx, ref.accountId, userId, admin)))
    throw new TRPCError({ code: "FORBIDDEN" });
}

function remoteForgeChanged(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: "Repository or automation changed. Reload and retry.",
  });
}

/** Staged member-safe projection. No outbound operation or credential witness is exposed. */
export function getRemoteForgeAutomationStatus(db: AppDb, ref: RemoteRef, actorUserId: string) {
  return db.transaction(
    async (tx) => {
      await lockAccountNotDeleting(tx, ref.accountId);
      await requireForgeSettingsMember(tx, ref, actorUserId);
      const row = await readForgeRemote(tx, ref);
      if (!row) throw new TRPCError({ code: "NOT_FOUND" });
      const frozen = await prepareForgeRemoteAuthority(tx, ref);
      const [connection] = await remoteConnections(tx, [ref]);
      const choices = forgeAutomationSchema.safeParse(row.forgeAutomation).data ?? null;
      const applicable = frozen !== null && isForgeRemoteActivated(row, frozen);
      let routingDefault: { savedProjectId: string | null; eligible: boolean } | null = null;
      if (frozen) {
        const { readForgeRepositoryDefaultProject } = await import("../routing/forge-defaults");
        const savedProjectId = await readForgeRepositoryDefaultProject(
          tx,
          {
            accountId: ref.accountId,
            provider: frozen.provider,
            connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
          },
          { origin: row.origin, id: frozen.repository.id },
        );
        const { discoverDestinations } = await import("./remote-ingress");
        routingDefault = {
          savedProjectId,
          eligible:
            !!savedProjectId &&
            (
              await discoverDestinations(
                tx,
                {
                  ...ref,
                  provider: frozen.provider,
                  origin: row.origin,
                  forgeRepoId: frozen.repository.id,
                },
                frozen,
              )
            ).destinations.has(savedProjectId),
        };
      }
      const invalidFields =
        choices && applicable ? await forgeAutomationChoiceErrors(tx, ref.projectId, choices) : {};
      return {
        status: {
          epoch: row.activationEpoch,
          routingDefault,
          authorityVersion: frozen ? remoteForgeAuthorityVersion(frozen) : null,
          ready: frozen !== null,
          state: choices
            ? applicable
              ? Object.keys(invalidFields).length
                ? ("invalid" as const)
                : ("configured" as const)
              : ("suspended" as const)
            : ("unconfigured" as const),
          connectionKey: frozen ? forgeConnectionKey(frozen.provider, frozen.config) : null,
          host: new URL(row.origin).host,
          repositoryId: row.forgeRepoId,
          repositoryPath: parseGitLabRepoUrl(row.repoUrl).projectPath,
          connectionLabel: connection?.label ?? "No connection",
          invalidFields,
          choices,
        },
        options: await forgeAutomationOptions(tx, ref.projectId, ref.accountId, actorUserId),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

function exactAutomationRemote(ref: RemoteRef, epoch: string) {
  return and(
    eq(projectGitRemotes.accountId, ref.accountId),
    eq(projectGitRemotes.projectId, ref.projectId),
    eq(projectGitRemotes.id, ref.remoteId),
    eq(projectGitRemotes.state, "attached"),
    eq(projectGitRemotes.forgeAutomationEpoch, epoch),
  );
}

/** Explicit Connect/Change: save only this activation, in the seed publication transaction. */
export function connectRemoteForgeAutomation(
  db: AppDb,
  raw: z.input<typeof connectRemoteForgeAutomationInput>,
  actorUserId: string,
) {
  const input = connectRemoteForgeAutomationInput.parse(raw);
  const { accountId, projectId, remoteId } = input;
  const ref = { accountId, projectId, remoteId };
  return withRoutingMetadataRetry(() =>
    db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, accountId, {
        sessionGate: () => requireForgeSettingsMember(tx, ref, actorUserId, true),
      });
      const frozen = await prepareForgeRemoteAuthority(tx, ref);
      if (!frozen) remoteForgeChanged();
      if (
        frozen.activationEpoch !== input.expectedEpoch ||
        remoteForgeAuthorityVersion(frozen) !== input.expectedAuthorityVersion
      )
        remoteForgeChanged();
      const connectionKey = forgeConnectionKey(frozen.provider, frozen.config);
      const choices = forgeAutomationSchema.parse({
        runtimeId: input.runtimeId,
        implementWorkflowId: input.implementWorkflowId,
        converseWorkflowId: input.converseWorkflowId,
        runAsUserId: input.runAsUserId,
        provider: frozen.provider,
        connectionKey,
        host: frozen.repository.host,
        repositoryId: frozen.repository.id,
      });
      const target = {
        projectId,
        createdBy: input.runAsUserId,
        connection: { accountId, provider: frozen.provider, connectionKey },
        remoteAuthority: frozen,
      };
      const migration = {
        projectId,
        provider: frozen.provider,
        repository: frozen.repository,
        connectionKey,
        remote: frozen,
      };
      const adoptions = await discoverForgeLoopAdoptions(tx, migration);
      await prepareLoopSeed(tx, target, {
        projectRowLock: "no key update",
        principals: adoptions.flatMap(({ runAsUserId }) => (runAsUserId ? [runAsUserId] : [])),
      });
      const row = await readForgeRemote(tx, ref);
      if (!row || row.activationEpoch !== input.expectedEpoch) remoteForgeChanged();
      const saved = forgeAutomationSchema.safeParse(row.forgeAutomation).data;
      const applicable = isForgeRemoteActivated(row, frozen);
      if (
        input.expectedChoices &&
        (!saved || !sameForgeAutomationChoices(saved, input.expectedChoices))
      )
        remoteForgeChanged();
      const changingChoices = !!saved && !sameForgeAutomationChoices(saved, choices);
      if (applicable && changingChoices && !input.expectedChoices)
        refuse("Automation is already configured. Reopen Change to edit its defaults.");

      for (const id of [...new Set([input.implementWorkflowId, input.converseWorkflowId])].sort())
        await lockWorkflowForKind(tx, id, "share");
      const runtime = await lockRuntimeForRouting(tx, {
        runtimeId: input.runtimeId,
        projectId,
        accountId,
        actorUserId,
        creatorUserId: input.runAsUserId,
      });
      if (runtime.kind === "blocked") refuseChoices({ runtime: dispatchMessage(runtime.reason) });
      const invalid = await forgeAutomationChoiceErrors(tx, projectId, choices);
      if (Object.keys(invalid).length) refuseChoices(invalid);
      if (!(await revalidateForgeRemoteAuthority(tx, frozen, { activation: "epoch" })))
        remoteForgeChanged();

      const unchanged = applicable && !changingChoices;
      const activationEpoch = unchanged ? frozen.activationEpoch : randomUUID();
      if (!unchanged) {
        const [updated] = await tx
          .update(projectGitRemotes)
          .set({
            forgeAutomation: choices,
            forgeAutomationEpoch: activationEpoch,
            updatedAt: dbNow(),
          })
          .where(exactAutomationRemote(ref, input.expectedEpoch))
          .returning({ id: projectGitRemotes.id });
        if (!updated) remoteForgeChanged();
        const { accessChanged } = await import("./machine-access");
        await accessChanged(tx, {
          accountId,
          provider: frozen.provider,
          host: frozen.repository.host,
          forgeRepoId: frozen.repository.id,
        });
      }
      const active = { ...frozen, activationEpoch };
      await withForgeRemotePublication(tx, active, async () => {
        await adoptForgeLoops(tx, {
          ...migration,
          config: active.config,
          createdBy: actorUserId,
          adoptions,
        });
        const seedTarget = {
          ...target,
          remoteAuthority: active,
          refreshUntouched: true,
        };
        await seedLoopsForBinding(tx, seedTarget);
        await rebindForgeTaskChannels(tx, { ...migration, accountId, frozen: active });
      });
      return { configured: true as const, epoch: activationEpoch };
    }),
  );
}

/** Suspended activations disconnect without obtaining or replacing a credential. */
export function disconnectRemoteForgeAutomation(
  db: AppDb,
  raw: z.input<typeof disconnectRemoteForgeAutomationInput>,
  actorUserId: string,
) {
  const input = disconnectRemoteForgeAutomationInput.parse(raw);
  return withRoutingMetadataRetry(() =>
    db.transaction(async (tx) => {
      await lockRemoteCoverage(tx, input.accountId, {
        sessionGate: () => requireForgeSettingsMember(tx, input, actorUserId, true),
      });
      await lockForgeRemoteTargets(tx, [input], { write: true });
      const row = await readForgeRemote(tx, input);
      if (!row || row.activationEpoch !== input.expectedEpoch) remoteForgeChanged();
      if (!row.forgeAutomation) return { disconnected: true as const, epoch: row.activationEpoch };
      const epoch = randomUUID();
      const [updated] = await tx
        .update(projectGitRemotes)
        .set({ forgeAutomation: null, forgeAutomationEpoch: epoch, updatedAt: dbNow() })
        .where(exactAutomationRemote(input, input.expectedEpoch))
        .returning({ id: projectGitRemotes.id });
      if (!updated) remoteForgeChanged();
      return { disconnected: true as const, epoch };
    }),
  );
}
