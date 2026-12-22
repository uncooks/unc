import { insertChildAdmission } from "@/server/engine/child-admissions";
import { sqlProfileFixture } from "./sql-profile/context";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { defaultProjectRemote, insertProjectRemote } from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { pinnedRepository, readTaskExecutionRepository } from "@/server/git/task-repository";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import { parseSetCookieHeader } from "better-auth/cookies";
import { ulid } from "ulid";
import type { AppAuth } from "@/server/auth/auth";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import { stoppedAtFor } from "@/server/db/lifecycle";
import {
  accounts,
  agents,
  documentKinds,
  members,
  projectSerials,
  projectLinks,
  projects,
  roles,
  sessions,
  taskEffects,
  tasks,
  users,
  workflowRoles,
  workflows,
  type AgentState,
} from "@/server/db/schema";
import { formatProjectWire } from "@/server/ids/wire";
import { formatTaskRef } from "@/lib/unc-ref";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import type { McpTaskState } from "@/lib/task-state/external";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { and, eq, sql } from "drizzle-orm";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { installLegacyTaskStatusPreset } from "./task-state-preset";
import type { AgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import {
  prepareValidatorInstanceForRole,
  type PreparedValidatorInstance,
} from "@/server/engine/goal-validator-instances";
import { normalizeValidatorRoleSlug } from "@/server/engine/validator-selection";
import { seedAccount, seedTestGitPat } from "./secrets";

function applySessionCookie(headers: Headers, response: Response): void {
  const raw = response.headers.get("set-cookie");
  if (!raw) {
    return;
  }
  const parsed = parseSetCookieHeader(raw);
  for (const name of ["__Secure-better-auth.session_token", "better-auth.session_token"]) {
    const token = parsed.get(name)?.value;
    if (token) {
      headers.set("cookie", `${name}=${token}`);
      return;
    }
  }
}

const baseUrl = resolvePublicOrigin;

export const signUpAndCreateOrganization = sqlProfileFixture(
  "signUpAndCreateOrganization",
  signUpAndCreateOrganizationImpl,
);

async function signUpAndCreateOrganizationImpl(opts: {
  auth: AppAuth;
  email: string;
  password: string;
  handle: string;
  organizationHandle: string;
}): Promise<{ headers: Headers; organizationId: string; userId: string }> {
  const headers = new Headers();
  const db = getDb();

  // Public sign-up is closed via Better Auth's `disableSignUp: true`.
  // Tests bypass it by inserting users + credentials directly via manualSignUp,
  // then mint a session through `auth.api.signInEmail` exactly like the gated
  // production routes do.
  const { userId, email } = await manualSignUp(db, {
    email: opts.email,
    password: opts.password,
    handle: opts.handle,
  });

  const signInRes = await opts.auth.api.signInEmail({
    body: { email, password: opts.password },
    asResponse: true,
  });
  if (!signInRes.ok) {
    const body = await signInRes.text();
    throw new Error(`sign-in failed: ${String(signInRes.status)} ${body}`);
  }
  applySessionCookie(headers, signInRes);

  const session = await opts.auth.api.getSession({ headers });
  if (!session) {
    throw new Error("expected session after sign-in");
  }

  const existing = await db
    .select()
    .from(accounts)
    .where(eq(accounts.slug, opts.organizationHandle))
    .limit(1);
  const organizationId = existing[0]?.id ?? crypto.randomUUID();
  if (!existing[0]) {
    await seedAccount(db, {
      id: organizationId,
      slug: opts.organizationHandle,
      createdAt: new Date(),
    });
  }

  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });

  await db
    .update(sessions)
    .set({ activeOrganizationId: organizationId })
    .where(eq(sessions.id, session.session.id));

  return { headers, organizationId, userId };
}

export const signInEmail = sqlProfileFixture("signInEmail", signInEmailImpl);

