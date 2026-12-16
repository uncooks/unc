import { fakeStoredGithubApp } from "../helpers/fake-github-app";
import { saveStableBranch } from "../helpers/remote-branch-edit";
import {
  insertProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { refreshRemoteBranchRules } from "@/server/git/remote-branch-rules";
import { RuntimeGitProvider } from "@/server/git/provider";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { flushBackgroundWork } from "@/server/engine/background";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { respawnAgent, dispatchSpawnFenced } from "@/server/engine/lifecycle";
import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { TEST_STREAM_EPOCH } from "../helpers/runtime-signal";
import {
  events,
  pendingAgentInputs,
  spawnCredentialWitnesses,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { resolveAgentSliceRows } from "@/server/engine/task-views";
import { findTaskCoordinator as selectManagerAgent } from "@/lib/task-status-agent";
import { actionCredentials } from "../helpers/action-envelope";
import { CommandAckLostError } from "@/server/runtime/connection";
import { newWireCommandId } from "@/server/runtime/command-id";
import * as gitCredentials from "@/server/git/credentials";
import { resolveGitCredential, setGitCredentialResolverForTests } from "@/server/git/credentials";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { projectRepoSelection } from "@/server/engine/repo";
import { projectGitEnvelope as envelopeForProject } from "../helpers/secrets";
import { seedProjectGitToken, seedAccount, sealTestSecret } from "../helpers/secrets";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/**
 * Linked-repo workspaces for a repo-less project's manager.
 *
 * A collab superproject's manager has no clone of anything: it spawns into an
 * empty scratch directory. When the project links repo-backed projects, the
 * spawn carries one read-only checkout per link and the initial prompt names the
 * directories they land in.
 *
 * The two halves must move together. The prompt block is rendered only when the
 * payload is sent: telling a manager to read
 * `./be` when no such directory exists is worse than telling it nothing.
 */
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { NO_CREDENTIAL_MESSAGE } from "@/lib/connection-label";
import { ulid } from "ulid";
import {
  accountIntegrations,
  instanceSettings,
  agents,
  members,
  projectLinks,
  projects,
  roles,
  runtimes,
  secrets,
  users,
  workflows,
} from "@/server/db/schema";
import {
  coverRepository,
  installFakeCoverage,
  seedFakeIntegration,
  uninstallFakeCoverage,
} from "../helpers/fake-coverage";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/engine/lifecycle", { spy: true });

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { authorityForRuntime, runtimeHasCapability } from "@/server/runtime/connection";
import { executeSpawnWorker } from "@/server/engine/lifecycle";
import { sessionAuthority } from "@/server/runtime/session-authority";
import {
  formatLinkedRepoPromptBlock,
  resolveLinkedRepoWorkspaces,
} from "@/server/engine/linked-repos";
import { buildManagerContext } from "@/server/engine/manager";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";

const repositoryIds: Record<string, string> = {
  be: "101",
  fe: "102",
  product: "103",
  other: "104",
  host: "105",
};

function fixtureRoute(slug: string) {
  const repositoryId = repositoryIds[slug];
  if (!repositoryId) throw new Error(`No forge ID for ${slug}`);
  return {
    repoUrl: `https://github.com/o/${slug}`,
    verifiedOwner: { provider: "github", forgeOrigin: "https://github.com", repositoryId } as const,
  };
}

const forgeOwners = new Map<string, ReturnType<typeof fixtureRoute>["verifiedOwner"]>();

function registerForgeRepo(accountId: string, slug: string) {
  const route = fixtureRoute(slug);
  forgeOwners.set(JSON.stringify([accountId, route.repoUrl]), route.verifiedOwner);
  return route;
}

beforeEach(async () => {
  vi.spyOn(gitCredentials, "verifyGitTransportOwner").mockImplementation((_db, proof) => {
    const owner = forgeOwners.get(JSON.stringify([proof.accountId, proof.repoUrl]));
    if (!owner || owner.repositoryId !== proof.forgeRepoId || owner.provider !== proof.provider)
      throw new Error("Forge proof does not match the fixture account and repository");
    return Promise.resolve(owner);
  });
  checkedSpyOn(commands, "sendRuntimeCommand");
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);

  process.env.VITEST = "true";
  vi.clearAllMocks();
  vi.mocked(authorityForRuntime).mockReturnValue(null);
  vi.mocked(runtimeHasCapability).mockReturnValue(true);
  const actual = await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  );
  vi.mocked(executeSpawnWorker).mockImplementation(actual.executeSpawnWorker);
  const { sendRuntimeCommand } = await import("@/server/runtime/commands");
  const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    if (args[1].type === "SpawnAgent") {
      await reportSpawn(
        dbForRuntime(),
        args[1],
        true,
        undefined,
        args[1].gitConfig ? "/tmp/manager-worktree" : undefined,
      );
    }
    return ack;
  });
});

afterEach(() => {
  vi.mocked(gitCredentials.verifyGitTransportOwner).mockRestore();
  forgeOwners.clear();
});

let runtimeDb: TestDb;
function dbForRuntime(): TestDb {
  return runtimeDb;
}

interface Scaffold {
  accountId: string;
  userId: string;
  hostId: string;
  linkedIds: Record<string, string>;
  runtimeId: string;
}

async function seedProject(
  db: TestDb,
  opts: { accountId: string; slug: string; repo: boolean },
): Promise<string> {
  const projectId = ulid();
  const route = opts.repo ? registerForgeRepo(opts.accountId, opts.slug) : null;
  await db.insert(projects).values({
    id: projectId,
    slug: opts.slug,
    accountId: opts.accountId,
    ...(route
      ? {
          repoUrl: route.repoUrl,
          defaultBranch: "main",
          gitProvider: route.verifiedOwner.provider,
          forgeRepoId: route.verifiedOwner.repositoryId,
        }
      : { repoUrl: null, defaultBranch: null, gitProvider: null }),
  });
  if (opts.repo)
    await seedProjectGitToken(db, {
      accountId: opts.accountId,
      projectId: projectId,
      plaintext: `token-${opts.slug}`,
    });
  const managerRoleId = ulid();
  await db.insert(roles).values({
    id: managerRoleId,
    projectId,
    name: "Manager",
    description: "m",
    systemPrompt: "m",
    agent: { type: "claude", model: "opus" },
  });
  await db.update(projects).set({ managerRoleId }).where(eq(projects.id, projectId));
  await db.insert(workflows).values({
    id: ulid(),
    projectId,
    name: "Manager",
    coordinatorRoleId: managerRoleId,
    isManagerWorkflow: true,
  });
  return projectId;
}

/** A repo-less host linking `be` and `fe` (repo-backed) plus `ops` (repo-less). */
// Two scaffolds in the same test can land in one ulid timestamp window, whose
// 8-char prefix would collide on the account slug / user email unique keys.
let scaffoldSeq = 0;

