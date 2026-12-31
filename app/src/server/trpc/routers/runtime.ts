import { PROVIDER_HOME_ENV_NAMES } from "@/server/runtime/provider-home-env";
import { maxRecordKeys } from "@/lib/record-key-count";
import {
  effectiveRuntimeMaxAgents,
  MAX_RUNTIME_AGENTS,
  RUNTIME_NAME_MAX_LENGTH,
} from "@/lib/runtime-limits";
import {
  deleteLockedRuntimes,
  lockRuntimeDeletion,
  publishRuntimeDeletion,
} from "@/server/runtime/delete-runtimes";
import {
  runtimeToolchainsView,
  runtimeToolchainsViewProjection,
} from "@/server/runtime/toolchains-install-status";
import {
  RUNTIME_TOOLCHAINS_MAX,
  runtimeToolchainSchema,
  runtimeToolchainVersionSchema,
  type RuntimeToolchain,
} from "@/lib/runtime-toolchains";
import { isRegistryToolName, search as searchMiseRegistry } from "@/server/runtime/mise-registry";
import { resolveConfidentialRuntimeIds } from "@/server/runtime/confidential-runtime";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { runtimeSlotUsageSql } from "@/server/task-state/runtime-capacity";
import { runtimePresentation } from "@/lib/runtime-choice";
import { runtimeActorEligibleSql, runtimeKind } from "@/server/runtime/ownership";
import { lockRuntimeAdministrator, runtimePermissions } from "@/server/runtime/management";
import { assertKbsKeyReady } from "@/server/kbs/key-pending";
import { taskVisibleToUserSql } from "@/server/db/task-visibility";
import { withRuntimeMutationRetry } from "../runtime-mutation-retry";
import { runtimeAuthorityGates } from "@/server/db/schema";
import { onboardingIntentSchema } from "@/lib/onboarding";
import { lockOnboarding, readOnboarding, writeOnboarding } from "@/server/onboarding/progress";
import { selectRuntimeForProviderOp } from "@/server/engine/runtime-pinning";
import { isRuntimeRequiredError } from "@/server/git/runtime-required";
import {
  sealedEnvelopeSchema,
  sealedSecretInputSchema,
  sealSecret,
  type SealedEnvelope,
} from "@/lib/sealed-secret";
import { brokerFor } from "@/server/kbs/key-broker";
import {
  deleteSecrets,
  listEnvelopes,
  listProjection,
  putSealedSecret,
} from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { captureValidationEntityPublication } from "@/server/engine/validation-entity-publication";
import { withNotificationPublicationTransaction } from "@/server/notifications/notifications";
import { and, asc, count, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  agents,
  members,
  projects,
  roles,
  runtimes,
  runtimeToolchains,
  runtimeSignalReceiptRetention,
  users,
  tasks,
} from "@/server/db/schema";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import { isRuntimeConnected, runtimeHasCapability } from "@/server/runtime/connection";
import { authenticateCliCommand, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  OPENCODE_AUTH_CAPABILITY,
  TOOLCHAINS_CAPABILITY,
  opencodeAuthBeginOauthResultSchema,
  opencodeAuthCancelResultSchema,
  opencodeAuthClearWriterResultSchema,
  opencodeAuthListResultSchema,
  opencodeAuthMutationResultSchema,
  opencodeAuthOauthProgressResultSchema,
} from "@/server/runtime/protocol";
import { assertOpencodeAuthReady, dispatchOpencodeAuth } from "@/server/runtime/opencode-auth";
import { assertMemberOfAccount, getProjectForUser } from "@/server/trpc/access";
import { protectedProcedure, requireActiveOrganizationId, router } from "@/server/trpc/init";
import { publishForRuntime, publishRuntimeChangedToAccounts } from "@/server/engine/user-signals";
import { applyRuntimeMaxAgentsInTx } from "@/server/runtime-max-agents";
import { requestIdleParkRescheduleInTx } from "@/server/engine/idle-agent-park";

const runtimeNameSchema = z
  .string()
  .max(RUNTIME_NAME_MAX_LENGTH, `Name must be at most ${RUNTIME_NAME_MAX_LENGTH} characters`)
  .transform((s) => s.trim())
  .pipe(z.string().min(1, "Name is required"));

const providerHomeEnvNames = new Set<string>(PROVIDER_HOME_ENV_NAMES);

const runtimeEnvKeySchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Invalid environment variable name")
  .max(256);