async function signInEmailImpl(opts: {
  auth: AppAuth;
  email: string;
  password: string;
}): Promise<Headers> {
  const headers = new Headers();
  const root = baseUrl();
  const res = await opts.auth.handler(
    new Request(`${root}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: opts.email,
        password: opts.password,
      }),
    }),
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`sign-in failed: ${String(res.status)} ${body}`);
  }
  applySessionCookie(headers, res);
  return headers;
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Task scaffolding for integration tests                                  */
/* ————————————————————————————————————————————————————————————————————————— */

export interface ScaffoldOpts {
  /**
   * Reuse an existing account instead of creating a fresh one. The account row
   * must already exist (e.g. created by `signUpAndCreateOrganization`). When
   * provided, pass `userId` too (used for the task's `created_by`); no new
   * account/user/member rows are inserted. When omitted, fresh ones are created.
   */
  accountId?: string;
  /** Existing user id for `created_by` when reusing an account (see `accountId`). */
  userId?: string;
  /** Supply runtime IDs to assign to coordinator/worker agents. */
  withRuntime?: { coordinatorRuntimeId: string; workerRuntimeId?: string };
  /** Create a worker agent alongside coordinator (default: true). */
  withWorker?: boolean;
  /** Seed a repository and pin the new task, or false for a project without Git. */
  repository?: TestRepository | false;
  /** Model an existing Git session on the task's original selection. */
  freezeGitExecution?: boolean;
  /** A placeholder agent without a checkout creates no cleanup debt. */
  withoutCheckout?: boolean;
  taskStatus?: LegacyTaskStatus;
  taskNumber?: number;
  taskSlug?: string;
  taskTitle?: string;
  requirePlanApproval?: boolean;
  coordinatorState?: AgentState;
  workerState?: AgentState;
  /** Insert through the column set available before Result authority expansion. */
  legacyResultAuthoritySchema?: boolean;
  /** Leave the lifecycle stream empty for projector and schema foundation tests. */
  withoutLifecycle?: boolean;
}

export interface ScaffoldResult {
  accountId: string;
  userId: string;
  membershipId: string;
  projectId: string;
  projectSlug: string;
  workflowId: string;
  taskId: string;
  taskNumber: number;
  taskTitle: string;
  coordinatorRoleId: string;
  workerRoleId: string;
  coordinator: { id: number; wireName: string };
  worker?: { id: number; wireName: string };
}

export interface TestRepository {
  repoUrl: string;
  forgeRepoId: string;
  defaultBranch?: string;
  name?: string;
}

export const DEFAULT_FIXTURE_REPOSITORY: TestRepository = {
  repoUrl: "https://github.com/o/r",
  forgeRepoId: "123",
  defaultBranch: "main",
};

/** Use exact remote evidence; the caller controls grants and task pinning. */
export function attachFixtureRepository(
  db: AppDbOrTx,
  owner: { accountId: string; projectId: string },
  { repoUrl, forgeRepoId, defaultBranch = "main", name }: TestRepository,
) {
  return db.transaction((tx) =>
    insertProjectRemote(tx, {
      ...owner,
      ...repositoryCoordinates(repoUrl),
      name,
      forgeRepoId,
      defaultBranch,
      state: "attached",
    }),
  );
}

/** Persist an installed receiver for an already pinned attachment. */
export async function seedFixtureRemoteHook(
  db: AppDb,
  ref: { accountId: string; projectId: string; remoteId: string },
  secret: string,
) {
  const { encryptAppSecret } = await import("@/server/app-secrets");
  const { projectGitRemotes } = await import("@/server/db/schema");
  const { WEBHOOK_EVENTS_VERSION } = await import("@/server/git/hook-policy");
  const { randomUUID } = await import("node:crypto");
  const url = `https://unc.test/api/webhooks/${ref.projectId}/${ref.remoteId}`;
  const [installed] = await db
    .update(projectGitRemotes)
    .set({
      webhookId: "17",
      webhookCallbackUrl: url,
      webhookSecret: encryptAppSecret(
        { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: ref.remoteId },
        secret,
      ),
      webhookInstalledGeneration: randomUUID(),
      webhookRegistrarKind: "git_pat",
      webhookIntegrationId: "fixture-pat",
      webhookCredentialWitness: {
        kind: "git_pat",
        integrationId: "fixture-pat",
        lifecycleRevision: 0,
        accessRevision: 0,
        slot: { secretId: "fixture-slot", updatedAt: new Date().toISOString(), kid: "fixture-kid" },
      },
      webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
    })
    .where(
      and(
        eq(projectGitRemotes.id, ref.remoteId),
        eq(projectGitRemotes.projectId, ref.projectId),
        eq(projectGitRemotes.accountId, ref.accountId),
      ),
    )
    .returning({ id: projectGitRemotes.id });
  if (!installed) throw new Error("Missing test hook attachment");
  return { ...ref, url };
}

/**
 * Rebind shared project and workflow fixture data to another task. Validation
 * fixtures use this when the owner is a goal child created after scaffoldTask.
 */
export const scaffoldTaskView = sqlProfileFixture("scaffoldTaskView", scaffoldTaskViewImpl);

async function scaffoldTaskViewImpl(
  db: AppDb,
  scaffold: ScaffoldResult,
  taskId: string,
): Promise<ScaffoldResult> {
  const [task] = await db
    .select({ number: tasks.number, title: tasks.title })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, scaffold.projectId)))
    .limit(1);
  if (!task) throw new Error("scaffold task view owner is missing");
  const taskAgents = await db
    .select({ id: agents.id, wireName: agents.wireName })
    .from(agents)
    .where(eq(agents.taskId, taskId))
    .orderBy(agents.id);
  const coordinator = taskAgents.find((agent) => agent.wireName === "coordinator");
  if (!coordinator) throw new Error("scaffold task view coordinator is missing");
  const worker = taskAgents.find((agent) => agent.wireName !== "coordinator");
  return {
    ...scaffold,
    taskId,
    taskNumber: task.number,
    taskTitle: task.title,
    coordinator,
    ...(worker === undefined ? { worker: undefined } : { worker }),
  };
}

export interface ValidatorTopologyOptions {
  freezeExecution?: boolean;
  count: number;
  /** Index into the returned validators. Null means no nominated default. */
  defaultIndex?: number | null;
  roleNamePrefix?: string;
  wireNamePrefix?: string;
  state?: AgentState;
  runtimeIds?: readonly (string | null)[];
  executionGenerations?: readonly number[];
  sessionIds?: readonly (string | null)[];
}

export interface ValidatorTopologyMember {
  roleId: string;
  roleName: string;
  agent: {
    id: number;
    wireName: string;
    roleId: string;
    roleName: string;
    isValidator: true;
    state: AgentState;
    runtimeId: string | null;
    executionGeneration: number;
    sessionId: string | null;
  };
}