async function scaffold(db: TestDb, opts: { hostRepo?: boolean } = {}): Promise<Scaffold> {
  runtimeDb = db;
  const seq = String(scaffoldSeq++);
  const accountId = ulid();
  await seedAccount(db, {
    id: accountId,
    slug: `a${seq}-${accountId.slice(0, 8)}`,
    createdAt: new Date(),
  });
  const userId = ulid();
  await db
    .insert(users)
    .values({ id: userId, name: "t", email: `u${seq}-${userId.slice(0, 8)}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });

  const hostId = await seedProject(db, {
    accountId,
    slug: "product",
    repo: opts.hostRepo ?? false,
  });
  // Deliberately linked out of alphabetical order: the resolver sorts, so the
  // payload, the prompt and the runtime's manifest agree on one ordering.
  const linkedIds: Record<string, string> = {};
  for (const slug of ["fe", "be"]) {
    const targetId = await seedProject(db, { accountId, slug, repo: true });
    linkedIds[slug] = targetId;
    await db
      .insert(projectLinks)
      .values({ id: ulid(), accountId, sourceProjectId: hostId, targetProjectId: targetId });
  }
  const opsId = await seedProject(db, { accountId, slug: "ops", repo: false });
  await db
    .insert(projectLinks)
    .values({ id: ulid(), accountId, sourceProjectId: hostId, targetProjectId: opsId });

  const { runtimeId } = await createTestRuntime(db, { accountId });
  const connectionId = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 0,
      capabilities: [],
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  await connectTestRuntime(db, runtimeId);
  vi.mocked(authorityForRuntime).mockImplementation((id) =>
    id === runtimeId ? sessionAuthority(runtimeId, connectionId, 0) : null,
  );
  return { accountId, userId, hostId, runtimeId, linkedIds };
}

async function startManagerAndFlush(
  caller: ReturnType<typeof taskOrchestrationRouter.createCaller>,
  input: {
    projectId: string;
    commandId: string;
    slug?: string;
    adapterType: "claude";
    model: string;
    effort?: string;
    runtimeId?: string;
  },
) {
  const db = dbForRuntime();
  let [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, input.projectId), eq(tasks.kind, "manager")));
  if (!task) {
    const created = await caller.createManager({
      projectId: input.projectId,
      commandId: input.commandId,
      brief: "Coordinate the linked repositories",
    });
    [task] = await db.select().from(tasks).where(eq(tasks.id, created.taskId));
  }
  if (!task) throw new Error("Manager task missing");
  const coordinator = (await resolveAgentSliceRows(db, task.id)).find(
    (agent) => agent.wireName === "coordinator",
  );
  if (coordinator?.startPending) return { task, agentId: coordinator.id, spawned: false };
  if (coordinator) {
    await caller.respawnAgent({
      projectId: input.projectId,
      taskId: task.id,
      agentId: coordinator.id,
      commandId: input.commandId,
    });
    await flushBackgroundWork();
    return { task, agentId: coordinator.id, spawned: true };
  }
  const result = await caller.spawnCoordinator({
    projectId: input.projectId,
    adapterType: input.adapterType,
    model: input.model,
    effort: input.effort,
    runtimeId: input.runtimeId,
    taskId: task.id,
    ...(await actionCredentials(db, task.id, "start_task", input.commandId)),
  });
  await flushBackgroundWork();
  const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
  await runEffectSweep(db, { kinds: ["runtime_spawn"], limit: 1 });
  await flushBackgroundWork();
  return { task, ...result };
}

async function managerTaskId(db: TestDb, projectId: string) {
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.kind, "manager")));
  if (!task) throw new Error("Manager task missing");
  return task.id;
}

async function hostProject(db: TestDb, id: string) {
  const row = (
    await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, id))
  )[0];
  if (!row) throw new Error(`seeded project ${id} vanished`);
  return row;
}

async function reportSpawn(
  db: TestDb,
  command: Extract<import("@/server/runtime/protocol").RuntimeCommandBody, { type: "SpawnAgent" }>,
  success: boolean,
  failedRepoUrl?: string,
  worktreePath?: string,
) {
  const identity = {
    agentId: command.agentId,
    executionGeneration: command.executionGeneration,
    spawnIncarnationId: command.spawnIncarnationId,
  };
  await reportManagerSignal(
    db,
    command.agentId,
    success
      ? { type: "AgentSpawned", ...identity, pid: 4242, turnEpoch: 0, worktreePath }
      : {
          type: "SpawnFailed",
          ...identity,
          error: "expired",
          errorClass: "auth_rejected",
          failedRepoUrl,
        },
  );
}

async function reportManagerSignal(db: TestDb, agentId: string, signal: object) {
  const { handleRuntimeSignal } = await import("@/server/runtime/signals");
  const { identifiedRuntimeSignal, testSignalContext } = await import("../helpers/runtime-signal");
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, Number(agentId)));
  const [runtime] = agent?.runtimeId
    ? await db.select().from(runtimes).where(eq(runtimes.id, agent.runtimeId))
    : [];
  if (!runtime?.activeConnectionId) throw new Error("Runtime missing");
  await handleRuntimeSignal(
    identifiedRuntimeSignal(signal),
    testSignalContext({
      runtimeId: runtime.id,
      connectionId: runtime.activeConnectionId,
      sessionAuthority: sessionAuthority(
        runtime.id,
        runtime.activeConnectionId,
        runtime.activeConnectionSeq ?? 0,
      ),
      signalId: crypto.randomUUID(),
    }),
  );
}

describe("resolveLinkedRepoWorkspaces", () => {
  it("returns the directly linked repo-backed targets, slug-ordered, with their tokens", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const repos = await resolveLinkedRepoWorkspaces(db, {
        hostProject: await hostProject(db, s.hostId),
        runtimeId: s.runtimeId,
      });
      expect(repos).toEqual([
        {
          authScheme:
            (await envelopeForProject(db, s.linkedIds.be ?? "")) == null ? null : "github_token",
          dirName: "be",
          credentialProjectId: s.linkedIds.be,
          coverageFence: null,
          expiresAt: null,
          ...fixtureRoute("be"),
          gitToken: await envelopeForProject(db, s.linkedIds.be ?? ""),
          defaultBranch: "main",
        },
        {
          authScheme:
            (await envelopeForProject(db, s.linkedIds.fe ?? "")) == null ? null : "github_token",
          dirName: "fe",
          credentialProjectId: s.linkedIds.fe,
          coverageFence: null,
          expiresAt: null,
          ...fixtureRoute("fe"),
          gitToken: await envelopeForProject(db, s.linkedIds.fe ?? ""),
          defaultBranch: "main",
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants nothing through a reverse link, a link in another account, or a repo-backed host", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);

      // Inbound only: `other` links the host, the host does not link `other`.
      const otherId = await seedProject(db, { accountId: s.accountId, slug: "other", repo: true });
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: s.accountId,
        sourceProjectId: otherId,
        targetProjectId: s.hostId,
      });

      const repos = await resolveLinkedRepoWorkspaces(db, {
        hostProject: await hostProject(db, s.hostId),
        runtimeId: s.runtimeId,
      });
      expect(repos.map((r) => r.dirName)).toEqual(["be", "fe"]);

      // A repo-backed manager already stands in a checkout of its own repo;
      // sibling clones would land inside that git worktree.
      const withRepo = await scaffold(db, { hostRepo: true });
      expect(
        await resolveLinkedRepoWorkspaces(db, {
          hostProject: await hostProject(db, withRepo.hostId),
          runtimeId: withRepo.runtimeId,
        }),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a credential-ready link without a verified owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const beId = s.linkedIds.be ?? "";
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, beId));
      expect(await hostProject(db, beId)).toMatchObject({
        connectionReady: true,
        effectiveForgeRepoId: null,
      });
      await expect(
        resolveLinkedRepoWorkspaces(db, {
          hostProject: await hostProject(db, s.hostId),
          runtimeId: s.runtimeId,
        }),
      ).rejects.toMatchObject({
        name: "SessionSupersededError",
        message: "Linked repository verified identity is unavailable",
      });
      expect(gitCredentials.verifyGitTransportOwner).not.toHaveBeenCalled();
      expect(commands.sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

const linkedRouteFixtures = (["be", "fe"] as const).map((dirName) => ({
  dirName,
  ...fixtureRoute(dirName),
}));

function frozenLinkedRoutes(s: Scaffold) {
  return linkedRouteFixtures.map((repo) => ({
    ...repo,
    credentialProjectId: s.linkedIds[repo.dirName],
  }));
}

describe("Manager-task coordinator linked workspace", () => {
  it("does not rebuild linked checkouts or advertise them for a scratch restart without birth evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const linked = await scaffold(db);

      const s = await scaffoldTask(db, {
        accountId: linked.accountId,
        userId: linked.userId,
        coordinatorState: "unknown",
        withWorker: true,
        workerState: "unknown",
      });
      await db
        .update(projects)
        .set({
          repoUrl: null,
          defaultBranch: null,
          gitProvider: null,
          managerRoleId: s.coordinatorRoleId,
        })
        .where(eq(projects.id, s.projectId));
      await updateTaskPolicy(db, s.taskId, {
        kind: "manager",
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
      await db
        .update(agents)
        .set({
          executionRepo: { kind: "scratch", projectId: s.projectId, readOnly: false },
          executionProjectId: s.projectId,
        })
        .where(eq(agents.taskId, s.taskId));
      await db.insert(projectLinks).values(
        Object.values(linked.linkedIds).map((targetProjectId) => ({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId,
        })),
      );
      vi.mocked(runtimeHasCapability).mockReturnValue(false);
      await respawnAgent(db, s.coordinator.id);
      const spawn = vi
        .mocked(commands.sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .find((command) => command.type === "SpawnAgent");
      expect(spawn?.type).toBe("SpawnAgent");
      if (spawn?.type !== "SpawnAgent") throw new Error("spawn missing");
      expect(spawn.gitConfig ?? null).toBeNull();
      expect(spawn.linkedRepos ?? []).toHaveLength(0);
      expect(spawn.initialPrompt).not.toContain("[linked repositories]");
      expect(spawn.initialPrompt).toContain("userHandle:");
      expect(spawn.files.some((file) => file.path.includes("loop"))).toBe(true);
      const { signMcpJwt } = await import("@/server/mcp/auth");
      expect(vi.mocked(signMcpJwt).mock.calls.at(-1)?.[0].role).toBe("coordinator");
      if (!s.worker) throw new Error("worker fixture missing");
      vi.mocked(commands.sendRuntimeCommand).mockClear();
      await respawnAgent(db, s.worker.id);
      const workerSpawn = vi
        .mocked(commands.sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .find((command) => command.type === "SpawnAgent");
      if (workerSpawn?.type !== "SpawnAgent") throw new Error("worker spawn missing");
      expect(workerSpawn.linkedRepos ?? []).toHaveLength(0);
      expect(workerSpawn.files.some((file) => file.path.includes("loop"))).toBe(false);
      expect(workerSpawn.initialPrompt).not.toContain("Task coordination contract");
      expect(vi.mocked(signMcpJwt).mock.calls.at(-1)?.[0].role).toBe("worker");
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.runtimeId).toBe(
        linked.runtimeId,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager linked workspace final dispatch fence", () => {
  it.each(["unchanged", "link", "repository", "owner", "host", "authority", "validator"] as const)(
    "revalidates frozen owners at the send boundary: %s",
    async (change) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const linked = await scaffold(db);
        const s = await scaffoldTask(db, {
          accountId: linked.accountId,
          userId: linked.userId,
          withWorker: false,
        });
        await db
          .update(projects)
          .set({
            repoUrl: null,
            defaultBranch: null,
            gitProvider: null,
            managerRoleId: s.coordinatorRoleId,
          })
          .where(eq(projects.id, s.projectId));
        await updateTaskPolicy(db, s.taskId, { kind: "manager" });
        const targetId = linked.linkedIds.be;
        if (!targetId) throw new Error("Linked target missing");
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: targetId,
        });
        const owners = [{ credentialProjectId: targetId, dirName: "be", ...fixtureRoute("be") }];
        if (change === "link")
          await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, s.projectId));
        if (change === "repository")
          await db
            .update(projects)
            .set({ repoUrl: "https://github.com/o/repointed" })
            .where(eq(projects.id, targetId));
        if (change === "owner")
          await db
            .update(projects)
            .set({ forgeRepoId: fixtureRoute("other").verifiedOwner.repositoryId })
            .where(eq(projects.id, targetId));
        if (change === "host")
          await db
            .update(projects)
            .set({
              repoUrl: "https://github.com/o/host",
              defaultBranch: "main",
              gitProvider: "github",
            })
            .where(eq(projects.id, s.projectId));
        if (change === "authority") await updateTaskPolicy(db, s.taskId, { kind: "regular" });
        if (change === "validator")
          await db
            .update(roles)
            .set({ isValidator: true })
            .where(eq(roles.id, s.coordinatorRoleId));
        const dispatch = vi.fn();
        const attempt = dispatchSpawnFenced(
          db,
          {
            taskId: s.taskId,
            agentId: s.coordinator.id,
            executionGeneration: 0,
            expectedRuntimeId: linked.runtimeId,
            expectedManagerAuthority: true,
            linkedRepoOwners: owners,
          },
          dispatch,
        );
        if (change === "unchanged") {
          await expect(attempt).resolves.toBeUndefined();
          expect(dispatch).toHaveBeenCalledOnce();
        } else {
          await expect(attempt).rejects.toMatchObject({
            name: "SessionSupersededError",
            ...(change === "owner" ? { message: "Linked repository identity changed" } : {}),
          });
          expect(dispatch).not.toHaveBeenCalled();
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("the manager spawn", () => {
  it("carries the checkouts on legacy firstStart and names both directories in the prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const caller = taskOrchestrationRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const started = await startManagerAndFlush(caller, {
        projectId: s.hostId,
        slug: "manager",
        commandId: crypto.randomUUID(),
        adapterType: "claude",
        model: "opus",
        effort: undefined,
        runtimeId: s.runtimeId,
      });

      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, started.task.id), eq(taskEffects.effectKind, "runtime_spawn")),
        );
      expect(effect?.payload).toMatchObject({
        firstStart: true,
        firstStartLinkedRepos: frozenLinkedRoutes(s),
      });
      const startCall = vi
        .mocked(respawnAgent)
        .mock.calls.find(
          ([, agentId, opts]) => agentId === started.agentId && opts?.firstStart === true,
        );
      expect(startCall?.[2]?.firstStartLinkedRepos).toMatchObject(frozenLinkedRoutes(s));

      const spawn = vi
        .mocked(commands.sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .find((command) => command.type === "SpawnAgent");
      expect(spawn?.linkedRepos).toEqual([
        {
          authScheme:
            (await envelopeForProject(db, s.linkedIds.be ?? "")) == null ? null : "github_token",
          dirName: "be",
          ...fixtureRoute("be"),
          gitToken: await envelopeForProject(db, s.linkedIds.be ?? ""),
          defaultBranch: "main",
        },
        {
          authScheme:
            (await envelopeForProject(db, s.linkedIds.fe ?? "")) == null ? null : "github_token",
          dirName: "fe",
          ...fixtureRoute("fe"),
          gitToken: await envelopeForProject(db, s.linkedIds.fe ?? ""),
          defaultBranch: "main",
        },
      ]);
      // Repo-less host: still no git config, still a scratch workspace.
      expect(spawn?.gitConfig ?? null).toBeNull();
      expect(spawn?.initialPrompt).toContain("[linked repositories]");
      expect(spawn?.initialPrompt).toContain(
        "- ./be — project be, https://github.com/o/be, branch main",
      );
      expect(spawn?.initialPrompt).toContain(
        "- ./fe — project fe, https://github.com/o/fe, branch main",
      );

      const prompt = await buildManagerContext(db, {
        projectId: s.hostId,
        creatorId: s.userId,
        linkedRepos: spawn?.linkedRepos ?? [],
      });
      expect(prompt).toContain("[linked repositories]");
      expect(prompt).toContain("- ./be — project be, https://github.com/o/be, branch main");
      expect(prompt).toContain("- ./fe — project fe, https://github.com/o/fe, branch main");
      expect(prompt).not.toContain("token-be");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a covered link's coverage fence on the manager spawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      await installFakeCoverage(db);
      const s = await scaffold(db);
      const beId = s.linkedIds.be ?? "";
      const integrationId = await seedFakeIntegration(db, { accountId: s.accountId });
      await coverRepository(db, {
        integrationId,
        accountId: s.accountId,
        repoUrl: "https://github.com/o/be",
        forgeRepoId: fixtureRoute("be").verifiedOwner.repositoryId,
      });
      await db.delete(secrets).where(eq(secrets.scopeId, beId));
      const caller = taskOrchestrationRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      await startManagerAndFlush(caller, {
        projectId: s.hostId,
        slug: "manager",
        commandId: crypto.randomUUID(),
        adapterType: "claude",
        model: "opus",
        effort: undefined,
        runtimeId: s.runtimeId,
      });

      const [integration] = await db
        .select({
          lifecycleRevision: accountIntegrations.lifecycleRevision,
          accessRevision: accountIntegrations.accessRevision,
        })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, integrationId));
      const [effect] = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "runtime_spawn"));
      const linkedRepos = (
        effect?.payload as {
          firstStartLinkedRepos: {
            dirName: string;
            coverageFence: import("@/lib/connection-label").CoverageFence | null;
          }[];
        }
      ).firstStartLinkedRepos;
      expect(linkedRepos).toMatchObject(frozenLinkedRoutes(s));
      expect(linkedRepos.map((r) => [r.dirName, r.coverageFence])).toEqual([
        ["be", { integrationId, ...integration }],
        ["fe", null],
      ]);
    } finally {
      uninstallFakeCoverage();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a manager on an uncovered repository until the user fixes it and starts again", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db, { hostRepo: true });
      await db.delete(secrets).where(eq(secrets.scopeId, s.hostId));
      const caller = taskOrchestrationRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      await expect(
        startManagerAndFlush(caller, {
          projectId: s.hostId,
          slug: "manager",
          commandId: crypto.randomUUID(),
          adapterType: "claude",
          model: "opus",
          effort: undefined,
          runtimeId: s.runtimeId,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: NO_CREDENTIAL_MESSAGE });
      expect(executeSpawnWorker).not.toHaveBeenCalled();
      const owners = await db
        .select({
          state: agents.state,
          errorType: agents.errorType,
          message: agents.lastErrorMessage,
        })
        .from(agents);
      expect(owners).toEqual([]);
      expect(await db.select().from(tasks)).toEqual([]);

      // Fixing the token and starting again is the user's action: it spawns and
      // clears the marker.
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: s.hostId,
        plaintext: "restored-token",
      });
      await startManagerAndFlush(caller, {
        projectId: s.hostId,
        slug: "manager",
        commandId: crypto.randomUUID(),
        adapterType: "claude",
        model: "opus",
        effort: undefined,
        runtimeId: s.runtimeId,
      });
      expect(
        vi
          .mocked(commands.sendRuntimeCommand)
          .mock.calls.filter((call) => call[1].type === "SpawnAgent"),
      ).toHaveLength(1);
      const [recovered] = await db
        .select({ state: agents.state, errorType: agents.errorType })
        .from(agents);
      expect(recovered).toEqual({ state: "working", errorType: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function convertLinkedFixture(
  db: TestDb,
  fixture: Scaffold,
  shared = false,
  branch = "frozen-main",
) {
  vi.stubEnv("UNC_TASK_REPOSITORY_EXECUTION", "1");
  const be = fixture.linkedIds.be;
  if (!be) throw new Error("Linked project missing");
  // Keep the focus on one repository-bearing link. The other linked project
  // has no converted repository; it is not part of this checkout.
  if (!shared)
    await db
      .delete(projectLinks)
      .where(
        and(
          eq(projectLinks.sourceProjectId, fixture.hostId),
          eq(projectLinks.targetProjectId, fixture.linkedIds.fe ?? ""),
        ),
      );
  const fake = await installFakeCoverage(db);
  const old = fixtureRoute("be");
  const next = fixtureRoute("other");
  const attach = (route: typeof old, name: string, branch: string, projectId = be) =>
    db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId: fixture.accountId,
        projectId,
        name,
        defaultBranch: branch,
        state: "attached",
        origin: route.verifiedOwner.forgeOrigin,
        gitProvider: route.verifiedOwner.provider,
        repoUrl: route.repoUrl,
        forgeRepoId: route.verifiedOwner.repositoryId,
      }),
    );
  const original = await attach(old, "origin", branch);
  const alternate = await attach(next, "alternate", "another-main");
  if (shared) await attach(old, "origin", "frozen-release", fixture.linkedIds.fe ?? "");
  const install = async (label: string, externalId: string) => {
    const id = ulid();
    await db.insert(accountIntegrations).values({
      id,
      accountId: fixture.accountId,
      provider: "github_app",
      externalId,
      displayName: label,
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: { metadata: "read", contents: "write", workflows: "write" },
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [old, next].map(({ repoUrl, verifiedOwner }) => {
        const path = new URL(repoUrl).pathname.slice(1);
        return { repoId: verifiedOwner.repositoryId, key: path, fullName: path };
      }),
    });
    for (const route of [old, next]) {
      await coverRepository(db, {
        integrationId: id,
        accountId: fixture.accountId,
        repoUrl: route.repoUrl,
        forgeRepoId: route.verifiedOwner.repositoryId,
      });
    }
    return id;
  };
  const oldWinner = await install("original authority", "1919");
  return {
    fake,
    oldWinner,
    original,
    switch: async () => {
      await db.transaction((tx) =>
        setDefaultProjectRemote(tx, {
          accountId: fixture.accountId,
          projectId: be,
          id: alternate.id,
        }),
      );
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "revoked" })
        .where(eq(accountIntegrations.id, oldWinner));
      return install("wake authority", "2020");
    },
    expected: [
      { dirName: "be", ...old, defaultBranch: original.defaultBranch },
      ...(shared ? [{ dirName: "fe", ...old, defaultBranch: "frozen-release" }] : []),
    ],
  };
}

function attachHostRepo(db: TestDb, { accountId, hostId }: Scaffold) {
  const { repoUrl, verifiedOwner } = fixtureRoute("product");
  return db.transaction((tx) =>
    insertProjectRemote(tx, {
      accountId,
      projectId: hostId,
      defaultBranch: "main",
      state: "attached",
      origin: verifiedOwner.forgeOrigin,
      gitProvider: verifiedOwner.provider,
      repoUrl,
      forgeRepoId: verifiedOwner.repositoryId,
    }),
  );
}

it("captures a linked read-only checkout even when its default requires signed commits", async () => {
  const { db, pglite } = await createTestDatabase();
  const rules = vi.spyOn(RuntimeGitProvider.prototype, "branchRules").mockResolvedValue({
    requiresSignedCommits: true,
  });
  try {
    const s = await scaffold(db);
    const { original, oldWinner, expected } = await convertLinkedFixture(db, s);
    const ref = { accountId: s.accountId, projectId: original.projectId, remoteId: original.id };
    expect(await refreshRemoteBranchRules(db, ref)).toBe(true);
    expect(rules).toHaveBeenCalledExactlyOnceWith(original.defaultBranch);
    const caller = taskOrchestrationRouter.createCaller({
      db,
      session: { user: { id: s.userId }, session: {} },
    } as never);
    const started = await startManagerAndFlush(caller, {
      projectId: s.hostId,
      slug: "manager",
      commandId: crypto.randomUUID(),
      adapterType: "claude",
      model: "opus",
      effort: undefined,
      runtimeId: s.runtimeId,
    });
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, started.task.id), eq(taskEffects.effectKind, "runtime_spawn")),
      );
    expect(effect?.payload).toMatchObject({ firstStartLinkedRepos: expected });
    const spawn = vi
      .mocked(commands.sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .find((command) => command.type === "SpawnAgent");
    expect(spawn).toMatchObject({ linkedRepos: expected });
    expect(spawn?.gitConfig).toBeUndefined();
    expect(spawn?.initialPrompt).toContain(
      "- ./be — project be, https://github.com/o/be, branch frozen-main",
    );

    await db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "revoked" })
      .where(eq(accountIntegrations.id, oldWinner));
    expect(
      await resolveLinkedRepoWorkspaces(db, {
        hostProject: await hostProject(db, s.hostId),
        runtimeId: s.runtimeId,
      }),
    ).toEqual([]);
  } finally {
    rules.mockRestore();
    uninstallFakeCoverage();
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  }
});

describe("manager start on an idle runtime", () => {
  async function sleepRuntime(db: TestDb, runtimeId: string) {
    await db
      .update(runtimes)
      .set({
        status: "idle",
        activeConnectionId: null,
        activeConnectionSeq: null,
        capabilities: [],
      })
      .where(eq(runtimes.id, runtimeId));
    vi.mocked(authorityForRuntime).mockReturnValue(null);
  }

  async function startManager(db: TestDb, s: Scaffold) {
    const caller = taskOrchestrationRouter.createCaller({
      db,
      session: { user: { id: s.userId }, session: {} },
    } as never);
    return startManagerAndFlush(caller, {
      projectId: s.hostId,
      slug: "manager",
      commandId: crypto.randomUUID(),
      adapterType: "claude",
      model: "opus",
      runtimeId: s.runtimeId,
    });
  }

  async function pendingStarts(db: TestDb) {
    return db.select().from(taskEffects).where(eq(taskEffects.state, "pending"));
  }

  it("pins the first start to the idle runtime and dispatches it after the handshake", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      await sleepRuntime(db, s.runtimeId);
      // No live socket to ask: the persisted handshake capabilities decide.
      vi.mocked(runtimeHasCapability).mockReturnValue(false);
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");

      const started = await startManager(db, s);
      expect(started.spawned).toBe(true);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      const [manager] = await db.select().from(agents).where(eq(agents.id, started.agentId));
      expect(manager?.runtimeId).toBe(s.runtimeId);
      const owners = (await pendingStarts(db)).filter(
        (effect) => effect.effectKind === "runtime_spawn",
      );
      expect(owners).toHaveLength(1);
      const owner = owners[0];
      if (!owner) throw new Error("Durable manager spawn missing");
      expect(owner.runtimeId).toBe(s.runtimeId);
      const payload = owner.payload as {
        firstStart: boolean;
        firstStartLinkedRepos: { dirName: string }[];
      };
      expect(payload.firstStart).toBe(true);
      expect(payload.firstStartLinkedRepos).toMatchObject(frozenLinkedRoutes(s));
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "db_repair")),
      ).toEqual([]);
      const { hasRuntimeDueWork } = await import("@/server/runtime/idle");
      expect(await hasRuntimeDueWork(db, s.runtimeId, new Date(Date.now() + 5_000))).toBe(true);
      const [setup] = await db.select().from(taskStates).where(eq(taskStates.taskId, owner.taskId));
      expect(setup?.phase).toBe("execute");

      // A second message before the handshake queues behind the pending start:
      // the task composer sees its pending start.
      const starting = selectManagerAgent(await resolveAgentSliceRows(db, owner.taskId));
      expect(starting).toMatchObject({ state: "unknown", hasProcess: false, startPending: true });
      expect(starting?.startPending).toBe(true);
      await expect(startManager(db, s)).resolves.toMatchObject({
        agentId: started.agentId,
        spawned: false,
      });
      const queued = await taskOrchestrationRouter
        .createCaller({ db, session: { user: { id: s.userId }, session: {} } } as never)
        .sendCoordinatorInput({
          taskId: await managerTaskId(db, s.hostId),
          projectId: s.hostId,
          commandId: crypto.randomUUID(),
          text: "second",
        });
      expect(queued.commandOutcome).toMatchObject({ state: "accepted" });
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        (await db.select().from(pendingAgentInputs)).filter((input) => input.kind === "user_chat"),
      ).toHaveLength(1);
      expect(
        (await pendingStarts(db)).filter((effect) => effect.effectKind === "runtime_spawn"),
      ).toMatchObject([{ id: owner.id, spawnIncarnationId: owner.spawnIncarnationId }]);

      // The waker starts the process; its handshake installs a session.
      const authority = sessionAuthority(s.runtimeId, crypto.randomUUID(), 1);
      await db
        .update(runtimes)
        .set({ activeConnectionId: authority.connectionId, activeConnectionSeq: 1 })
        .where(eq(runtimes.id, s.runtimeId));
      await connectTestRuntime(db, s.runtimeId, { session: authority });
      vi.mocked(authorityForRuntime).mockImplementation((id) =>
        id === s.runtimeId ? authority : null,
      );
      vi.mocked(runtimeHasCapability).mockReturnValue(true);
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      await runEffectSweep(db, {
        effectIds: [owner.id],
        limit: 1,
        now: new Date(Date.now() + 5_000),
      });
      const spawns = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
      expect(spawns).toHaveLength(1);
      const [, spawned] = spawns[0] ?? [];
      expect(spawned).toMatchObject({ type: "SpawnAgent", linkedRepos: linkedRouteFixtures });
      expect(
        spawned?.type === "SpawnAgent"
          ? spawned.files.map((file) => file.path.split("/").slice(1).join("/"))
          : [],
      ).toEqual(["wireframe/schema.json", "loop/schema.json"]);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, owner.id));
      expect(settled?.state).toBe("succeeded");
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, owner.taskId));
      expect(state?.phase).toBe("execute");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    "legacy",
    "legacy_cleanup_busy",
    "legacy_reissue_cleanup_busy",
    "legacy_cutover",
    "legacy_cutover_conflicting_proof",
    "legacy_cutover_attempted",
    "legacy_cutover_missing_witness",
    "legacy_cutover_shared_repo",
    "legacy_cutover_ambiguous_expiry",
    "legacy_cutover_cleanup_busy",
    "legacy_cutover_reissue_cleanup_busy",
    "legacy_cutover_renamed_before_wake",
    "legacy_cutover_renamed_after_mark",
    "legacy_cutover_witness_drift",
    "switched_default",
    "edited_branch",
    "revoked_after_mark",
    "retired_host",
    "host_attached_after_mark",
    "explicit_empty",
    "missing",
  ] as const)(
    "reconciles an idle manager's later respawn from its birth evidence: %s",
    async (variant) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffold(db, { hostRepo: variant === "retired_host" });
        const migrating = variant.startsWith("legacy_cutover");
        const shared =
          variant === "legacy_cutover_shared_repo" || variant === "legacy_cutover_ambiguous_expiry";
        const opaqueSuccessor = variant === "legacy_reissue_cleanup_busy";
        const editBranch = variant === "edited_branch" || variant === "revoked_after_mark";
        const reissuing =
          variant === "legacy_cutover_reissue_cleanup_busy" ||
          opaqueSuccessor ||
          variant === "edited_branch";
        const cleanupBusy =
          variant === "legacy_cutover_cleanup_busy" || variant === "legacy_cleanup_busy";
        if (migrating) {
          if (!shared)
            await db
              .delete(projectLinks)
              .where(
                and(
                  eq(projectLinks.sourceProjectId, s.hostId),
                  eq(projectLinks.targetProjectId, s.linkedIds.fe ?? ""),
                ),
              );
          await db
            .update(projects)
            .set({ defaultBranch: "frozen-main" })
            .where(eq(projects.id, s.linkedIds.be ?? ""));
          if (shared) {
            const route = fixtureRoute("be");
            await db
              .update(projects)
              .set({
                repoUrl: route.repoUrl,
                forgeRepoId: route.verifiedOwner.repositoryId,
                defaultBranch: "frozen-release",
              })
              .where(eq(projects.id, s.linkedIds.fe ?? ""));
          }
        }
        let converted =
          variant === "switched_default" ||
          editBranch ||
          variant === "retired_host" ||
          variant === "host_attached_after_mark"
            ? await convertLinkedFixture(db, s, false, editBranch ? "main" : undefined)
            : null;
        if (variant === "retired_host") {
          const remote = await attachHostRepo(db, s);
          const target = { accountId: s.accountId, projectId: s.hostId, id: remote.id };
          expect(
            await resolveLinkedRepoWorkspaces(db, {
              hostProject: await hostProject(db, s.hostId),
              runtimeId: s.runtimeId,
            }),
          ).toEqual([]);
          await db.transaction((tx) => retireProjectRemote(tx, target, "retiring"));
          expect(
            await resolveLinkedRepoWorkspaces(db, {
              hostProject: await hostProject(db, s.hostId),
              runtimeId: s.runtimeId,
            }),
          ).toEqual([]);
          await db.transaction((tx) => retireProjectRemote(tx, target, "retired"));
          expect(await hostProject(db, s.hostId)).toMatchObject({ repoUrl: remote.repoUrl });
        }
        if (variant === "explicit_empty")
          await db.delete(projectLinks).where(eq(projectLinks.sourceProjectId, s.hostId));
        const first = await startManager(db, s);
        const [firstOwner] = (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "runtime_spawn",
        );
        if (!firstOwner) throw new Error("First spawn missing");
        const [originalAgent] = await db.select().from(agents).where(eq(agents.id, first.agentId));
        expect(firstOwner.state).toBe("succeeded");
        if (variant === "retired_host" || variant === "host_attached_after_mark") {
          expect(firstOwner.payload).toMatchObject({ firstStartLinkedRepos: converted?.expected });
          const [originalWitness] = await db
            .select()
            .from(spawnCredentialWitnesses)
            .where(eq(spawnCredentialWitnesses.effectId, firstOwner.id));
          expect(originalWitness?.repoExpiries).toMatchObject([
            {
              remote: { linkedDirectory: "be", witness: { anchor: { projectId: s.linkedIds.be } } },
            },
          ]);
          const firstSpawn = vi
            .mocked(commands.sendRuntimeCommand)
            .mock.calls.map(([, command]) => command)
            .find((command) => command.type === "SpawnAgent");
          expect(firstSpawn).toMatchObject({
            type: "SpawnAgent",
            linkedRepos: converted?.expected,
          });
          if (firstSpawn?.type !== "SpawnAgent") throw new Error("First spawn command missing");
          expect(firstSpawn.gitConfig ?? null).toBeNull();
        }
        const freshLegacyToken =
          variant === "legacy_cleanup_busy"
            ? await seedProjectGitToken(db, {
                accountId: s.accountId,
                projectId: s.linkedIds.be ?? "",
                plaintext: "current-wake-token",
              })
            : undefined;
        let freshLegacyRequests = 0;
        if (opaqueSuccessor) {
          const projectId = s.linkedIds.be ?? "";
          const credentials = await fixtureCredentials(db, Object.values(s.linkedIds));
          const rotated = await sealTestSecret(
            db,
            s.accountId,
            "rotated-legacy-token",
            gitTokenBinding(fixtureRoute("be").repoUrl),
          );
          setGitCredentialResolverForTests((_db, request) => {
            const base = credentials.get(request.projectId ?? "");
            if (!base) throw new Error("Missing legacy credential fixture");
            if (request.projectId !== projectId) return Promise.resolve(base);
            if (request.fresh) freshLegacyRequests++;
            return Promise.resolve({
              ...base,
              expiresAt: new Date(Date.now() + 30_000),
              envelope: request.fresh ? rotated.envelope : base.envelope,
            });
          });
        }
        if (migrating) {
          const [oldWitness] = await db
            .select()
            .from(spawnCredentialWitnesses)
            .where(eq(spawnCredentialWitnesses.effectId, firstOwner.id));
          expect(oldWitness?.repoExpiries).toEqual([
            { repoUrl: fixtureRoute("be").repoUrl, expiresAt: null },
            ...(shared ? [{ repoUrl: fixtureRoute("be").repoUrl, expiresAt: null }] : []),
          ]);
          if (variant === "legacy_cutover_conflicting_proof" && oldWitness) {
            await db
              .update(spawnCredentialWitnesses)
              .set({
                repoExpiries: [
                  ...oldWitness.repoExpiries,
                  { repoUrl: fixtureRoute("be").repoUrl, expiresAt: new Date().toISOString() },
                ],
              })
              .where(eq(spawnCredentialWitnesses.commandId, oldWitness.commandId));
          }
          if (variant === "legacy_cutover_missing_witness")
            await db
              .delete(spawnCredentialWitnesses)
              .where(eq(spawnCredentialWitnesses.effectId, firstOwner.id));
          converted = await convertLinkedFixture(db, s, shared);
          if (reissuing || variant === "legacy_cutover_ambiguous_expiry")
            converted.fake.credentialLifetimeMs = 30_000;
        }
        if (editBranch && converted) {
          expect(firstOwner.payload).toMatchObject({ firstStartLinkedRepos: converted.expected });
          await db
            .insert(instanceSettings)
            .values({ key: "github_app", value: fakeStoredGithubApp(s.userId) });
          await saveStableBranch(db, s.userId, converted.original);
          expect(
            await resolveLinkedRepoWorkspaces(db, {
              hostProject: await hostProject(db, s.hostId),
              runtimeId: s.runtimeId,
            }),
          ).toMatchObject([
            {
              ...fixtureRoute("be"),
              dirName: "be",
              defaultBranch: "stable/v2",
              credentialProjectId: s.linkedIds.be,
            },
          ]);
          converted.fake.credentialLifetimeMs = 30_000;
        }
        const wakeWinner =
          variant === "edited_branch" ? converted?.oldWinner : await converted?.switch();
        const rename = () =>
          db
            .update(projects)
            .set({ slug: "backend-renamed" })
            .where(eq(projects.id, s.linkedIds.be ?? ""));
        if (variant === "legacy_cutover_renamed_before_wake") await rename();
        if (variant === "explicit_empty") {
          await db.insert(projectLinks).values({
            id: ulid(),
            accountId: s.accountId,
            sourceProjectId: s.hostId,
            targetProjectId: s.linkedIds.be ?? "",
          });
        }
        if (variant === "missing") {
          await db
            .update(taskEffects)
            .set({
              payload: sql`${taskEffects.payload} - 'firstStartLinkedRepos'`,
            })
            .where(eq(taskEffects.id, firstOwner.id));
        }
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            runtimeSpawnTerminalIncarnationId: sql`${agents.turnIncarnationId}`,
          })
          .where(eq(agents.id, first.agentId));
        await sleepRuntime(db, s.runtimeId);
        const { sendRuntimeCommand } = await import("@/server/runtime/commands");
        vi.mocked(sendRuntimeCommand).mockClear();
        const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
        let acceptedSpawns = 0;
        const transmitted: {
          id: string;
          incarnation: string;
          linked: Extract<RuntimeCommandBody, { type: "SpawnAgent" }>["linkedRepos"];
        }[] = [];
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          if (args[1].type === "SpawnAgent") {
            const id = args[4];
            if (!id || !args[1].spawnIncarnationId)
              throw new Error("Missing durable command identity");
            transmitted.push({
              id,
              incarnation: args[1].spawnIncarnationId,
              linked: args[1].linkedRepos,
            });
            if (
              transmitted.length === 1 &&
              (reissuing || variant === "legacy_cutover_ambiguous_expiry")
            ) {
              await reportSpawn(db, args[1], false, fixtureRoute("be").repoUrl);
              return ack;
            }
            if (
              (cleanupBusy && transmitted.length === 1) ||
              (reissuing && transmitted.length === 2)
            ) {
              throw new commands.CommandAckRejectedError(
                id,
                "workspace cleanup is in progress",
                "workspace_cleanup_in_progress",
              );
            }
            acceptedSpawns++;
            await reportSpawn(db, args[1], true);
          }
          return ack;
        });

        const respawned = await startManager(db, s);
        expect(respawned.agentId).toBe(first.agentId);
        expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
        const [owner] = (await pendingStarts(db)).filter(
          (effect) => effect.effectKind === "runtime_spawn",
        );
        expect(owner).toBeDefined();
        expect(
          (await db.select().from(tasks).where(eq(tasks.id, firstOwner.taskId)))[0]?.runtimeId,
        ).toBe(s.runtimeId);
        expect((owner?.payload as { firstStart?: boolean }).firstStart).not.toBe(true);
        const { hasRuntimeDueWork } = await import("@/server/runtime/idle");
        expect(await hasRuntimeDueWork(db, s.runtimeId, new Date(Date.now() + 5_000))).toBe(true);
        const authority = sessionAuthority(s.runtimeId, crypto.randomUUID(), 1);
        await connectTestRuntime(db, s.runtimeId, { session: authority });
        vi.mocked(authorityForRuntime).mockImplementation((id) =>
          id === s.runtimeId ? authority : null,
        );
        const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
        if (!owner) throw new Error("Ordinary respawn repair missing");
        if (variant === "legacy_cutover_attempted") {
          const { runtimeSpawnAttemptFromEffect } =
            await import("@/server/task-state/effects/runtime-spawn");
          const attempt = runtimeSpawnAttemptFromEffect(owner);
          await db.insert(spawnCredentialWitnesses).values({
            commandId: attempt.commandId,
            rootCommandId: attempt.commandId,
            effectId: attempt.effectId,
            taskId: attempt.taskId,
            agentId: attempt.agentId,
            runtimeId: attempt.runtimeId,
            generation: attempt.executionGeneration,
            incarnation: attempt.spawnIncarnationId,
            kind: "start",
            repoExpiries: [{ repoUrl: fixtureRoute("be").repoUrl, expiresAt: null }],
          });
        }
        const revoke = vi.fn(async () => {
          await db
            .delete(projectLinks)
            .where(
              and(
                eq(projectLinks.sourceProjectId, s.hostId),
                eq(projectLinks.targetProjectId, s.linkedIds.be ?? ""),
              ),
            );
        });
        const attach = vi.fn(async () => {
          await attachHostRepo(db, s);
        });
        const afterMark =
          variant === "revoked_after_mark"
            ? revoke
            : variant === "host_attached_after_mark"
              ? attach
              : variant === "legacy_cutover_renamed_after_mark"
                ? async () => {
                    await rename();
                  }
                : variant === "legacy_cutover_witness_drift"
                  ? async () => {
                      await db
                        .update(spawnCredentialWitnesses)
                        .set({
                          repoExpiries: sql`jsonb_set(${spawnCredentialWitnesses.repoExpiries}, '{0,remote,linkedDirectory}', '"other-directory"')`,
                        })
                        .where(eq(spawnCredentialWitnesses.effectId, owner.id));
                    }
                  : undefined;
        await runEffectSweep(db, {
          effectIds: [owner.id],
          limit: 1,
          afterRuntimeDispatchMarked: afterMark,
        });
        await flushBackgroundWork();
        const readWake = async () =>
          (await db.select().from(taskEffects).where(eq(taskEffects.id, owner.id)))[0];
        const retryWake = async () => {
          const pending = await readWake();
          expect(pending).toMatchObject({ state: "pending", dispatchedAt: null });
          if (!pending) throw new Error("Missing pending wake");
          await runEffectSweep(db, {
            effectIds: [owner.id],
            limit: 1,
            now: new Date(
              Math.max(
                Date.now(),
                pending.availableAt.getTime(),
                pending.retryNotBefore?.getTime() ?? 0,
              ),
            ),
          });
          await flushBackgroundWork();
        };
        if (reissuing) {
          const rotated = await readWake();
          expect(
            (rotated?.payload as { credentialReissueRoot?: string }).credentialReissueRoot,
          ).toBe(transmitted[0]?.id);
          await retryWake();
          expect(transmitted[1]?.incarnation).not.toBe(transmitted[0]?.incarnation);
          expect(transmitted[1]?.linked).not.toEqual(transmitted[0]?.linked);
        }
        if (cleanupBusy || reissuing) {
          const rejected = transmitted.at(-1);
          await retryWake();
          if (opaqueSuccessor) {
            expect(transmitted).toHaveLength(2);
            expect(freshLegacyRequests).toBe(1);
            expect(acceptedSpawns).toBe(0);
            return;
          }
          expect(transmitted.at(-1)).toEqual(rejected);
        }
        if (variant === "legacy_cutover_ambiguous_expiry") {
          expect(transmitted).toHaveLength(1);
          expect(acceptedSpawns).toBe(0);
          expect((await readWake())?.payload).not.toHaveProperty("credentialReissueRoot");
          const witnesses = await db
            .select()
            .from(spawnCredentialWitnesses)
            .where(eq(spawnCredentialWitnesses.effectId, owner.id));
          expect(witnesses).toHaveLength(1);
          expect(witnesses[0]?.reissued).toBe(false);
          expect(converted?.fake.issued).toHaveLength(2);
          return;
        }
        const spawns = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SpawnAgent");
        if (
          variant === "revoked_after_mark" ||
          variant === "host_attached_after_mark" ||
          variant === "missing" ||
          variant === "legacy_cutover_conflicting_proof" ||
          variant === "legacy_cutover_attempted" ||
          variant === "legacy_cutover_missing_witness" ||
          variant === "legacy_cutover_witness_drift"
        ) {
          expect(revoke).toHaveBeenCalledTimes(variant === "revoked_after_mark" ? 1 : 0);
          expect(attach).toHaveBeenCalledTimes(variant === "host_attached_after_mark" ? 1 : 0);
          expect(spawns).toHaveLength(afterMark ? 1 : 0);
          expect(acceptedSpawns).toBe(0);
          if (migrating) expect(converted?.fake.issued).toHaveLength(afterMark ? 1 : 0);
          return;
        }
        expect(spawns).toHaveLength(reissuing ? 3 : cleanupBusy ? 2 : 1);
        expect(acceptedSpawns).toBe(1);
        expect(spawns[0]?.[0]).toBe(s.runtimeId);
        const command = spawns.at(-1)?.[1];
        if (command?.type !== "SpawnAgent") throw new Error("Respawn command missing");
        expect(command.gitConfig ?? null).toBeNull();
        expect(command.linkedRepos ?? []).toMatchObject(
          converted?.expected ?? (variant === "explicit_empty" ? [] : linkedRouteFixtures),
        );
        if (freshLegacyToken)
          expect(command.linkedRepos?.[0]?.gitToken).toEqual(freshLegacyToken.envelope);
        if (converted) {
          expect(
            converted.fake.issued.map((issue) => [issue.integrationId, issue.forgeRepoId]),
          ).toEqual([
            ...(migrating ? [] : [[converted.oldWinner, "101"]]),
            ...(editBranch
              ? [
                  [converted.oldWinner, "101"],
                  [converted.oldWinner, "101"],
                ]
              : []),
            [wakeWinner, "101"],
            ...(shared || reissuing ? [[wakeWinner, "101"]] : []),
          ]);
        }
        expect(command.initialPrompt).toBe(originalAgent?.promptSnapshot);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, owner.id)))[0]?.state,
        ).toBe("succeeded");
      } finally {
        uninstallFakeCoverage();
        setGitCredentialResolverForTests(null);
        vi.unstubAllEnvs();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("formatLinkedRepoPromptBlock", () => {
  it("is empty when there is nothing linked, so a plain collab project pays nothing", () => {
    expect(formatLinkedRepoPromptBlock([])).toBe("");
  });
});

describe("linked credential expiry metadata", () => {
  it("retains per-repo expiry and requests fresh credentials for a replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db);
      const byProject = await fixtureCredentials(db, Object.values(s.linkedIds));
      const expiry = new Date(Date.now() + 30_000);
      const freshExpiry = new Date(Date.now() + 3600_000);
      const requests: boolean[] = [];
      setGitCredentialResolverForTests((_db, request) => {
        requests.push(request.fresh === true);
        const base = byProject.get(request.projectId ?? "");
        if (!base) throw new Error("Missing linked credential fixture");
        return Promise.resolve({ ...base, expiresAt: request.fresh ? freshExpiry : expiry });
      });
      const host = await hostProject(db, s.hostId);
      const original = await resolveLinkedRepoWorkspaces(db, {
        hostProject: host,
        runtimeId: s.runtimeId,
      });
      expect(original.map((r) => r.expiresAt)).toEqual([expiry, expiry]);
      const replacement = await resolveLinkedRepoWorkspaces(db, {
        hostProject: host,
        runtimeId: s.runtimeId,
        fresh: true,
      });
      expect(replacement.map((r) => r.expiresAt)).toEqual([freshExpiry, freshExpiry]);
      expect(requests).toEqual([false, false, true, true]);
    } finally {
      setGitCredentialResolverForTests(null);
      await destroyTestDatabase(pglite);
    }
  });
});

async function fixtureCredentials(db: TestDb, projectIds: string[]) {
  return new Map(
    await Promise.all(
      projectIds.map(
        async (projectId) =>
          [
            projectId,
            await resolveGitCredential(db, { projectId, op: "fetch", actor: null }),
          ] as const,
      ),
    ),
  );
}

describe("manager first-start credential reissue", () => {
  it.each([
    "success",
    "second_expiry",
    "ambiguous",
    "restart_linked",
    "restart_main",
    "restart_second_expiry",
  ] as const)("bounds manager checkout expiry: %s", async (outcome) => {
    const { db, pglite } = await createTestDatabase();
    const errors = vi.spyOn(console, "error");
    try {
      const s = await scaffold(db);
      const restart = outcome.startsWith("restart_");
      const main = outcome === "restart_main";
      const failedRoute = fixtureRoute(main ? "host" : "be");
      if (main) {
        registerForgeRepo(s.accountId, "host");
        await db
          .update(projects)
          .set({
            repoUrl: failedRoute.repoUrl,
            gitProvider: failedRoute.verifiedOwner.provider,
            forgeRepoId: failedRoute.verifiedOwner.repositoryId,
            defaultBranch: "main",
          })
          .where(eq(projects.id, s.hostId));
        await seedProjectGitToken(db, {
          accountId: s.accountId,
          projectId: s.hostId,
          plaintext: "host-token",
        });
      }
      const failedProjectId = main ? s.hostId : (s.linkedIds.be ?? "");
      const byProject = await fixtureCredentials(db, [
        ...Object.values(s.linkedIds),
        ...(main ? [s.hostId] : []),
      ]);
      const replacementToken = (
        await sealTestSecret(
          db,
          s.accountId,
          "renewed-manager-token",
          gitTokenBinding(failedRoute.repoUrl),
        )
      ).envelope;
      const requests: string[] = [];
      setGitCredentialResolverForTests((_db, request) => {
        requests.push(`${request.projectId ?? ""}:${String(request.fresh === true)}`);
        const base = byProject.get(request.projectId ?? "");
        if (!base) throw new Error("Missing manager credential fixture");
        return Promise.resolve(
          request.projectId !== failedProjectId
            ? base
            : {
                ...base,
                envelope: request.fresh ? replacementToken : base.envelope,
                expiresAt: new Date(
                  Date.now() + (request.fresh && !outcome.endsWith("second_expiry") ? 60_000 : -1),
                ),
              },
        );
      });
      let calls = 0;
      const linkedBytes: string[] = [];
      const commands: Extract<
        import("@/server/runtime/protocol").RuntimeCommandBody,
        { type: "SpawnAgent" }
      >[] = [];
      const { sendRuntimeCommand } = await import("@/server/runtime/commands");
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
      let firstOwner: typeof taskEffects.$inferSelect | undefined;
      let rearmedBeforeAck: typeof taskEffects.$inferSelect | undefined;
      let rootBeforeAck: typeof spawnCredentialWitnesses.$inferSelect | undefined;
      let assignmentBeforeAck: (typeof pendingAgentInputs.$inferSelect)[] = [];
      let ownerAfterStaleSignal: typeof taskEffects.$inferSelect | undefined;
      const immediate = outcome === "success" || outcome === "second_expiry";
      const readSpawnEffect = async () =>
        (await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_spawn")))[0];
      const pendingAssignment = () =>
        db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.kind, "task_assignment"));
      const assignmentSends = () =>
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.flatMap(([, command]) => (command.type === "SendInput" ? [command] : []));
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        const ack = await acceptRuntimeCommand(...args);
        if (command.type !== "SpawnAgent") return ack;
        calls += 1;
        commands.push(command);
        linkedBytes.push(
          JSON.stringify(command.linkedRepos?.find((repo) => repo.dirName === "fe")?.gitToken),
        );
        if (outcome === "ambiguous")
          throw new CommandAckLostError({
            runtimeId: s.runtimeId,
            commandId: args[4] ?? newWireCommandId(),
            commandType: "SpawnAgent",
            dispatchedAt: new Date(),
            message: "ACK lost",
          });
        if (restart && calls === 1) return ack;
        const first = calls === 1;
        if (immediate && first) firstOwner = await readSpawnEffect();
        const original = commands[0];
        if (immediate && !first && original) {
          await reportSpawn(db, original, true);
          await reportSpawn(db, original, false, failedRoute.repoUrl);
          ownerAfterStaleSignal = await readSpawnEffect();
        }
        const succeeds =
          outcome === "success" || outcome === "restart_linked" || outcome === "restart_main";
        await reportSpawn(
          db,
          command,
          !first && succeeds,
          main
            ? command.gitConfig?.repoUrl
            : command.linkedRepos?.find((repo) => repo.dirName === "be")?.repoUrl,
          main ? "/tmp/repos/host/manager" : undefined,
        );
        if (immediate && first) {
          // The original socket ACK cannot return until SpawnFailed has
          // committed the rotated owner and its original witness.
          rearmedBeforeAck = await readSpawnEffect();
          [rootBeforeAck] = await db.select().from(spawnCredentialWitnesses);
          assignmentBeforeAck = await pendingAssignment();
          if (outcome === "second_expiry" && rearmedBeforeAck) {
            // Exercise the terminal retry racing ahead of the first ACK.
            await runEffectSweep(db, { effectIds: [rearmedBeforeAck.id], limit: 1 });
          }
        }
        return ack;
      });
      const caller = taskOrchestrationRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const operation = startManagerAndFlush(caller, {
        projectId: s.hostId,
        slug: "manager",
        commandId: crypto.randomUUID(),
        adapterType: "claude",
        model: "opus",
        runtimeId: s.runtimeId,
      });
      if (restart) {
        const admitted = await operation;
        expect(admitted.spawned).toBe(true);
        const firstCommand = commands[0];
        if (!firstCommand) throw new Error("Initial admission missing");
        const [owner] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "runtime_spawn"));
        if (!owner) throw new Error("Durable owner missing");
        await expect(
          startManagerAndFlush(caller, {
            projectId: s.hostId,
            slug: "manager",
            commandId: crypto.randomUUID(),
            adapterType: "claude",
            model: "opus",
            runtimeId: s.runtimeId,
          }),
        ).resolves.toMatchObject({ agentId: admitted.agentId, spawned: false });
        const [admittedAgent] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, Number(owner.agentId)));
        expect(admittedAgent?.turnIncarnationId).toBe(owner.spawnIncarnationId);

        await db
          .update(taskEffects)
          .set({ dispatchInstanceId: crypto.randomUUID() })
          .where(eq(taskEffects.id, owner.id));
        // The original request has ended. A replacement session owns recovery.
        const authority = sessionAuthority(s.runtimeId, crypto.randomUUID(), 1);
        await connectTestRuntime(db, s.runtimeId, { session: authority });
        vi.mocked(authorityForRuntime).mockImplementation((id) =>
          id === s.runtimeId ? authority : null,
        );
        await reportSpawn(
          db,
          firstCommand,
          false,
          main
            ? firstCommand.gitConfig?.repoUrl
            : firstCommand.linkedRepos?.find((repo) => repo.dirName === "be")?.repoUrl,
        );
        const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
        await runEffectSweep(db, { effectIds: [owner.id], limit: 1 });
        expect(calls).toBe(2);
        const secondCommand = commands[1];
        expect(secondCommand?.spawnIncarnationId).not.toBe(firstCommand.spawnIncarnationId);
        expect(secondCommand?.executionGeneration).toBe(firstCommand.executionGeneration);
        const [replacement] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, owner.id));
        expect(replacement?.state).toBe(outcome === "restart_second_expiry" ? "dead" : "succeeded");
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, owner.taskId));
        expect(state?.phase).toBe(outcome === "restart_second_expiry" ? "closed" : "execute");
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "db_repair")),
        ).toEqual([]);
        await runEffectSweep(db, { effectIds: [owner.id], limit: 1 });
        expect(calls).toBe(2);
        expect(linkedBytes[0]).toBe(linkedBytes[1]);
      } else if (outcome === "success") {
        const admitted = await operation;
        expect(calls).toBe(2);
        const [retryOwner] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "runtime_spawn"));
        const retryPayload = retryOwner?.payload as {
          credentialReissueRoot?: string;
          credentialReissueRepo?: string;
        };
        expect(retryPayload.credentialReissueRoot).toBeTypeOf("string");
        expect(retryPayload.credentialReissueRepo).toBeTypeOf("string");
        expect(linkedBytes[0]).toBe(linkedBytes[1]);
        const secondCommand = commands[1];
        const [send] = assignmentSends();
        expect(assignmentSends()).toHaveLength(1);
        if (!secondCommand || !send?.deliveryAttemptId) throw new Error("Missing assignment send");
        expect(send.expectedSpawnIncarnationId).toBe(secondCommand.spawnIncarnationId);
        expect(await pendingAssignment()).toMatchObject([
          {
            id: assignmentBeforeAck[0]?.id,
            deliveryAttemptId: send.deliveryAttemptId,
            sentSpawnIncarnationId: secondCommand.spawnIncarnationId,
          },
        ]);
        await reportManagerSignal(db, secondCommand.agentId, {
          type: "AgentStateChanged",
          agentId: secondCommand.agentId,
          executionGeneration: secondCommand.executionGeneration,
          spawnIncarnationId: secondCommand.spawnIncarnationId,
          turnEpoch: 0,
          state: { newState: "working" },
          startedDeliveryId: send.deliveryAttemptId,
        });
        await reportSpawn(db, secondCommand, true);
        if (retryOwner) await runEffectSweep(db, { effectIds: [retryOwner.id], limit: 1 });
        await flushBackgroundWork();
        expect(calls).toBe(2);
        expect(assignmentSends()).toHaveLength(1);
        expect(await pendingAssignment()).toEqual([]);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, admitted.task.id));
        expect(task?.initialAssignmentHandedOffAt).toBeInstanceOf(Date);
        const transcript = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, admitted.task.id), eq(events.eventType, "SystemInput")));
        expect(transcript).toHaveLength(1);
      } else if (outcome === "ambiguous") {
        await expect(operation).resolves.toMatchObject({ spawned: true });
        expect(calls).toBe(1);
      } else {
        await operation;
        expect(calls).toBe(2);
        const [terminal] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "runtime_spawn"));
        expect(terminal?.state).toBe("dead");
        expect(terminal?.lastError).toContain("expired");
        expect(assignmentSends()).toEqual([]);
      }
      if (immediate) {
        expect(firstOwner?.spawnIncarnationId).toBe(commands[0]?.spawnIncarnationId);
        expect(rearmedBeforeAck).toMatchObject({
          id: firstOwner?.id,
          state: "pending",
          spawnIncarnationId: commands[1]?.spawnIncarnationId,
          executionGeneration: commands[0]?.executionGeneration,
        });
        expect(rootBeforeAck).toMatchObject({
          effectId: firstOwner?.id,
          incarnation: firstOwner?.spawnIncarnationId,
          reissued: true,
        });
        expect(ownerAfterStaleSignal).toMatchObject({
          id: firstOwner?.id,
          state: "leased",
          spawnIncarnationId: commands[1]?.spawnIncarnationId,
        });
        expect(assignmentBeforeAck).toHaveLength(1);
        expect(assignmentBeforeAck[0]?.dispatchClaimedAt).toBeNull();
        const postludeErrors = errors.mock.calls.flatMap(([label, error]) =>
          label === "[background] first start spawn and assignment:" && error instanceof Error
            ? [error.message]
            : [],
        );
        if (outcome === "success") expect(postludeErrors).toEqual([]);
        else expect(postludeErrors).toEqual(["expired"]);
      }
      expect(requests.filter((request) => request.endsWith(":true"))).toHaveLength(
        outcome === "ambiguous" ? 0 : 1,
      );
      if (outcome !== "ambiguous") expect(requests.at(-1)).toBe(`${failedProjectId}:true`);
      function failedCheckout(command: (typeof commands)[number] | undefined) {
        return main
          ? command?.gitConfig
          : command?.linkedRepos?.find((repo) => repo.dirName === "be");
      }
      expect(failedCheckout(commands[0])).toMatchObject({
        ...failedRoute,
        gitToken: byProject.get(failedProjectId)?.envelope,
      });
      if (!main) {
        expect(commands[0]?.linkedRepos?.[1]).toMatchObject({
          ...fixtureRoute("fe"),
          dirName: "fe",
          gitToken: byProject.get(s.linkedIds.fe ?? "")?.envelope,
        });
      }
      if (outcome !== "ambiguous") {
        expect(failedCheckout(commands[1])).toMatchObject({
          ...failedRoute,
          gitToken: replacementToken,
        });
        expect(commands[1]?.initialPrompt).toBe(commands[0]?.initialPrompt);
        if (!main) {
          expect(commands[1]?.linkedRepos).toMatchObject(linkedRouteFixtures);
          expect(commands[1]?.linkedRepos?.[1]).toEqual(commands[0]?.linkedRepos?.[1]);
        }
      }
      if (outcome === "success" || outcome === "restart_second_expiry") {
        const canonical = await readSpawnEffect();
        if (!canonical) throw new Error("Canonical launch missing");
        const canonicalState = outcome === "success" ? "succeeded" : "dead";
        const [manager] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, Number(canonical.agentId)));
        if (!manager) throw new Error("Manager missing");
        if (outcome === "success") {
          expect(canonical.state).toBe("succeeded");
          const replacementWitness = (
            await db
              .select()
              .from(spawnCredentialWitnesses)
              .where(eq(spawnCredentialWitnesses.effectId, canonical.id))
          ).find((w) => w.incarnation === canonical.spawnIncarnationId);
          if (!replacementWitness) throw new Error("Replacement credential witness missing");
          // A consumed successor on the same effect is not the consumed root.
          await db
            .update(taskEffects)
            .set({
              payload: sql`jsonb_set(${taskEffects.payload}, '{credentialReissueRoot}', to_jsonb(${replacementWitness.commandId}::text))`,
            })
            .where(eq(taskEffects.id, canonical.id));
          const { loadScratchManagerLinkedRepos } = await import("@/server/engine/linked-repos");
          await expect(
            loadScratchManagerLinkedRepos(db, {
              agent: manager,
              hostProject: await hostProject(db, s.hostId),
              runtimeId: s.runtimeId,
              prepareCredentials: false,
            }),
          ).rejects.toThrow("requires reconciliation");
          await db
            .update(taskEffects)
            .set({ payload: canonical.payload })
            .where(eq(taskEffects.id, canonical.id));
          await db
            .update(agents)
            .set({
              state: "unknown",
              pid: null,
              runtimeSpawnTerminalIncarnationId: sql`${agents.turnIncarnationId}`,
            })
            .where(eq(agents.id, manager.id));
        }
        setGitCredentialResolverForTests((_db, request) => {
          const base = byProject.get(request.projectId ?? "");
          if (!base) throw new Error("Missing manager credential fixture");
          return Promise.resolve(
            request.projectId === failedProjectId
              ? { ...base, envelope: replacementToken, expiresAt: new Date(Date.now() + 60_000) }
              : base,
          );
        });
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          const ack = await acceptRuntimeCommand(...args);
          if (args[1].type === "SpawnAgent") {
            calls += 1;
            const [retired] = await db
              .select()
              .from(taskEffects)
              .where(eq(taskEffects.id, canonical.id));
            expect(retired?.state).toBe(canonicalState);
            expect(args[1].spawnIncarnationId).not.toBe(canonical.spawnIncarnationId);
            expect(args[1].linkedRepos).toMatchObject(linkedRouteFixtures);
            expect(failedCheckout(args[1])?.gitToken).toEqual(replacementToken);
            await reportSpawn(db, args[1], true);
          }
          return ack;
        });
        if (outcome === "restart_second_expiry") {
          await caller.sendCoordinatorInput({
            taskId: await managerTaskId(db, s.hostId),
            projectId: s.hostId,
            commandId: crypto.randomUUID(),
            text: "retry after checkout credentials are restored",
          });
          await flushBackgroundWork();
        }
        await caller.respawnAgent({
          projectId: s.hostId,
          taskId: canonical.taskId,
          agentId: manager.id,
          commandId: crypto.randomUUID(),
        });
        await flushBackgroundWork();
        const { runEffectSweep } = await import("@/server/task-state/effects/dispatcher");
        const repairs = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "db_repair"));
        const dueAt = new Date(
          Math.max(
            Date.now(),
            ...repairs.map((effect) =>
              Math.max(effect.availableAt.getTime(), effect.retryNotBefore?.getTime() ?? 0),
            ),
          ),
        );
        await runEffectSweep(db, {
          kinds: ["agent_spawn_request", "runtime_wake", "runtime_spawn", "db_repair"],
          now: dueAt,
          limit: 10,
        });
        await flushBackgroundWork();
        expect(calls).toBe(3);
        const [newOwner] = (await db.select().from(taskEffects)).filter(
          (e) =>
            (e.effectKind === "runtime_spawn" || e.effectKind === "runtime_wake") &&
            e.id !== canonical.id,
        );
        if (!newOwner) throw new Error("Replacement launch missing");
        expect(newOwner.state).toBe("succeeded");
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, canonical.id)))[0]?.state,
        ).toBe(canonicalState);
        if (outcome === "success") expect(assignmentSends()).toHaveLength(1);
        const [state] = await db.select().from(taskStates);
        expect(state?.phase).toBe("execute");
      }
    } finally {
      errors.mockRestore();
      setGitCredentialResolverForTests(null);
      await destroyTestDatabase(pglite);
    }
  });
});

describe("project repository warm-up", () => {
  it("sends sealed PrepareRepo to the connected manager candidate without a task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db, { hostRepo: true });
      const { warmProjectRepository } = await import("@/server/engine/project-repo-warmup");
      vi.mocked(commands.sendRuntimeCommand).mockClear();
      await warmProjectRepository(db, {
        projectId: s.hostId,
        accountId: s.accountId,
        createdBy: s.userId,
        repoUrl: "https://github.com/o/product",
      });
      expect(commands.sendRuntimeCommand).toHaveBeenCalledWith(
        s.runtimeId,
        expect.objectContaining({
          type: "PrepareRepo",
          repoUrl: "https://github.com/o/product",
          authScheme: "github_token",
        }),
        5_000,
        expect.any(Object),
        undefined,
        undefined,
        expect.any(Function),
      );
      const command = vi.mocked(commands.sendRuntimeCommand).mock.calls[0]?.[1];
      if (command?.type !== "PrepareRepo") throw new Error("PrepareRepo missing");
      expect(command.verifiedOwner).toEqual(fixtureRoute("product").verifiedOwner);
      expect(command.gitToken).toMatchObject({ v: 2 });
      expect(await db.select().from(taskEffects)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("skips disconnected candidates and swallows dispatch failures", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffold(db, { hostRepo: true });
      const { warmProjectRepository } = await import("@/server/engine/project-repo-warmup");
      const input = {
        projectId: s.hostId,
        accountId: s.accountId,
        createdBy: s.userId,
        repoUrl: "https://github.com/o/product",
      };
      vi.mocked(commands.sendRuntimeCommand).mockClear();
      await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, s.runtimeId));
      await warmProjectRepository(db, input);
      expect(commands.sendRuntimeCommand).not.toHaveBeenCalled();
      await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, s.runtimeId));
      vi.mocked(commands.sendRuntimeCommand).mockRejectedValueOnce(new Error("private diagnostic"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {
        // Keep intentionally swallowed diagnostics out of test output.
      });
      try {
        await expect(warmProjectRepository(db, input)).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          `[project.create] repository warm-up skipped for ${s.hostId}`,
        );
      } finally {
        warn.mockRestore();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["credential timeout", "ACK timeout", "dispatch error"] as const)(
    "creates a repository project despite warm-up %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      const credentials = await import("@/server/git/credentials");
      const validation = await import("@/server/git/validate-project-credentials");
      const branchRules = await import("@/server/git/branch-rules");
      const { projectRouter } = await import("@/server/trpc/routers/project");
      const entered = Promise.withResolvers<undefined>();
      const heldCredential =
        Promise.withResolvers<Awaited<ReturnType<typeof resolveGitCredential>>>();
      const heldAck =
        Promise.withResolvers<Awaited<ReturnType<typeof commands.sendRuntimeCommand>>>();
      const validate = vi.spyOn(validation, "validateProjectGitCredentials").mockResolvedValue({
        login: null,
        email: null,
        repoId: fixtureRoute("product").verifiedOwner.repositoryId,
      });
      const refresh = vi
        .spyOn(branchRules, "refreshProjectBranchRules")
        .mockResolvedValue(undefined);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      let credentialSpy: { mockRestore: () => void } | undefined;
      try {
        const s = await scaffold(db, { hostRepo: true });
        const repoUrl = "https://github.com/o/product";
        const credential = await resolveGitCredential(db, {
          projectId: s.hostId,
          op: "fetch",
          actor: { userId: s.userId },
        });
        const gitToken = await sealTestSecret(
          db,
          s.accountId,
          "warm-pat",
          gitTokenBinding(repoUrl),
        );
        vi.mocked(commands.sendRuntimeCommand).mockClear();
        if (failure === "credential timeout") {
          credentialSpy = vi
            .spyOn(credentials, "resolveGitCredential")
            .mockImplementationOnce(() => {
              entered.resolve(undefined);
              return heldCredential.promise;
            });
        } else {
          const send = vi.mocked(commands.sendRuntimeCommand);
          const normalSend = send.getMockImplementation();
          send.mockImplementation((...args) => {
            if (args[1].type !== "PrepareRepo") {
              if (!normalSend) throw new Error("Runtime fixture missing");
              return normalSend(...args);
            }
            entered.resolve(undefined);
            if (failure === "dispatch error")
              return Promise.reject(new Error("private runtime diagnostic"));
            return heldAck.promise;
          });
        }
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        const creation = projectRouter
          .createCaller({
            db,
            session: { user: { id: s.userId }, session: {} },
          } as never)
          .createForAccount({
            accountId: s.accountId,
            slug: "warm-failure",
            repoUrl,
            gitProvider: "github",
            defaultBranch: "main",
            gitToken,
          });
        await entered.promise;
        await vi.advanceTimersByTimeAsync(10_000);
        const project = await creation;
        expect(project).toMatchObject({ slug: "warm-failure", repoUrl });
        expect(warn).toHaveBeenCalledWith(
          `[project.create] repository warm-up skipped for ${project?.id}`,
        );
        if (failure === "credential timeout") {
          heldCredential.resolve(credential);
          await vi.advanceTimersByTimeAsync(0);
          expect(
            vi
              .mocked(commands.sendRuntimeCommand)
              .mock.calls.filter(([, command]) => command.type === "PrepareRepo"),
          ).toEqual([]);
        } else if (failure === "ACK timeout") {
          expect(vi.mocked(commands.sendRuntimeCommand).mock.calls[0]?.[2]).toBe(5_000);
          heldAck.resolve({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: newWireCommandId(),
            accepted: true,
          });
          await vi.advanceTimersByTimeAsync(0);
        }
      } finally {
        vi.useRealTimers();
        credentialSpy?.mockRestore();
        warn.mockRestore();
        refresh.mockRestore();
        validate.mockRestore();
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("manager admission before process launch", () => {
  it("queues the first chat and relays progress while a single spawn reservation prepares", async () => {
    const { db, pglite } = await createTestDatabase();
    const { flushBackgroundWork } = await import("@/server/engine/background");
    const hub = await import("@/server/ui/hub");
    const publish = vi.spyOn(hub, "publishUiTaskRaw").mockResolvedValue(undefined);
    try {
      const s = await scaffold(db, { hostRepo: true });
      const { acceptRuntimeCommand } = await import("../helpers/runtime-command-mocks");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { identifiedRuntimeSignal, testSignalContext } =
        await import("../helpers/runtime-signal");
      const { events } = await import("@/server/db/schema");
      vi.mocked(commands.sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      const caller = taskOrchestrationRouter.createCaller({
        db,
        session: { user: { id: s.userId }, session: {} },
      } as never);
      const input = {
        projectId: s.hostId,
        slug: "manager",
        commandId: crypto.randomUUID(),
        adapterType: "claude",
        model: "opus",
        runtimeId: s.runtimeId,
      } as const;
      const admitted = await startManagerAndFlush(caller, input);
      const retry = await Promise.all([
        startManagerAndFlush(caller, input),
        startManagerAndFlush(caller, { ...input, commandId: crypto.randomUUID() }),
      ]);
      expect(retry.map((r) => r.agentId)).toEqual([admitted.agentId, admitted.agentId]);
      const [agent] = await db.select().from(agents).where(eq(agents.id, admitted.agentId));
      if (!agent?.turnIncarnationId) throw new Error("Spawn identity missing");
      expect(agent.pid).toBeNull();
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, admitted.task.id));
      expect(state?.phase).toBe("execute");
      const effects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, admitted.task.id));
      const owner = effects.find((e) => e.effectKind === "runtime_spawn");
      if (!owner) throw new Error("Spawn owner missing");
      expect(effects.filter((e) => e.effectKind === "runtime_spawn")).toHaveLength(1);
      expect(effects.filter((e) => e.effectKind === "db_repair")).toHaveLength(0);
      await caller.sendCoordinatorInput({
        taskId: await managerTaskId(db, s.hostId),
        projectId: s.hostId,
        commandId: crypto.randomUUID(),
        text: "first message",
      });
      await flushBackgroundWork();
      expect(
        (await db.select().from(events)).filter((e) => e.eventType === "UserChat"),
      ).toHaveLength(1);
      expect(
        (await db.select().from(pendingAgentInputs)).filter((input) => input.kind === "user_chat"),
      ).toHaveLength(1);
      const sent = vi.mocked(commands.sendRuntimeCommand).mock.calls.map((call) => call[1]);
      expect(sent.filter((command) => command.type === "SpawnAgent")).toHaveLength(1);
      const spawn = sent.find((command) => command.type === "SpawnAgent");
      if (!spawn) throw new Error("Spawn command missing");
      const beforeProgress = await db.select().from(events);
      publish.mockClear();
      await handleRuntimeSignal(
        {
          type: "SpawnProgress",
          agentId: String(agent.id),
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          phase: "cloning",
          percent: 42,
        },
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: authorityForRuntime(s.runtimeId)?.connectionId,
          sessionAuthority: authorityForRuntime(s.runtimeId),
          signalId: crypto.randomUUID(),
        }),
      );
      expect(publish).toHaveBeenCalledTimes(1);
      expect(JSON.parse(publish.mock.calls[0]?.[2] ?? "{}")).toMatchObject({
        type: "spawnProgress",
        phase: "cloning",
        percent: 42,
      });
      expect(await db.select().from(events)).toEqual(beforeProgress);
      await reportSpawn(db, spawn, true, undefined, "/tmp/manager-first");
      await flushBackgroundWork();
      const [running] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, admitted.task.id));
      expect(running?.phase).toBe("execute");
      expect(
        (await db.select().from(events)).filter((e) => e.eventType === "TaskExecutionStarted"),
      ).toHaveLength(1);
      const commandsAfter = vi
        .mocked(commands.sendRuntimeCommand)
        .mock.calls.map((call) => call[1]);
      expect(commandsAfter.filter((command) => command.type === "SpawnAgent")).toHaveLength(1);
      const deliveries = commandsAfter
        .filter((command) => command.type === "SendInput")
        .filter((command) => command.text.includes("first message"));
      expect(deliveries).toHaveLength(1);
      const delivered = deliveries[0];
      if (!delivered) throw new Error("Input dispatch missing");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "InputSent",
          agentId: String(agent.id),
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          turnEpoch: 0,
          text: delivered.text,
          triggeringEventId: delivered.triggeringEventId,
          timestamp: new Date().toISOString(),
        }),
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: authorityForRuntime(s.runtimeId)?.connectionId,
          sessionAuthority: authorityForRuntime(s.runtimeId),
          signalId: crypto.randomUUID(),
        }),
      );
      expect(
        (await db.select().from(events)).filter((e) => e.eventType === "InputSent"),
      ).toHaveLength(1);
    } finally {
      await flushBackgroundWork();
      publish.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