/** An opencode provider id, as its catalog spells them. */
const opencodeProviderIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Invalid opencode provider id");

async function assertCanManageRuntime(
  db: AppDbOrTx,
  userId: string,
  runtimeId: string,
  lock = false,
) {
  const query = db
    .select({
      id: runtimes.id,
      name: runtimes.name,
      maxAgents: runtimes.maxAgents,
      agentIdleTimeoutSeconds: runtimes.agentIdleTimeoutSeconds,
      accountId: runtimes.accountId,
      assigneeUserId: runtimes.assigneeUserId,
    })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  const [runtime] = await (lock ? query.for("no key update") : query);
  if (!runtime) throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
  const membership = db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, runtime.accountId), eq(members.userId, userId)))
    .limit(1);
  const [actor] = await (lock ? membership.for("share") : membership);
  if (!runtimePermissions(actor?.role, runtime.assigneeUserId, userId).manage)
    throw new TRPCError({ code: "FORBIDDEN", message: "You cannot manage this runtime" });
  return runtime;
}

const runtimeToolchainsInputSchema = z.array(runtimeToolchainSchema).max(RUNTIME_TOOLCHAINS_MAX);
const toolchainRowInputSchema = runtimeToolchainSchema.extend({ runtimeId: z.string().min(1) });

function assertRegistrySelection(tool: string): void {
  if (!tool.includes(":") && !isRegistryToolName(tool))
    throw new TRPCError({ code: "BAD_REQUEST", message: "Tool not found in the mise registry" });
}

function duplicateToolchain(): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: "This tool and version are already configured",
  });
}

function toolchainNotFound(): TRPCError {
  return new TRPCError({ code: "NOT_FOUND", message: "Toolchain not found" });
}

async function insertInitialToolchains(
  tx: AppDbOrTx,
  runtimeId: string,
  toolchains: RuntimeToolchain[] = [],
): Promise<void> {
  if (toolchains.length === 0) return;
  const seen = new Set<string>();
  for (const { tool, version } of toolchains) {
    assertRegistrySelection(tool);
    const key = `${tool}\0${version}`;
    if (seen.has(key)) throw duplicateToolchain();
    seen.add(key);
  }
  await tx.insert(runtimeToolchains).values(toolchains.map((row) => ({ runtimeId, ...row })));
}

async function runtimeAuthKey(db: AppDbOrTx, { accountId }: { accountId: string }) {
  const key = await (await brokerFor(db, accountId)).publicKey(accountId);
  return { accountId, kid: key.kid, publicKey: key.publicKey, authority: key.authority };
}

async function assertRuntimeEnvelopeKeys(
  db: AppDbOrTx,
  runtime: { accountId: string },
  values: SealedEnvelope[],
) {
  const key = await runtimeAuthKey(db, runtime);
  const mismatched = values.find((value) => value.kid !== key.kid);
  if (mismatched)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Credential was sealed with key ${mismatched.kid}, but this runtime's organization key is ${key.kid}; re-enter it`,
    });
}