export interface ValidatorTopology {
  validators: ValidatorTopologyMember[];
  /** Today's workflow schema has no default column, so this is a nomination. */
  defaultValidatorRoleId: string | null;
  defaultValidatorAgentId: number | null;
}

export interface McpSessionAgentSelection {
  id: number;
  wireName: string;
  roleId: string;
  isValidator?: boolean;
  state?: AgentState;
  runtimeId?: string | null;
  executionGeneration?: number;
}

export interface McpSessionGoalScope {
  taskId: string;
  projectId?: string | null;
  escalationTaskId?: string | null;
  isGoalie?: boolean;
}

export type BuildMcpSessionOptions = Partial<ResolvedMcpSession> & {
  agent?: McpSessionAgentSelection;
  runtimeId?: string | null;
  sessionId?: string | null;
  goalScope?: McpSessionGoalScope | null;
};

// Monotonic counter disambiguating scaffoldTask() calls that land in the same
// millisecond. ulid()'s first ~10 chars encode a millisecond timestamp, so two
// calls issued back-to-back (no awaited gap) can produce ulids that share an
// identical slice(0, 6) prefix, colliding on the account/project unique-slug
// and user-email unique constraints. `seq` guarantees uniqueness
// deterministically regardless of timing, including when a caller reuses the
// same `accountId` across multiple scaffoldTask() calls (in which case the
// project slug would otherwise always be identical, since it was derived
// from accountId alone).
let scaffoldSeq = 0;

/**
 * Create a minimal account + user + project + workflow + task + agents
 * for integration tests. Returns IDs for everything.
 */
export const scaffoldTask = sqlProfileFixture("scaffoldTask", scaffoldTaskImpl);

async function scaffoldTaskImpl(db: AppDb, opts?: ScaffoldOpts): Promise<ScaffoldResult> {
  const legacyResultAuthoritySchema = opts?.legacyResultAuthoritySchema ?? false;
  const withWorker = opts?.withWorker ?? true;
  const taskStatus = opts?.taskStatus ?? "running";
  const taskNumber = opts?.taskNumber ?? 1;
  const taskSlug = opts?.taskSlug ?? "task-1";
  const taskTitle = opts?.taskTitle ?? "d";
  const coordinatorState = opts?.coordinatorState ?? "working";
  const workerState = opts?.workerState ?? "working";
  const coordRuntimeId = opts?.withRuntime?.coordinatorRuntimeId ?? null;
  const workerRuntimeId = opts?.withRuntime?.workerRuntimeId ?? null;

  const seq = String(scaffoldSeq++);

  const accountId = opts?.accountId ?? ulid();
  const userId = opts?.userId ?? ulid();
  let membershipId: string;
  if (!opts?.accountId) {
    const account = {
      id: accountId,
      slug: `acct-${accountId.slice(0, 6)}-${seq}`,
      createdAt: new Date(),
    };
    if (legacyResultAuthoritySchema) {
      // Historical-prefix fixtures have no account_keys table.
      await db.insert(accounts).values(account);
    } else {
      await seedAccount(db, account);
    }
    await db
      .insert(users)
      .values({ id: userId, name: "testuser", email: `u-${userId.slice(0, 6)}-${seq}@test.local` });
    membershipId = ulid();
    await db.insert(members).values({
      id: membershipId,
      organizationId: accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });
  } else {
    const [membership] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)))
      .limit(1);
    if (!membership) throw new Error("scaffold: account member missing");
    membershipId = membership.id;
  }

  const projectSlug = `proj-${accountId.slice(0, 6).toLowerCase()}-${seq}`;
  const projectId = ulid();
  const repository = opts?.repository;
  if (legacyResultAuthoritySchema) {
    await db.execute(sql`
      INSERT INTO projects (
        id, slug, account_id, repo_url, default_branch, git_provider, git_token
      ) VALUES (
        ${projectId}, ${projectSlug}, ${accountId}, 'https://github.com/o/r', 'main', 'github', 't'
      )
    `);
  } else {
    await db.insert(projects).values({ id: projectId, slug: projectSlug, accountId });
    // `documents.kind` has a foreign key into this table, so a project cannot
    // hold a document until its reserved kinds exist — same as `project.create`.
    // Deliberately NOT in the legacy branch above: its only caller migrates a
    // scratch DB to a pinned tip that predates `document_kinds`, and it inserts
    // no documents.
    await db
      .insert(documentKinds)
      .values(RESERVED_DOCUMENT_KINDS.map((kind) => ({ id: ulid(), projectId, ...kind })));
  }

  const coordRoleId = ulid();
  const workerRoleId = ulid();
  await db.insert(roles).values([
    {
      id: coordRoleId,
      projectId,
      name: "coordinator",
      description: "Coordinator",
      systemPrompt: "c",
      agent: { type: "claude", model: "sonnet" },
    },
    {
      id: workerRoleId,
      projectId,
      name: "dev",
      description: "Developer",
      systemPrompt: "d",
      agent: { type: "claude", model: "sonnet" },
    },
  ]);

  const workflowId = ulid();
  await db
    .insert(workflows)
    .values({ id: workflowId, projectId, name: "W", coordinatorRoleId: coordRoleId });
  // Only the participant (worker) role belongs in workflow_roles — the
  // coordinator is tracked by workflows.coordinatorRoleId (a role must not fill
  // both slots of one workflow).
  await db.insert(workflowRoles).values([{ workflowId, roleId: workerRoleId }]);

  const taskId = ulid();
  const remote =
    repository === false || legacyResultAuthoritySchema
      ? null
      : await attachFixtureRepository(
          db,
          { accountId, projectId },
          repository ?? DEFAULT_FIXTURE_REPOSITORY,
        );
  // An explicit repository fixture chooses its own authority. The ordinary
  // scaffold has one exact credential limited to the project it creates.
  if (remote && repository === undefined) {
    await seedTestGitPat(db, {
      accountId,
      gitProvider: remote.gitProvider,
      origin: remote.origin,
      plaintext: "t",
      projectIds: [projectId],
      repositories: [remote],
    });
  }
  const task = withTaskExecutionPolicy({
    id: taskId,
    projectId,
    number: taskNumber,
    workflowId,
    slug: taskSlug,
    title: taskTitle,
    content: "d",
    deliveryCode: repository === false ? ("not_required" as const) : ("required" as const),
    resultRequirement: "required" as const,
    requirePlanApproval: opts?.requirePlanApproval ?? false,
    createdBy: userId,
    ...(remote && { remoteId: remote.id, baseBranch: remote.defaultBranch }),
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `test:scaffold:${seq}:task`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: task.projectId },
  });
  await db
    .insert(projectSerials)
    .values({ projectId, kind: "task", value: taskNumber })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`GREATEST(${projectSerials.value}, ${taskNumber})` },
    });
  if (taskStatus !== "created") await installLegacyTaskStatusPreset(db, taskId, taskStatus);

  const testAgentConfig = { type: "claude" as const, model: "opus" };

  const insertAgent = async (input: {
    runtimeId: string | null;
    roleId: string;
    state: AgentState;
    worktreePath: string;
    branchName: string;
    wireName: string;
  }): Promise<{ id: number; wireName: string } | undefined> => {
    if (!legacyResultAuthoritySchema) {
      const [row] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId: input.runtimeId,
          roleId: input.roleId,
          state: input.state,
          agentConfig: testAgentConfig,
          ...(remote &&
            opts?.freezeGitExecution && {
              executionProjectId: projectId,
              executionRepo: gitSnapshot(
                pinnedRepository(remote, remote.defaultBranch),
                projectId,
                false,
              ),
            }),
          worktreePath: input.worktreePath,
          branchName: input.branchName,
          wireName: input.wireName,
          instanceIndex: 1,
        })
        .returning();
      if (row && !opts?.withoutLifecycle) {
        await db.transaction(async (tx) => {
          await appendAndProjectAgentLifecycle(tx, {
            taskId,
            agentId: row.id,
            dedupeKey: `test:scaffold:${seq}:agent:${String(row.id)}`,
            previousLifecycleEventId: null,
            source: "system",
            payload: {
              type: "AgentLifecycleCreated",
              agentId: row.id,
              executionGeneration: row.executionGeneration,
            },
          });
          await tx
            .update(agents)
            .set({
              runtimeId: input.runtimeId,
              state: input.state,
              ...stoppedAtFor(input.state),
              worktreePath: input.worktreePath,
              branchName: input.branchName,
            })
            .where(eq(agents.id, row.id));
        });
      }
      return row;
    }
    const result = await db.execute(sql`
      INSERT INTO agents (
        task_id, runtime_id, role_id, state, agent_config,
        worktree_path, branch_name, wire_name, instance_index
      ) VALUES (
        ${taskId}, ${input.runtimeId}, ${input.roleId}, ${input.state},
        ${JSON.stringify(testAgentConfig)}::jsonb, ${input.worktreePath},
        ${input.branchName}, ${input.wireName}, 1
      )
      RETURNING id, wire_name AS "wireName"
    `);
    const rows = (Array.isArray(result) ? result : result.rows) as {
      id: number;
      wireName: string;
    }[];
    return rows[0];
  };

  const coord = await insertAgent({
    runtimeId: coordRuntimeId,
    roleId: coordRoleId,
    state: coordinatorState,
    worktreePath: opts?.withoutCheckout ? "" : "/w1",
    branchName: "b1",
    wireName: "coordinator",
  });
  if (!coord) throw new Error("scaffold: coordinator insert failed");

  let worker: { id: number; wireName: string } | undefined;
  if (withWorker) {
    const w = await insertAgent({
      runtimeId: workerRuntimeId,
      roleId: workerRoleId,
      state: workerState,
      worktreePath: opts?.withoutCheckout ? "" : "/w2",
      branchName: "b2",
      wireName: "worker",
    });
    if (!w) throw new Error("scaffold: worker insert failed");
    worker = w;
  }

  return {
    accountId,
    userId,
    membershipId,
    projectId,
    projectSlug,
    workflowId,
    taskId,
    taskNumber,
    taskTitle,
    coordinatorRoleId: coordRoleId,
    workerRoleId,
    coordinator: coord,
    worker,
  };
}

/** Add validator roles and task agents to an existing scaffold workflow. */
export const createValidatorTopology = sqlProfileFixture(
  "createValidatorTopology",
  createValidatorTopologyImpl,
);