async function readRuntimeList(db: AppDb, userId: string, predicate: SQL, detail = false) {
  const rows = await db
    .select({
      id: runtimes.id,
      name: runtimes.name,
      accountId: runtimes.accountId,
      assigneeUserId: runtimes.assigneeUserId,
      assignee: { id: users.id, name: users.name, email: users.email },
      accountSlug: accounts.slug,
      membershipRole: members.role,
      status: runtimes.status,
      availableAdapters: runtimes.availableAdapters,
      capabilities: runtimes.capabilities,
      ...runtimeToolchainsViewProjection,
      toolchainsFinishedAt: runtimes.toolchainsFinishedAt,
      toolchainsError: runtimes.toolchainsError,
      toolchainsErrorTail: runtimes.toolchainsErrorTail,
      connectedAt: runtimes.connectedAt,
      maxAgents: runtimes.maxAgents,
      agentIdleTimeoutSeconds: runtimes.agentIdleTimeoutSeconds,
      cpuCores: runtimes.cpuCores,
      totalRamBytes: runtimes.totalRamBytes,
      memUsedBytes: runtimes.memUsedBytes,
      memAvailableBytes: runtimes.memAvailableBytes,
      diskUsedBytes: runtimes.diskUsedBytes,
      diskAvailableBytes: runtimes.diskAvailableBytes,
      redactionNeedleCount: runtimes.redactionNeedleCount,
      redactionNeedleBytes: runtimes.redactionNeedleBytes,
      redactionFull: runtimes.redactionFull,
      resourcesSampledAt: runtimes.resourcesSampledAt,
    })
    .from(runtimes)
    .innerJoin(accounts, eq(accounts.id, runtimes.accountId))
    .innerJoin(
      members,
      and(eq(members.organizationId, runtimes.accountId), eq(members.userId, userId)),
    )
    .leftJoin(users, eq(users.id, runtimes.assigneeUserId))
    .where(predicate)
    .orderBy(asc(runtimes.id));

  const visible = rows.map((row) => {
    const permissions = runtimePermissions(row.membershipRole, row.assigneeUserId, userId);
    return { row, permissions, showDetails: permissions.manage || row.assigneeUserId === null };
  });
  const runtimeIds = rows.map(({ id }) => id);
  const detailIds = visible.flatMap(({ row, showDetails }) => (showDetails ? [row.id] : []));
  const [runningCounts, envEntries, toolchains, confidentialIds] = await Promise.all([
    runtimeIds.length === 0
      ? []
      : db
          .select({ runtimeId: agents.runtimeId, n: count() })
          .from(agents)
          .where(and(inArray(agents.runtimeId, runtimeIds), isNotNull(agents.pid)))
          .groupBy(agents.runtimeId),
    Promise.all(
      detailIds.map(async (id) => [id, await listProjection(db, "runtime", id)] as const),
    ),
    !detail || detailIds.length === 0
      ? []
      : db
          .select({
            runtimeId: runtimeToolchains.runtimeId,
            tool: runtimeToolchains.tool,
            version: runtimeToolchains.version,
          })
          .from(runtimeToolchains)
          .where(inArray(runtimeToolchains.runtimeId, detailIds))
          .orderBy(asc(runtimeToolchains.tool), asc(runtimeToolchains.version)),
    detail && runtimeIds.length > 0 ? resolveConfidentialRuntimeIds(runtimeIds) : new Set<string>(),
  ]);
  const runningByRuntime = new Map(runningCounts.map(({ runtimeId, n }) => [runtimeId, n]));
  const envByRuntime = new Map(envEntries);
  const toolchainsByRuntime = new Map<string, RuntimeToolchain[]>();
  for (const { runtimeId, tool, version } of toolchains) {
    const list = toolchainsByRuntime.get(runtimeId) ?? [];
    list.push({ tool, version });
    toolchainsByRuntime.set(runtimeId, list);
  }

  return visible.map(({ row, permissions, showDetails }) => {
    const opencodeAuthAdvertised = row.capabilities.includes(OPENCODE_AUTH_CAPABILITY);
    return {
      id: row.id,
      name: row.name,
      accountId: row.accountId,
      accountSlug: row.accountSlug,
      assigneeUserId: row.assigneeUserId,
      ...runtimePresentation(row, new Map(row.assignee ? [[row.assignee.id, row.assignee]] : [])),
      permissions,
      status: row.status,
      ...runtimeToolchainsView(row),
      availableAdapters: row.availableAdapters,
      connectedAt: row.connectedAt,
      socketConnected: row.socketConnected,
      opencodeAuthAdvertised,
      supportsOpencodeAuth: row.socketConnected && opencodeAuthAdvertised,
      runningAgentCount: runningByRuntime.get(row.id) ?? 0,
      cpuCores: row.cpuCores,
      totalRamBytes: row.totalRamBytes,
      memUsedBytes: row.memUsedBytes,
      memAvailableBytes: row.memAvailableBytes,
      diskUsedBytes: row.diskUsedBytes,
      diskAvailableBytes: row.diskAvailableBytes,
      resourcesSampledAt: row.resourcesSampledAt,
      maxAgents: row.maxAgents,
      agentIdleTimeoutSeconds: row.agentIdleTimeoutSeconds,
      confidential: confidentialIds.has(row.id),
      ...(showDetails
        ? {
            env: (envByRuntime.get(row.id) ?? []).map(({ name, last4 }) => ({ name, last4 })),
            redactionNeedleCount: row.redactionNeedleCount,
            redactionNeedleBytes: row.redactionNeedleBytes,
            redactionFull: row.redactionFull,
            sealingAccountId: row.accountId,
            toolchains: toolchainsByRuntime.get(row.id) ?? [],
            supportsToolchains: row.capabilities.includes(TOOLCHAINS_CAPABILITY),
            toolchainsCapabilityKnown: row.connectedAt !== null,
            toolchainsStartedAt: row.toolchainsStartedAt,
            toolchainsFinishedAt: row.toolchainsFinishedAt,
            toolchainsError: row.toolchainsError,
            toolchainsErrorTail: row.toolchainsErrorTail,
          }
        : {}),
    };
  });
}