async function createValidatorTopologyImpl(
  db: AppDb,
  s: ScaffoldResult,
  options: ValidatorTopologyOptions,
): Promise<ValidatorTopology> {
  if (!Number.isInteger(options.count) || options.count < 1) {
    throw new Error("validator topology count must be a positive integer");
  }
  const defaultIndex = options.defaultIndex === undefined ? 0 : options.defaultIndex;
  if (
    defaultIndex !== null &&
    (!Number.isInteger(defaultIndex) || defaultIndex < 0 || defaultIndex >= options.count)
  ) {
    throw new Error("validator topology default index is out of range");
  }

  const token = ulid().slice(-8).toLowerCase();
  const roleNamePrefix = options.roleNamePrefix ?? `validator-${token}`;
  const wireNamePrefix = options.wireNamePrefix ?? `validator_${token}`;
  const validatorRows = Array.from({ length: options.count }, (_, index) => ({
    id: ulid(),
    projectId: s.projectId,
    name: `${roleNamePrefix}-${String(index + 1)}`,
    description: `Validator ${String(index + 1)}`,
    systemPrompt: `Validate as ${roleNamePrefix}-${String(index + 1)}`,
    agent: { type: "claude" as const, model: "sonnet" },
    isValidator: true,
  }));
  await db.insert(roles).values(validatorRows);
  await db
    .insert(workflowRoles)
    .values(validatorRows.map((row) => ({ workflowId: s.workflowId, roleId: row.id })));
  const nominatedDefault = defaultIndex === null ? undefined : validatorRows[defaultIndex];
  await db
    .update(workflows)
    .set({ defaultValidatorRoleId: nominatedDefault?.id ?? null })
    .where(eq(workflows.id, s.workflowId));

  const execution = options.freezeExecution ? await fixtureExecution(db, s.taskId) : {};
  const validators: ValidatorTopologyMember[] = [];
  for (const [index, roleRow] of validatorRows.entries()) {
    const runtimeId = options.runtimeIds?.[index] ?? null;
    const executionGeneration = options.executionGenerations?.[index] ?? 0;
    const sessionId = options.sessionIds?.[index] ?? null;
    const state = options.state ?? "working";
    const wireName = `${wireNamePrefix}_${String(index + 1)}`;
    const [agent] = await db
      .insert(agents)
      .values({
        taskId: s.taskId,
        ...execution,
        runtimeId,
        roleId: roleRow.id,
        executionGeneration,
        state,
        agentConfig: { type: "claude", model: "opus" },
        worktreePath: `/validator/${wireName}`,
        branchName: `unc/${s.taskId}/${wireName}`,
        wireName,
        instanceIndex: 1,
        sessionId,
      })
      .returning();
    if (!agent) throw new Error("validator topology agent insert failed");
    await db.transaction(async (tx) => {
      await appendAndProjectAgentLifecycle(tx, {
        taskId: s.taskId,
        agentId: agent.id,
        dedupeKey: `test:validator-topology:${s.taskId}:${String(agent.id)}`,
        previousLifecycleEventId: null,
        source: "system",
        payload: {
          type: "AgentLifecycleCreated",
          agentId: agent.id,
          executionGeneration,
        },
      });
      await tx
        .update(agents)
        .set({ runtimeId, executionGeneration, state, sessionId })
        .where(eq(agents.id, agent.id));
    });
    validators.push({
      roleId: roleRow.id,
      roleName: roleRow.name,
      agent: {
        id: agent.id,
        wireName,
        roleId: roleRow.id,
        roleName: roleRow.name,
        isValidator: true,
        state,
        runtimeId,
        executionGeneration,
        sessionId,
      },
    });
  }

  const defaultValidator = defaultIndex === null ? undefined : validators[defaultIndex];
  return {
    validators,
    defaultValidatorRoleId: defaultValidator?.roleId ?? null,
    defaultValidatorAgentId: defaultValidator?.agent.id ?? null,
  };
}

/** Mark the scaffold worker role as the workflow's validator. */
export const makeWorkerValidator = sqlProfileFixture(
  "makeWorkerValidator",
  makeWorkerValidatorImpl,
);

async function makeWorkerValidatorImpl(db: AppDb, workerRoleId: string): Promise<void> {
  await db.update(roles).set({ isValidator: true }).where(eq(roles.id, workerRoleId));
}

/**
 * Record the coordinator's review dream as done, so a solo memory-enabled
 * Result submission opens its validation round at once instead of deferring
 * it until after the dream.
 */
export async function spendCoordinatorReviewDream(
  db: AppDb,
  s: { coordinator: { id: number } },
): Promise<void> {
  await db
    .update(agents)
    .set({ lastDreamCompletedAt: new Date() })
    .where(eq(agents.id, s.coordinator.id));
}

/**
 * Add a non-validator worker role to the scaffold workflow, copied from the
 * scaffold worker role, so a workflow whose worker role became its validator
 * is not solo.
 */
export async function addWorkerRole(
  db: AppDb,
  s: { workflowId: string; workerRoleId: string },
): Promise<string> {
  const [template] = await db.select().from(roles).where(eq(roles.id, s.workerRoleId));
  if (!template) throw new Error("worker role missing");
  const roleId = ulid();
  await db.insert(roles).values({ ...template, id: roleId, name: "Builder", isValidator: false });
  await db.insert(workflowRoles).values({ workflowId: s.workflowId, roleId });
  return roleId;
}

/** Frozen source fields required by every task-placed durable document fixture. */
export function scaffoldTaskDocumentSource(s: ScaffoldResult) {
  return {
    placement: "task" as const,
    sourceTaskId: s.taskId,
    sourceTaskNumber: s.taskNumber,
    sourceTaskTitle: s.taskTitle,
  };
}

/** Build a ResolvedMcpSession from scaffold result. */
export function buildMcpSession(
  s: ScaffoldResult,
  role: "coordinator" | "worker",
  options: BuildMcpSessionOptions = {},
): ResolvedMcpSession {
  const isCoord = role === "coordinator";
  const scaffoldAgent = isCoord ? s.coordinator : s.worker;
  const {
    agent: selectedAgent,
    runtimeId,
    sessionId,
    goalScope,
    invocationScope,
    ...overrides
  } = options;
  const agent = selectedAgent ?? scaffoldAgent;
  if (!agent) throw new Error(`buildMcpSession: no ${role} agent in scaffold`);
  const scopeTaskId = goalScope?.taskId ?? overrides.scopeTaskId ?? null;
  return {
    agentId: agent.id,
    roleId: selectedAgent?.roleId ?? (isCoord ? s.coordinatorRoleId : s.workerRoleId),
    agentWire: agent.wireName,
    taskId: s.taskId,
    taskNumber: s.taskNumber,
    taskWire: formatTaskRef(s.projectSlug, s.taskNumber),
    projectId: s.projectId,
    projectSlug: s.projectSlug,
    projectWire: formatProjectWire(s.projectSlug),
    accountId: s.accountId,
    userId: s.userId,
    role,
    isValidator: selectedAgent?.isValidator ?? false,
    agentState: selectedAgent?.state ?? "working",
    agentRuntimeId: runtimeId ?? selectedAgent?.runtimeId ?? null,
    executionGeneration: selectedAgent?.executionGeneration ?? 0,
    taskKind: "regular",
    taskOrigin: "ui",
    taskDeliveryCode: "required",
    taskState: mcpTaskState("running"),
    requirePlanApproval: false,
    validationEffort: "off",
    workflowId: s.workflowId,
    solo: false,
    source: "runtime",
    isGoalie: goalScope?.isGoalie ?? false,
    scopeTaskId,
    scopeProjectId: goalScope ? (goalScope.projectId ?? s.projectId) : null,
    goalEscalationTaskId:
      overrides.taskKind === "collab" ? null : (goalScope?.escalationTaskId ?? scopeTaskId),
    memoryEnabled: true,
    memoryLinkedProjectAvailable: false,
    // A real session gets these from the client's `mcp-session-id` and its
    // token's nonce. Deterministic per agent here so two sessions built from
    // one scaffold share identity the way one connection does; pass an override
    // to act as a second connection or a second spawn.
    invocationScope: {
      runtimeCallId: invocationScope?.runtimeCallId ?? null,
      mcpSessionId: sessionId ?? invocationScope?.mcpSessionId ?? `mcp-session-${String(agent.id)}`,
      credentialNonce: invocationScope?.credentialNonce ?? `spawn-${String(agent.id)}`,
    },
    ...overrides,
  };
}

export function mcpTaskState(
  preset: "created" | "planning" | "running" | "review" | "completed" | "cancelled" | "failed",
): McpTaskState {
  const closed = preset === "completed" || preset === "cancelled" || preset === "failed";
  const outcome =
    preset === "completed"
      ? "success"
      : preset === "cancelled"
        ? "abandoned"
        : preset === "failed"
          ? "error"
          : null;
  return {
    cycle: 1,
    phase:
      preset === "created"
        ? "setup"
        : preset === "planning"
          ? "plan"
          : preset === "running"
            ? "execute"
            : preset === "review"
              ? "assess"
              : "closed",
    outcome,
    closureCause: preset === "failed" ? "other" : closed ? "user" : null,
    planGate: preset === "planning" ? "authoring" : "none",
    assessMode: preset === "review" ? "deliverable" : "none",
    attention: [],
    activity: [],
    mode: [],
    health: "healthy",
    pausedAt: null,
    pausedBy: null,
    phaseChangedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: closed ? "2026-01-01T00:00:00.000Z" : null,
  };
}

export const hostExecutionTarget = sqlProfileFixture(
  "hostExecutionTarget",
  hostExecutionTargetImpl,
);

async function hostExecutionTargetImpl(
  db: AppDb,
  projectId: string,
): Promise<AgentExecutionTarget> {
  return executionTargetFor(db, projectId, false);
}

export const scopedExecutionTarget = sqlProfileFixture(
  "scopedExecutionTarget",
  scopedExecutionTargetImpl,
);

async function scopedExecutionTargetImpl(
  db: AppDb,
  projectId: string,
): Promise<AgentExecutionTarget> {
  return executionTargetFor(db, projectId, true);
}