const MAX_OPENCODE_AUTH_PROMPTS = 64;

export const runtimeRouter = router({
  searchToolchainRegistry: protectedProcedure
    .input(z.strictObject({ query: z.string().max(256) }))
    .query(({ input }) => searchMiseRegistry(input.query)),

  addToolchain: protectedProcedure
    .input(toolchainRowInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { runtimeId, tool, version } = input;
      await ctx.db.transaction(async (tx) => {
        await assertCanManageRuntime(tx, ctx.session.user.id, runtimeId, true);
        assertRegistrySelection(tool);
        const rows = await tx
          .select({ tool: runtimeToolchains.tool, version: runtimeToolchains.version })
          .from(runtimeToolchains)
          .where(eq(runtimeToolchains.runtimeId, runtimeId));
        if (rows.some((row) => row.tool === tool && row.version === version))
          throw duplicateToolchain();
        if (rows.length >= RUNTIME_TOOLCHAINS_MAX)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `A runtime may have at most ${String(RUNTIME_TOOLCHAINS_MAX)} toolchains`,
          });
        await tx.insert(runtimeToolchains).values(input);
      });
      await publishForRuntime(ctx.db, runtimeId);
    }),

  updateToolchain: protectedProcedure
    .input(toolchainRowInputSchema.extend({ fromVersion: runtimeToolchainVersionSchema }))
    .mutation(async ({ ctx, input }) => {
      const { runtimeId, tool, version, fromVersion } = input;
      await ctx.db.transaction(async (tx) => {
        await assertCanManageRuntime(tx, ctx.session.user.id, runtimeId, true);
        assertRegistrySelection(tool);
        const forTool = and(
          eq(runtimeToolchains.runtimeId, runtimeId),
          eq(runtimeToolchains.tool, tool),
        );
        const rows = await tx
          .select({ version: runtimeToolchains.version })
          .from(runtimeToolchains)
          .where(and(forTool, inArray(runtimeToolchains.version, [fromVersion, version])));
        if (!rows.some((row) => row.version === fromVersion)) throw toolchainNotFound();
        if (rows.some((row) => row.version === version)) throw duplicateToolchain();
        await tx
          .update(runtimeToolchains)
          .set({ version })
          .where(and(forTool, eq(runtimeToolchains.version, fromVersion)));
      });
      await publishForRuntime(ctx.db, runtimeId);
    }),

  removeToolchain: protectedProcedure
    .input(toolchainRowInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { runtimeId, tool, version } = input;
      await ctx.db.transaction(async (tx) => {
        await assertCanManageRuntime(tx, ctx.session.user.id, runtimeId, true);
        const [deleted] = await tx
          .delete(runtimeToolchains)
          .where(
            and(
              eq(runtimeToolchains.runtimeId, runtimeId),
              eq(runtimeToolchains.tool, tool),
              eq(runtimeToolchains.version, version),
            ),
          )
          .returning();
        if (!deleted) throw toolchainNotFound();
      });
      await publishForRuntime(ctx.db, runtimeId);
    }),

  slotUsage: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }).strict())
    .query(async ({ ctx, input }) => {
      const [runtime] = await ctx.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, input.runtimeId))
        .limit(1);
      if (!runtime) throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, runtime.accountId);
      const [usage] = await ctx.db
        .select({ inUse: runtimeSlotUsageSql(input.runtimeId) })
        .from(runtimes)
        .where(eq(runtimes.id, input.runtimeId));
      return {
        inUse: usage?.inUse ?? 0,
        limit: effectiveRuntimeMaxAgents(runtime.maxAgents),
        name: runtime.name,
      };
    }),
  updateSettings: protectedProcedure
    .input(
      z
        .strictObject({
          runtimeId: z.string().min(1),
          name: runtimeNameSchema.optional(),
          maxAgents: z.number().int().min(1).max(MAX_RUNTIME_AGENTS).nullable().optional(),
          agentIdleTimeoutSeconds: z.number().int().min(30).max(86_400).optional(),
        })
        .refine(
          (input) =>
            input.name !== undefined ||
            input.maxAgents !== undefined ||
            input.agentIdleTimeoutSeconds !== undefined,
          "Provide at least one runtime setting",
        ),
    )
    .mutation(async ({ ctx, input }) => {
      const { runtimeId, name, maxAgents, agentIdleTimeoutSeconds } = input;
      const saved = await ctx.db.transaction(async (tx) => {
        const runtime = await assertCanManageRuntime(tx, ctx.session.user.id, runtimeId, true);
        if (name !== undefined)
          await tx.update(runtimes).set({ name }).where(eq(runtimes.id, runtimeId));
        if (maxAgents !== undefined) {
          await applyRuntimeMaxAgentsInTx(tx, runtimeId, maxAgents, agentIdleTimeoutSeconds);
        } else if (
          agentIdleTimeoutSeconds !== undefined &&
          agentIdleTimeoutSeconds !== runtime.agentIdleTimeoutSeconds
        ) {
          await tx
            .update(runtimes)
            .set({ agentIdleTimeoutSeconds })
            .where(eq(runtimes.id, runtimeId));
        }
        if (
          agentIdleTimeoutSeconds !== undefined &&
          agentIdleTimeoutSeconds !== runtime.agentIdleTimeoutSeconds
        )
          await requestIdleParkRescheduleInTx(tx, runtimeId);
        return {
          name: name ?? runtime.name,
          maxAgents: maxAgents === undefined ? runtime.maxAgents : maxAgents,
          agentIdleTimeoutSeconds: agentIdleTimeoutSeconds ?? runtime.agentIdleTimeoutSeconds,
        };
      });
      await publishForRuntime(ctx.db, runtimeId);
      return saved;
    }),
  list: protectedProcedure.query(async ({ ctx }) => {
    const accountId = requireActiveOrganizationId(ctx.session);
    const userId = ctx.session.user.id;
    await assertMemberOfAccount(ctx.db, userId, accountId);
    return readRuntimeList(
      ctx.db,
      userId,
      runtimeActorEligibleSql("runtimes", sql`${accountId}`, sql`${userId}`),
    );
  }),

  listForProject: protectedProcedure
    .input(z.object({ projectId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const project = await getProjectForUser(ctx.db, userId, input.projectId);
      return readRuntimeList(
        ctx.db,
        userId,
        runtimeActorEligibleSql("runtimes", sql`${project.accountId}`, sql`${userId}`),
      );
    }),

  repositoryStatus: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      await assertMemberOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      try {
        await selectRuntimeForProviderOp(ctx.db, input);
        return { connected: true };
      } catch (error) {
        if (error instanceof Error && isRuntimeRequiredError(error)) return { connected: false };
        throw error;
      }
    }),

  listForAccount: protectedProcedure
    .input(z.object({ accountId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      await assertMemberOfAccount(ctx.db, userId, input.accountId);
      return readRuntimeList(ctx.db, userId, eq(runtimes.accountId, input.accountId), true);
    }),

  listDedicatedToMe: protectedProcedure.query(({ ctx }) =>
    readRuntimeList(
      ctx.db,
      ctx.session.user.id,
      eq(runtimes.assigneeUserId, ctx.session.user.id),
      true,
    ),
  ),

  listAgents: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      const rtRows = await ctx.db
        .select()
        .from(runtimes)
        .where(eq(runtimes.id, input.runtimeId))
        .limit(1);
      const rt = rtRows[0];
      if (!rt) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
      }
      const membership = await assertMemberOfAccount(ctx.db, userId, rt.accountId);
      if (
        rt.assigneeUserId !== null &&
        !runtimePermissions(membership.role, rt.assigneeUserId, userId).manage
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You cannot view this runtime's agents",
        });

      const conditions = [
        eq(agents.runtimeId, input.runtimeId),
        eq(projects.accountId, rt.accountId),
        taskVisibleToUserSql(userId),
        sql`EXISTS (
          SELECT 1 FROM ${members}
          WHERE ${members.organizationId} = ${projects.accountId}
            AND ${members.userId} = ${userId}
        )`,
      ];

      return ctx.db
        .select({
          id: agents.id,
          state: agents.state,
          pid: agents.pid,
          branchName: agents.branchName,
          worktreePath: agents.worktreePath,
          createdAt: agents.createdAt,
          roleName: roles.name,
          taskId: tasks.id,
          taskNumber: tasks.number,
          projectName: projects.slug,
        })
        .from(agents)
        .innerJoin(tasks, eq(agents.taskId, tasks.id))
        .innerJoin(projects, eq(tasks.projectId, projects.id))
        .innerJoin(roles, eq(agents.roleId, roles.id))
        .where(and(...conditions))
        .orderBy(asc(agents.id));
    }),

  envSealingKey: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      return runtimeAuthKey(ctx.db, runtime);
    }),

  authSealingKey: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      return runtimeAuthKey(ctx.db, runtime);
    }),

  setEnvVar: protectedProcedure
    .input(
      z.object({
        runtimeId: z.string().min(1),
        key: runtimeEnvKeySchema,
        value: sealedSecretInputSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (providerHomeEnvNames.has(input.key))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Set ${input.key} on the runtime container instead.`,
        });
      const env = await ctx.db.transaction(async (tx) => {
        const runtime = await assertCanManageRuntime(
          tx,
          ctx.session.user.id,
          input.runtimeId,
          true,
        );
        const names = new Set(
          (await listProjection(tx, "runtime", input.runtimeId)).map((row) => row.name),
        );
        names.add(input.key);
        if (names.size > 200)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A runtime may have at most 200 environment variables",
          });
        await putSealedSecret(tx, {
          accountId: runtime.accountId,
          scope: "runtime",
          scopeId: input.runtimeId,
          name: input.key,
          ...input.value,
        });
        return (await listProjection(tx, "runtime", input.runtimeId)).map(({ name, last4 }) => ({
          name,
          last4,
        }));
      });
      await publishForRuntime(ctx.db, input.runtimeId);
      return { env };
    }),

  deleteEnvVar: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1), key: runtimeEnvKeySchema }))
    .mutation(async ({ ctx, input }) => {
      await ctx.db.transaction(async (tx) => {
        await assertCanManageRuntime(tx, ctx.session.user.id, input.runtimeId, true);
        await deleteSecrets(tx, "runtime", input.runtimeId, [input.key]);
      });
      await publishForRuntime(ctx.db, input.runtimeId);
      return { deleted: true };
    }),

  startCodexDeviceAuth: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      const key = await runtimeAuthKey(ctx.db, runtime);
      if (!isRuntimeConnected(input.runtimeId)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: await runtimeUnavailableMessage(
            ctx.db,
            input.runtimeId,
            "Runtime is not connected",
          ),
        });
      }
      await sendRuntimeCommand(
        input.runtimeId,
        authenticateCliCommand("codex", {
          method: await sealSecret(key.publicKey, key.kid, "device_code", {
            purpose: "cli-auth",
            target: "codex",
            label: "credentials.method",
          }),
        }),
      );
      return { started: true };
    }),

  // -------------------------------------------------------------------------
  // opencode credentials
  //
  // The same manage permission gates the UI and all credential operations.
  // -------------------------------------------------------------------------

  opencodeProviders: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "List" },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthListResultSchema,
      );
    }),

  setOpencodeApiKey: protectedProcedure
    .input(
      z.object({
        runtimeId: z.string().min(1),
        provider: opencodeProviderIdSchema,
        key: sealedEnvelopeSchema,
        // The extra prompt fields a login method declares alongside the key.
        metadata: z
          .record(z.string().min(1).max(256), sealedEnvelopeSchema)
          .check(maxRecordKeys(MAX_OPENCODE_AUTH_PROMPTS))
          .default({}),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertRuntimeEnvelopeKeys(ctx.db, runtime, [
        input.key,
        ...Object.values(input.metadata),
      ]);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        {
          op: "SetApiKey",
          provider: input.provider,
          key: input.key,
          metadata: input.metadata,
        },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthMutationResultSchema,
      );
    }),

  opencodeLogout: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1), provider: opencodeProviderIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "Logout", provider: input.provider },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthMutationResultSchema,
      );
    }),

  startOpencodeOauth: protectedProcedure
    .input(
      z.object({
        runtimeId: z.string().min(1),
        provider: opencodeProviderIdSchema,
        method: z.number().int().nonnegative().max(64),
        inputs: z
          .record(z.string().min(1).max(256), sealedEnvelopeSchema)
          .check(maxRecordKeys(MAX_OPENCODE_AUTH_PROMPTS))
          .default({}),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertRuntimeEnvelopeKeys(ctx.db, runtime, Object.values(input.inputs));
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        {
          op: "BeginOauth",
          provider: input.provider,
          method: input.method,
          inputs: input.inputs,
        },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthBeginOauthResultSchema,
      );
    }),

  // A mutation rather than a query: it can complete a login, merge the
  // credential and rewrite the stored model catalog. Polling it is the UI's
  // choice, not its shape.
  pollOpencodeOauth: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1), provider: opencodeProviderIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "PollOauth", provider: input.provider },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthOauthProgressResultSchema,
      );
    }),

  submitOpencodeOauthCode: protectedProcedure
    .input(
      z.object({
        runtimeId: z.string().min(1),
        provider: opencodeProviderIdSchema,
        code: sealedEnvelopeSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertRuntimeEnvelopeKeys(ctx.db, runtime, [input.code]);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "SubmitCode", provider: input.provider, code: input.code },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthOauthProgressResultSchema,
      );
    }),

  cancelOpencodeOauth: protectedProcedure
    .input(z.object({ runtimeId: z.string().min(1), provider: opencodeProviderIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "CancelOauth", provider: input.provider },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthCancelResultSchema,
      );
    }),

  /**
   * Remove one writer-registry entry whose process the runtime cannot verify,
   * so a credential change it blocks can proceed.
   *
   * `entryId` is opaque and only ever a value a blocked result handed out;
   * the runtime resolves it inside its own registry directory and refuses a
   * writer that is verifiably alive. The UI confirms first, naming the
   * runtime and agent.
   */
  clearOpencodeWriter: protectedProcedure
    .input(
      z.object({
        runtimeId: z.string().min(1),
        entryId: z
          .string()
          .min(1)
          .max(256)
          .regex(/^[A-Za-z0-9_-]+$/, "Invalid writer entry id"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const runtime = await assertCanManageRuntime(ctx.db, ctx.session.user.id, input.runtimeId);
      await assertOpencodeAuthReady(ctx.db, input.runtimeId);
      return dispatchOpencodeAuth(
        ctx.db,
        input.runtimeId,
        { op: "ClearWriter", entryId: input.entryId },
        await listEnvelopes(ctx.db, "runtime", runtime.id),
        opencodeAuthClearWriterResultSchema,
      );
    }),

  /**
   * Runtime credential authority for the agent described by a chat status line.
   *
   * Deliberately NOT behind `assertCanManageRuntime`: it has to answer
   * `canManage: false` rather than FORBIDDEN, because the panel's whole job
   * is to decide whether to offer controls. So it is bound to the already
   * authorized task context instead of taking a bare `runtimeId` — project
   * membership first, then the runtime resolved server-side from the agent
   * row. A plain protected query keyed on a client-supplied `runtimeId` would
   * let any signed-in user probe another tenant's runtime for its existence
   * and capability set.
   *
   * Both halves matter. `task.stopAgent` is authorized by project membership
   * while every credential endpoint is behind `assertCanManageRuntime`, so
   * without the manage half a member would be walked through the stop-first
   * flow and hit FORBIDDEN having killed the agent for nothing. The runtime can emit the wrong-key
   * `auth_failure` without the host's OpenCode auth helper being available.
   * The capability half keeps those unavailable controls hidden.
   */
  agentAuthAvailability: protectedProcedure
    .input(
      z.object({
        projectId: z.string().min(1),
        taskId: z.string().min(1),
        agentId: z.number().int().positive(),
      }),
    )
    .query(async ({ ctx, input }) => {
      await getProjectForUser(ctx.db, ctx.session.user.id, input.projectId);
      const rows = await ctx.db
        .select({ runtimeId: agents.runtimeId })
        .from(agents)
        .innerJoin(tasks, eq(agents.taskId, tasks.id))
        .where(
          and(
            eq(agents.id, input.agentId),
            eq(agents.taskId, input.taskId),
            taskVisibleToUserSql(ctx.session.user.id),
            eq(tasks.projectId, input.projectId),
          ),
        )
        .limit(1);
      const runtimeId = rows[0]?.runtimeId ?? null;
      if (!runtimeId) {
        return {
          runtimeId: null,
          runtimeKind: null,
          assigneeName: null,
          sealingAccountId: null,
          canManage: false,
          supportsOpencodeAuth: false,
          envEditable: false,
        };
      }
      const userId = ctx.session.user.id;
      const [runtime] = await ctx.db
        .select({
          accountId: runtimes.accountId,
          assigneeUserId: runtimes.assigneeUserId,
          assigneeName: users.name,
          role: members.role,
        })
        .from(runtimes)
        .innerJoin(
          members,
          and(eq(members.organizationId, runtimes.accountId), eq(members.userId, userId)),
        )
        .leftJoin(users, eq(users.id, runtimes.assigneeUserId))
        .where(eq(runtimes.id, runtimeId))
        .limit(1);
      const canManage = runtime
        ? runtimePermissions(runtime.role, runtime.assigneeUserId, userId).manage
        : false;
      return {
        runtimeId: runtime ? runtimeId : null,
        runtimeKind: runtime ? runtimeKind(runtime) : null,
        assigneeName: runtime?.assigneeName ?? null,
        sealingAccountId: canManage ? (runtime?.accountId ?? null) : null,
        canManage,
        envEditable: canManage,
        supportsOpencodeAuth:
          runtime !== undefined &&
          isRuntimeConnected(runtimeId) &&
          runtimeHasCapability(runtimeId, OPENCODE_AUTH_CAPABILITY),
      };
    }),

  create: protectedProcedure
    .input(
      z
        .strictObject({
          accountId: z.string().min(1).optional(),
          name: runtimeNameSchema,
          assigneeUserId: z.string().min(1).nullable().optional(),
          toolchains: runtimeToolchainsInputSchema.optional(),
          onboarding: onboardingIntentSchema.optional(),
        })
        .refine((input) => input.onboarding !== undefined || input.accountId !== undefined, {
          path: ["accountId"],
          message: "An organization is required",
        }),
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const { onboarding } = input;
      const accountId = onboarding
        ? (await readOnboarding(ctx.db, userId))?.accountId
        : input.accountId;
      if (!accountId)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "No onboarding organization is available",
        });
      if (onboarding && input.accountId !== undefined && input.accountId !== accountId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Runtime organization must match onboarding",
        });
      if (onboarding && input.assigneeUserId !== undefined && input.assigneeUserId !== userId)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Runtime assignee must match the onboarding user",
        });
      const assigneeUserId = onboarding ? userId : (input.assigneeUserId ?? null);
      const id = ulid();
      const apiKey = `rt_${ulid()}`;
      const apiKeyHash = hashApiKey(apiKey);

      await ctx.db.transaction(async (tx) => {
        await lockRuntimeAdministrator(tx, accountId, userId, assigneeUserId);
        if (onboarding) await lockOnboarding(tx, userId, onboarding.revision, accountId, "runtime");
        await lockAccountKeyGenerations(tx, accountId);
        await assertKbsKeyReady(tx, accountId);
        await tx.insert(runtimes).values({
          id,
          accountId,
          assigneeUserId,
          name: input.name,
          apiKeyHash,
          status: "disconnected",
          availableAdapters: [],
        });
        await insertInitialToolchains(tx, id, input.toolchains);
        await tx.insert(runtimeAuthorityGates).values({ runtimeId: id });
        await tx.insert(runtimeSignalReceiptRetention).values({ runtimeId: id, completedCount: 0 });
        if (onboarding) await writeOnboarding(tx, { runtimeId: id, step: "connect" });
      });

      await publishForRuntime(ctx.db, id);
      return {
        id,
        name: input.name,
        accountId,
        assigneeUserId,
        kind: runtimeKind({ assigneeUserId }),
        apiKey,
      };
    }),

  delete: protectedProcedure
    .input(z.strictObject({ id: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const { publication, deleted, accountId } = await withRuntimeMutationRetry(async () => {
        const publication = captureValidationEntityPublication(ctx.db);
        const result = await withNotificationPublicationTransaction(ctx.db, async (tx) => {
          const locked = await lockRuntimeDeletion(tx, [input.id]);
          const accountId = locked.runtimes[0]?.accountId;
          if (!accountId) throw new TRPCError({ code: "NOT_FOUND", message: "Runtime not found" });
          await lockRuntimeAdministrator(tx, accountId, ctx.session.user.id);
          return { accountId, deleted: await deleteLockedRuntimes(tx, locked, publication) };
        });
        return { publication, ...result };
      });
      await publication.publish();
      await publishRuntimeDeletion(ctx.db, deleted);
      await publishRuntimeChangedToAccounts(ctx.db, [accountId]);
    }),
});