async function executionTargetFor(
  db: AppDb,
  projectId: string,
  readOnly: boolean,
): Promise<AgentExecutionTarget> {
  const [project] = await db
    .select({ id: projects.id, accountId: projects.accountId, slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (!project) throw new Error(`project fixture ${projectId} missing`);
  const remote = await defaultProjectRemote(db, { accountId: project.accountId, projectId });
  if (!remote) return { project, snapshot: { kind: "scratch", projectId, readOnly } };
  const exact = pinnedRepository(remote, remote.defaultBranch);
  return {
    project,
    pinnedRepository: exact,
    snapshot: gitSnapshot(exact, projectId, readOnly),
  };
}

function gitSnapshot(
  exact: ReturnType<typeof pinnedRepository>,
  projectId: string,
  readOnly: boolean,
) {
  return {
    kind: "git" as const,
    projectId,
    repoUrl: exact.savedUrl,
    effectiveRepoUrl: exact.repoUrl,
    verifiedOwner: exact.verifiedOwner,
    defaultBranch: exact.baseBranch,
    gitProvider: exact.verifiedOwner.provider,
    readOnly,
  };
}

/** Record a synthetic session on the saved task pair, independently of the current default. */
export async function fixtureExecution(db: AppDbOrTx, taskId: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error("Missing execution fixture task");
  const target = await readTaskExecutionRepository(db, task);
  return {
    executionProjectId: task.projectId,
    executionRepo:
      target.kind === "pinned"
        ? gitSnapshot(target, task.projectId, false)
        : { kind: "scratch" as const, projectId: task.projectId, readOnly: false },
  };
}

/** Select the destination project's default for a fresh Code fixture. */
export async function fixtureCodePin(db: AppDbOrTx, projectId: string) {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) throw new Error("Missing fixture project");
  const remote = await defaultProjectRemote(db, { ...project, projectId });
  if (!remote) throw new Error("Missing fixture repository");
  return { remoteId: remote.id, baseBranch: remote.defaultBranch };
}

/**
 * A `UserChat` a pending input can name as its transcript coverage.
 *
 * `insertPendingAgentInput` reads the claimed event back and checks that it
 * exists, belongs to the task, and is a type that carries delivered prose, so a
 * made-up id or a lifecycle event will not do. Tests that only want the delivery
 * path quiet (rather than a `SystemInput` of their own) seed one of these and
 * pass its id as `triggeringEventId`.
 */
export const seedCoveringUserChat = sqlProfileFixture(
  "seedCoveringUserChat",
  seedCoveringUserChatImpl,
);

async function seedCoveringUserChatImpl(
  db: AppDb,
  taskId: string,
  text = "covering chat",
): Promise<string> {
  const { insertTaskEventRow } = await import("@/server/engine/events");
  const event = await insertTaskEventRow(db, {
    taskId,
    agentId: null,
    eventType: "UserChat",
    source: "user",
    payload: { type: "UserChat", userId: "covering-user", text },
  });
  if (!event) throw new Error("covering UserChat insert returned no row");
  return event.id;
}

/**
 * Turn a scaffold into a manager launch: its coordinator role becomes the
 * project's Manager role with no prompt additions, on a manager-workflow
 * `manager` task, so `buildCoordinatorInitialPrompt` composes the manager context.
 */
export const promoteToManagerTask = sqlProfileFixture(
  "promoteToManagerTask",
  promoteToManagerTaskImpl,
);

async function promoteToManagerTaskImpl(
  db: AppDb,
  s: Pick<ScaffoldResult, "projectId" | "coordinatorRoleId" | "workflowId" | "taskId">,
): Promise<void> {
  await db.update(roles).set({ systemPrompt: "" }).where(eq(roles.id, s.coordinatorRoleId));
  await db
    .update(projects)
    .set({ managerRoleId: s.coordinatorRoleId })
    .where(eq(projects.id, s.projectId));
  await db.update(workflows).set({ isManagerWorkflow: true }).where(eq(workflows.id, s.workflowId));
  await updateTaskPolicyImpl(db, s.taskId, { kind: "manager" });
}

/** Apply a legacy fixture identity edit with its persisted execution axes and mirrors. */
export const updateTaskPolicy = sqlProfileFixture("updateTaskPolicy", updateTaskPolicyImpl);

async function updateTaskPolicyImpl(
  db: AppDbOrTx,
  taskId: string,
  {
    autonomous,
    ...patch
  }: Partial<typeof tasks.$inferInsert> & {
    /** No interactive user: automatic acceptance, no `ask_user`, no dormancy. */
    autonomous?: true;
  },
): Promise<(typeof tasks.$inferSelect)[]> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1);
  if (!task) throw new Error("Task fixture not found");
  // Like `taskPolicyForKindChange`, a task turned collab starts without plan
  // approval unless the patch opts in.
  const enteringCollab =
    patch.kind === "collab" && task.kind !== "collab" && patch.requirePlanApproval === undefined;
  const derived = withTaskExecutionPolicy({
    ...task,
    ...patch,
    ...(enteringCollab ? { requirePlanApproval: false } : {}),
    executionPolicy: patch.executionPolicy,
  });
  const policy = {
    ...derived.executionPolicy,
    ...(autonomous ? { autonomous: true, dormancy: "disabled" as const } : {}),
    deliveryCode: patch.executionPolicy?.deliveryCode ?? patch.deliveryCode ?? task.deliveryCode,
    resultRequirement:
      patch.executionPolicy?.resultRequirement ?? patch.resultRequirement ?? task.resultRequirement,
  };
  const moving = patch.projectId !== undefined && patch.projectId !== task.projectId;
  if (patch.remoteId === undefined && !(patch.codeTarget ?? task.codeTarget)) {
    if (
      policy.deliveryCode === "not_required" &&
      (moving || task.deliveryCode !== policy.deliveryCode)
    ) {
      Object.assign(patch, { remoteId: null, baseBranch: null });
    } else if (
      policy.deliveryCode === "required" &&
      (moving || (!task.remoteId && task.deliveryCode !== policy.deliveryCode))
    ) {
      const pin = await fixtureCodePin(db, patch.projectId ?? task.projectId);
      patch.remoteId = pin.remoteId;
      if (patch.baseBranch === undefined) patch.baseBranch = pin.baseBranch;
    }
  }
  return await db
    .update(tasks)
    .set({
      ...patch,
      ...(patch.goalTaskId === undefined || patch.parentTaskId !== undefined
        ? {}
        : { parentTaskId: patch.goalTaskId }),
      executionPolicy: policy,
      requirePlanApproval: policy.planApproval,
      deliveryCode: policy.deliveryCode,
      resultRequirement: policy.resultRequirement,
    })
    .where(eq(tasks.id, taskId))
    .returning();
}

/** The prepared instance a validation request builds for `validator`'s role on its task. */
export const preparedValidatorFor = sqlProfileFixture(
  "preparedValidatorFor",
  preparedValidatorForImpl,
);

async function preparedValidatorForImpl(
  db: AppDbOrTx,
  validator: Pick<typeof agents.$inferSelect, "id" | "taskId" | "roleId">,
): Promise<PreparedValidatorInstance> {
  const [role] = await db
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(eq(roles.id, validator.roleId))
    .limit(1);
  if (!role) throw new Error(`validator ${String(validator.id)} has no role`);
  return prepareValidatorInstanceForRole(db, {
    ownerTaskId: validator.taskId,
    role: { ...role, slug: normalizeValidatorRoleSlug(role.name) },
  });
}

/** Populate creator ownership after deliberately raw task-row fixture inserts. */
export async function seedTaskOwners(db: AppDbOrTx): Promise<void> {
  await db.execute(sql`INSERT INTO task_participants (task_id, user_id, role)
    SELECT id, created_by, 'owner' FROM tasks ON CONFLICT DO NOTHING`);
}

/** A directed linked-project child with its persisted parent admission. */
export async function scaffoldCollabChildAdmission(
  db: AppDb,
  code = false,
  planning = false,
  existingParent?: ScaffoldResult,
) {
  const parent =
    existingParent ?? (await scaffoldTask(db, { withWorker: false, withoutCheckout: true }));
  await updateTaskPolicy(db, parent.taskId, { kind: "collab", deliveryCode: "not_required" });
  const child = await scaffoldTask(db, {
    accountId: parent.accountId,
    userId: parent.userId,
    withWorker: false,
    taskStatus: planning ? "planning" : "running",
    requirePlanApproval: planning,
  });
  await updateTaskPolicy(db, child.taskId, {
    deliveryCode: code ? "required" : "not_required",
    userManaged: code,
    requirePlanApproval: planning,
  });
  await db.update(tasks).set({ parentTaskId: parent.taskId }).where(eq(tasks.id, child.taskId));
  const linkId = ulid();
  await db.insert(projectLinks).values({
    id: linkId,
    accountId: parent.accountId,
    sourceProjectId: parent.projectId,
    targetProjectId: child.projectId,
  });
  const admission = await db.transaction((tx) =>
    insertChildAdmission(tx, {
      id: ulid(),
      accountId: parent.accountId,
      parentTaskId: parent.taskId,
      parentTaskIdentity: parent.taskId,
      childTaskId: child.taskId,
      childTaskIdentity: child.taskId,
      sourceProjectId: parent.projectId,
      sourceProjectIdentity: parent.projectId,
      targetProjectId: child.projectId,
      targetProjectIdentity: child.projectId,
      childNumber: child.taskNumber,
      principalUserId: parent.userId,
      admissionSource: {
        kind: "collab_parent",
        parentTaskId: parent.taskId,
        principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
        createCommandId: `test:collab-child:${child.taskId}`,
        requestHash: "a".repeat(64),
      },
    }),
  );
  const session = {
    ...buildMcpSession(parent, "coordinator", { taskKind: "collab" }),
    childParent: "collab" as const,
  };
  const parentAcceptance = {
    kind: "collab_parent" as const,
    parentTaskId: parent.taskId,
    admissionId: admission.id,
    actorAgentId: parent.coordinator.id,
  };
  return { parent, child, linkId, admission, session, parentAcceptance };
}

/** A child's armed status transitions, parsed from their `db_repair` effects in arming order. */
export async function childStatusEffects(db: AppDb, childTaskId: string) {
  const rows = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, childTaskId),
        sql`${taskEffects.payload}->>'repairKey' LIKE 'child_status:%'`,
      ),
    )
    .orderBy(taskEffects.id);
  return rows.map((effect) => {
    const { repairKey } = effect.payload as { repairKey: string };
    const [status, discriminator] = repairKey.slice("child_status:".length).split(":");
    return {
      status,
      discriminator,
      parentTaskId: effect.target,
      refId: `child-status:${childTaskId}:${status}:${discriminator}`,
      effect,
    };
  });
}
