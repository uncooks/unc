import * as metadata from "@/server/git/project-repository-metadata";
import {
  insertProjectRemote,
  retireProjectRemote,
  setDefaultProjectRemote,
} from "@/server/git/project-remotes";
import { projectRepositoryMetadata } from "@/server/git/project-repository-metadata";
import * as warmup from "@/server/engine/project-repo-warmup";
import * as validation from "@/server/git/validate-project-credentials";
import * as branchRules from "@/server/git/branch-rules";
import { flushBackgroundWork } from "@/server/engine/background";
import { sealTestSecret } from "../helpers/secrets";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { afterEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import {
  documentKinds,
  memoryKinds,
  members,
  onboardingProgress,
  projects,
  roles,
  taskLabels,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { projectRouter } from "@/server/trpc/routers/project";
import { playbookRouter } from "@/server/trpc/routers/playbook";
import { playbookSource, setPlaybookSourceForTests } from "@/server/playbooks/source";
import type { Playbook } from "@/server/playbooks/schema";
import { MANAGER_DEFAULT_AGENT } from "@/server/engine/manager";
import {
  observeTestDatabase,
  createTestDatabase,
  destroyTestDatabase,
  type TestDb,
} from "../helpers/db";
import { seedAccount } from "../helpers/secrets";
import { createTestRuntime } from "../helpers/runtime-fixtures";

afterEach(() => {
  setPlaybookSourceForTests(undefined);
});

interface Env {
  db: TestDb;
  accountId: string;
  userId: string;
}

async function withAccount(
  run: (env: Env, observe: () => ReturnType<typeof observeTestDatabase>) => Promise<void>,
) {
  const { db, pglite } = await createTestDatabase();
  try {
    const accountId = ulid();
    await seedAccount(db, { id: accountId, slug: `a-${accountId.slice(0, 8).toLowerCase()}` });
    const userId = ulid();
    await db
      .insert(users)
      .values({ id: userId, name: "t", email: `u-${userId.slice(0, 8)}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: accountId,
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    await run({ db, accountId, userId }, () => observeTestDatabase(pglite));
  } finally {
    await destroyTestDatabase(pglite);
  }
}

function ctx(db: TestDb, userId: string) {
  return { db, session: { user: { id: userId }, session: {} } } as never;
}

type CreateInput = Parameters<ReturnType<typeof projectRouter.createCaller>["createForAccount"]>[0];

async function create(env: Env, input: Partial<Omit<CreateInput, "accountId">>) {
  const project = await projectRouter
    .createCaller(ctx(env.db, env.userId))
    .createForAccount({ accountId: env.accountId, slug: "p", ...input });
  if (!project) throw new Error("project not created");
  return project.id;
}

async function createWithRepository(env: Env, input: Partial<CreateInput> = {}) {
  const repoUrl = "https://github.com/o/r";
  return create(env, {
    repoUrl,
    defaultBranch: "main",
    gitProvider: "github",
    gitToken: await sealTestSecret(env.db, env.accountId, "test-pat", gitTokenBinding(repoUrl)),
    ...input,
  });
}

async function roleNames(db: TestDb, projectId: string) {
  return (await db.select().from(roles).where(eq(roles.projectId, projectId)))
    .map((r) => r.name)
    .sort();
}

async function workflowShapes(db: TestDb, projectId: string) {
  const roleRows = await db.select().from(roles).where(eq(roles.projectId, projectId));
  const roleName = new Map(roleRows.map((r) => [r.id, r.name]));
  const rows = await db
    .select()
    .from(workflows)
    .where(and(eq(workflows.projectId, projectId), isNull(workflows.deletedAt)))
    .orderBy(asc(workflows.position));
  const participants = await db.select().from(workflowRoles);
  return rows
    .filter((wf) => !wf.isManagerWorkflow)
    .map((wf) => ({
      name: wf.name,
      coordinator: roleName.get(wf.coordinatorRoleId),
      participants: participants
        .filter((p) => p.workflowId === wf.id)
        .map((p) => roleName.get(p.roleId))
        .sort(),
      defaultValidator: wf.defaultValidatorRoleId ? roleName.get(wf.defaultValidatorRoleId) : null,
      isGoal: wf.isGoalWorkflow,
      isCollab: wf.isCollabWorkflow,
    }));
}

async function kindNames(db: TestDb, projectId: string) {
  const names = async <T extends { name: string }>(rows: Promise<T[]>) =>
    (await rows).map((row) => row.name).sort();
  return {
    memory: await names(db.select().from(memoryKinds).where(eq(memoryKinds.projectId, projectId))),
    document: await names(
      db.select().from(documentKinds).where(eq(documentKinds.projectId, projectId)),
    ),
    labels: (
      await db
        .select()
        .from(taskLabels)
        .where(eq(taskLabels.projectId, projectId))
        .orderBy(asc(taskLabels.position))
    ).map((l) => l.name),
  };
}

describe("project creation", () => {
  it("seeds only reserved kinds when opted out", async () => {
    await withAccount(async (env) => {
      const bare = await create(env, { slug: "bare", defaultKinds: false });
      expect(await kindNames(env.db, bare)).toEqual({
        memory: ["unc"],
        document: ["canvas", "general"],
        labels: [],
      });
    });
  });

  it("installs goal with the feature and solo workflows it requires, sharing roles", async () => {
    await withAccount(async (env) => {
      const projectId = await createWithRepository(env, { playbookIds: ["goal"] });
      expect(await workflowShapes(env.db, projectId)).toEqual([
        {
          name: "feature",
          coordinator: "lead",
          participants: ["developer", "tester", "validator"],
          defaultValidator: "validator",
          isGoal: false,
          isCollab: false,
        },
        {
          name: "solo",
          coordinator: "engineer",
          participants: ["validator"],
          defaultValidator: "validator",
          isGoal: false,
          isCollab: false,
        },
        {
          name: "goal",
          coordinator: "goalie",
          participants: ["performance-validator", "security-validator", "validator"],
          defaultValidator: "validator",
          isGoal: true,
          isCollab: false,
        },
      ]);
      expect(await roleNames(env.db, projectId)).toEqual(
        [
          "Manager",
          "developer",
          "engineer",
          "goalie",
          "lead",
          "performance-validator",
          "security-validator",
          "tester",
          "validator",
        ].sort(),
      );
      // No runtimes on the account: every tier falls back to the Manager's default.
      const [validator] = await env.db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, projectId), eq(roles.name, "validator")));
      expect(validator).toMatchObject({ isValidator: true, agent: MANAGER_DEFAULT_AGENT });
      // The Manager role holds only prompt additions; its built-in prompt is `manager.md`.
      const [manager] = await env.db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, projectId), eq(roles.name, "Manager")));
      expect(manager).toMatchObject({
        systemPrompt: "",
        agent: { type: "claude", model: "opus" },
      });
    });
  });

  it("resolves role tiers against the account's runtime catalog", async () => {
    await withAccount(async (env) => {
      await createTestRuntime(env.db, {
        accountId: env.accountId,
        availableAdapters: [
          {
            id: "codex",
            name: "Codex",
            models: [
              { efforts: [], id: "luna", family: "luna" },
              { efforts: [], id: "sol", family: "sol", tier: "deep" },
              { efforts: [], id: "terra", family: "terra", tier: "fast" },
            ],
          },
        ],
      });
      const projectId = await createWithRepository(env, { playbookIds: ["feature"] });
      const agents = Object.fromEntries(
        (await env.db.select().from(roles).where(eq(roles.projectId, projectId))).map((r) => [
          r.name,
          r.agent,
        ]),
      );
      expect(agents).toMatchObject({
        lead: { type: "codex", model: "sol" },
        validator: { type: "codex", model: "sol" },
        developer: { type: "codex", model: "terra" },
        tester: { type: "codex", model: "terra" },
        Manager: MANAGER_DEFAULT_AGENT,
      });
    });
  });

  it("installs collab and research without a repository and refuses repository-only playbooks", async () => {
    await withAccount(async (env) => {
      const scratch = await create(env, {
        slug: "scratch",
        playbookIds: ["collab", "research"],
      });
      expect((await workflowShapes(env.db, scratch)).map((wf) => [wf.name, wf.isCollab])).toEqual([
        ["collab", true],
        ["research", false],
      ]);
      await expect(
        create(env, { slug: "rejected", playbookIds: ["feature"] }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: 'Playbook "Feature" needs a repository',
      });
      await expect(create(env, { slug: "ghost", playbookIds: ["ghost"] })).rejects.toThrow(
        'Unknown playbook "ghost"',
      );
      expect((await env.db.select().from(projects)).map((p) => p.slug)).toEqual(["scratch"]);
    });
  });

  it("rolls back the project and onboarding when an install fails", async () => {
    await withAccount(async (env) => {
      const good = await playbookSource().get("solo");
      if (!good) throw new Error("solo missing");
      // Bypasses schema validation: a workflow naming a role the playbook lacks.
      const broken: Playbook = {
        ...good,
        id: "broken",
        requiresRepository: false,
        workflow: { ...good.workflow, name: "broken", coordinator: "ghost" },
      };
      setPlaybookSourceForTests({
        list: () => Promise.resolve([broken]),
        get: (id) => Promise.resolve(id === "broken" ? broken : null),
      });
      await env.db
        .insert(onboardingProgress)
        .values({ userId: env.userId, accountId: env.accountId, step: "project", revision: 3 });

      await expect(
        projectRouter.createCaller(ctx(env.db, env.userId)).createForAccount({
          accountId: env.accountId,
          slug: "broken",
          playbookIds: ["broken"],
          onboarding: { revision: 3 },
        }),
      ).rejects.toThrow('unknown role "ghost"');

      expect(await env.db.select().from(projects)).toEqual([]);
      const [progress] = await env.db.select().from(onboardingProgress);
      expect(progress).toMatchObject({ completedAt: null, revision: 3 });
    });
  });
});

describe("installing from Settings", () => {
  it("enables Git on disconnected attachment and never revives stale scalar metadata from history", async () => {
    await withAccount(async (env) => {
      const { db, userId, accountId } = env;
      const projectId = await create(env, {});
      const browser = projectRouter.createCaller(ctx(db, userId));
      const library = playbookRouter.createCaller(ctx(db, userId));
      const get = () => browser.get({ id: projectId });
      const solo = async () =>
        (await library.listForProject({ projectId })).some((p) => p.id === "solo");
      const kinds = await kindNames(db, projectId);
      expect(await solo()).toBe(false);
      expect(await get()).toMatchObject({ repoUrl: null, connection: null });
      const input = {
        projectId,
        accountId,
        gitProvider: "github" as const,
        origin: "https://github.com",
        repoUrl: "https://github.com/team/work",
        defaultBranch: "trunk",
      };
      const remote = await db.transaction((tx) =>
        insertProjectRemote(tx, { ...input, forgeRepoId: "42", state: "attached" }),
      );
      expect(await get()).toMatchObject({
        repoUrl: input.repoUrl,
        defaultBranch: "trunk",
        connection: { ready: false },
      });
      expect(await solo()).toBe(true);
      expect(await kindNames(db, projectId)).toEqual(kinds);
      await expect(library.install({ projectId, playbookId: "solo" })).resolves.toEqual({
        installed: ["solo"],
      });
      await db
        .update(projects)
        .set({
          repoUrl: "https://github.com/team/stale",
          gitProvider: "github",
          defaultBranch: "stale",
          gitTokenLogin: "old-owner",
          webhookId: "stale",
        })
        .where(eq(projects.id, projectId));
      for (const state of ["retiring", "retired"] as const) {
        await db.transaction((tx) => retireProjectRemote(tx, remote, state));
        expect(await solo()).toBe(false);
        expect(await get()).toMatchObject({
          repoUrl: null,
          defaultBranch: null,
          gitProvider: null,
          connection: null,
          gitTokenLogin: null,
        });
        expect(await browser.list()).toMatchObject([{ repoUrl: null, webhookId: null }]);
        await expect(library.install({ projectId, playbookId: "feature" })).rejects.toThrow(
          "needs a repository",
        );
      }
      expect((await workflowShapes(db, projectId)).map((w) => w.name)).toEqual(["solo"]);
    });
  });

  it("reads only remote metadata through authorized browser and playbook callers", async () => {
    await withAccount(async ({ db, accountId, userId }, observe) => {
      const projectId = await create({ db, accountId, userId }, {});
      const input = {
        projectId,
        accountId,
        state: "attached" as const,
        gitProvider: "github" as const,
        origin: "https://github.com",
        defaultBranch: "main",
      };
      await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...input,
          repoUrl: "https://github.com/team/a",
          forgeRepoId: "1",
        }),
      );
      const b = await db.transaction((tx) =>
        insertProjectRemote(tx, {
          ...input,
          name: "second",
          repoUrl: "https://github.com/team/b",
          forgeRepoId: "2",
          defaultBranch: "release",
        }),
      );
      await db.transaction((tx) => setDefaultProjectRemote(tx, b));
      const { db: observed, queries } = observe();
      const browser = projectRouter.createCaller(ctx(observed, userId));
      const library = playbookRouter.createCaller(ctx(observed, userId));
      const mode = vi.spyOn(metadata, "mountedMetadataMode", "get").mockReturnValue("remote-only");
      try {
        const expected = { repoUrl: b.repoUrl, defaultBranch: "release" };
        expect(await browser.get({ id: projectId })).toMatchObject({ ...expected, gitToken: null });
        expect(await browser.list()).toMatchObject([expected]);
        expect(await browser.listForAccount({ accountId })).toMatchObject([expected]);
        expect((await library.listForProject({ projectId })).some((p) => p.id === "solo")).toBe(
          true,
        );
        await expect(library.install({ projectId, playbookId: "solo" })).resolves.toEqual({
          installed: ["solo"],
        });
        await expect(browser.get({ id: ulid() })).rejects.toMatchObject({ code: "NOT_FOUND" });
        for (const q of queries) {
          expect(q.sql).not.toMatch(
            /"projects"\."(?:repo_url|default_branch|git_provider|forge_repo_id|git_token_\w+|webhook_\w+|forge_automation\w*)"/,
          );
          expect(q.params).not.toContain("git-token");
        }
      } finally {
        mode.mockRestore();
      }
    });
  });

  it("requires explicit compatibility for zero rows, never for quarantine, and filters scope", async () => {
    await withAccount(async (env) => {
      const { db, userId, accountId } = env;
      const projectId = await createWithRepository(env);
      const read = async (mode: "remote-only" | "pre-cutover") =>
        (await projectRepositoryMetadata(db, [projectId], mode)).get(projectId);
      expect(await read("remote-only")).toMatchObject({
        hasRepository: false,
        summary: { repoUrl: null },
      });
      expect(await read("pre-cutover")).toMatchObject({
        hasRepository: true,
        summary: { repoUrl: "https://github.com/o/r" },
      });
      await db.transaction((tx) =>
        insertProjectRemote(tx, {
          accountId,
          projectId,
          state: "quarantined",
          forgeRepoId: null,
          gitProvider: "github",
          origin: "https://github.com",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
        }),
      );
      for (const mode of ["remote-only", "pre-cutover"] as const)
        expect(await read(mode)).toMatchObject({
          hasRepository: false,
          summary: { repoUrl: null },
        });
      expect(
        await projectRouter.createCaller(ctx(db, userId)).get({ id: projectId }),
      ).toMatchObject({ gitToken: null, repoUrl: null, connection: null });
      expect(
        (await projectRepositoryMetadata(db, [projectId], "pre-cutover", { accountId: ulid() }))
          .size,
      ).toBe(0);
      async function denied(actor: string) {
        const browser = projectRouter.createCaller(ctx(db, actor));
        const library = playbookRouter.createCaller(ctx(db, actor));
        expect(await browser.list()).toEqual([]);
        await expect(browser.get({ id: projectId })).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(library.listForProject({ projectId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(library.install({ projectId, playbookId: "collab" })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      }
      await denied(ulid());
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, projectId));
      await denied(userId);
    });
  });

  it("batches mixed legacy and attached project lists regardless of page size", async () => {
    await withAccount(async (env, observe) => {
      const { db, userId, accountId } = env;
      await createWithRepository(env);
      async function measure() {
        const { db: observed, queries } = observe();
        const browser = projectRouter.createCaller(ctx(observed, userId));
        const list = await browser.list();
        const cost = queries.length;
        const org = await browser.listForAccount({ accountId });
        expect(org).toHaveLength(list.length);
        for (const row of [...list, ...org]) expect(row.repoUrl).toBeTruthy();
        return [cost, queries.length - cost];
      }
      async function add(slug: string) {
        const projectId = ulid();
        await db.insert(projects).values({ id: projectId, accountId, slug });
        await db.transaction((tx) =>
          insertProjectRemote(tx, {
            projectId,
            accountId,
            state: "attached",
            gitProvider: "github",
            origin: "https://github.com",
            repoUrl: "https://github.com/team/work",
            defaultBranch: "trunk",
            forgeRepoId: "42",
          }),
        );
      }
      await add("first");
      const cost = await measure();
      expect(cost.every((c) => c > 0 && c <= 10)).toBe(true);
      for (const slug of ["second", "third", "fourth", "fifth"]) await add(slug);
      expect(await measure()).toEqual(cost);
    });
  });

  it("adds a workflow and reuses a role the project already has", async () => {
    await withAccount(async (env) => {
      const projectId = await createWithRepository(env, { playbookIds: ["solo"] });
      const playbooks = playbookRouter.createCaller(ctx(env.db, env.userId));
      const [validator] = await env.db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, projectId), eq(roles.name, "validator")));

      expect(await playbooks.install({ projectId, playbookId: "feature" })).toEqual({
        installed: ["feature"],
      });
      const [validatorAfter] = await env.db
        .select()
        .from(roles)
        .where(and(eq(roles.projectId, projectId), eq(roles.name, "validator")));
      expect(validatorAfter?.id).toBe(validator?.id);
      expect((await workflowShapes(env.db, projectId)).map((wf) => wf.name)).toEqual([
        "solo",
        "feature",
      ]);
      expect(
        (await playbooks.listForProject({ projectId })).map((p) => [p.id, p.installed]),
      ).toEqual([
        ["feature", true],
        ["solo", true],
        ["goal", false],
        ["collab", false],
        ["research", false],
        ["garage", false],
      ]);
      await expect(playbooks.install({ projectId, playbookId: "solo" })).rejects.toThrow(
        "already has that workflow",
      );
    });
  });

  it("refuses a reused role that breaks the workflow's validator rules and writes nothing", async () => {
    await withAccount(async (env) => {
      const projectId = await createWithRepository(env);
      await env.db.insert(roles).values({
        id: ulid(),
        projectId,
        name: "validator",
        description: "Not a validator",
        systemPrompt: "x",
        agent: { type: "claude", model: "sonnet" },
        isValidator: false,
      });
      await expect(
        playbookRouter
          .createCaller(ctx(env.db, env.userId))
          .install({ projectId, playbookId: "solo" }),
      ).rejects.toThrow('Cannot add "Solo"');
      expect(await roleNames(env.db, projectId)).toEqual(["Manager", "validator"]);
      const [project] = await env.db.select().from(projects).where(eq(projects.id, projectId));
      const managerWorkflows = await env.db
        .select()
        .from(workflows)
        .where(and(eq(workflows.projectId, projectId), eq(workflows.isManagerWorkflow, true)));
      expect(managerWorkflows).toMatchObject([
        { name: "Manager", coordinatorRoleId: project?.managerRoleId },
      ]);
      expect(managerWorkflows).toHaveLength(1);
      expect(
        await env.db
          .select()
          .from(workflowRoles)
          .where(eq(workflowRoles.workflowId, managerWorkflows[0]?.id ?? "")),
      ).toEqual([]);
      expect(await workflowShapes(env.db, projectId)).toEqual([]);
    });
  });

  it("refuses a playbook whose reused role is the project's Manager role and writes nothing", async () => {
    await withAccount(async (env) => {
      const projectId = await createWithRepository(env);
      const engineer = ulid();
      await env.db.insert(roles).values({
        id: engineer,
        projectId,
        name: "engineer",
        description: "Designated manager",
        systemPrompt: "x",
        agent: { type: "claude", model: "sonnet" },
      });
      await env.db
        .update(projects)
        .set({ managerRoleId: engineer })
        .where(eq(projects.id, projectId));
      await expect(
        playbookRouter
          .createCaller(ctx(env.db, env.userId))
          .install({ projectId, playbookId: "solo" }),
      ).rejects.toThrow(
        'Cannot add "Solo" with this project\'s roles: The Manager role can only coordinate the Manager workflow',
      );
      expect(await workflowShapes(env.db, projectId)).toEqual([]);
    });
  });

  it("filters by repository metadata and rejects an incompatible install without writing workflows", async () => {
    await withAccount(async (env) => {
      const projectId = await create(env, { slug: "scratch" });
      const playbooks = playbookRouter.createCaller(ctx(env.db, env.userId));
      expect((await playbooks.list({ hasRepository: false })).map((p) => p.id)).toEqual([
        "collab",
        "research",
      ]);
      expect((await playbooks.list({ hasRepository: true })).map((p) => p.id)).toEqual([
        "feature",
        "solo",
        "goal",
        "collab",
        "research",
        "garage",
      ]);
      expect((await playbooks.listForProject({ projectId })).map((p) => p.id)).toEqual([
        "collab",
        "research",
      ]);
      await expect(playbooks.install({ projectId, playbookId: "solo" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: 'Playbook "Solo" needs a repository',
      });
      expect(await workflowShapes(env.db, projectId)).toEqual([]);

      // Repository metadata suffices even if a credential has not been configured.
      await env.db
        .update(projects)
        .set({
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
        })
        .where(eq(projects.id, projectId));
      expect((await playbooks.listForProject({ projectId })).map((p) => p.id)).toContain("solo");
      await expect(playbooks.install({ projectId, playbookId: "solo" })).resolves.toEqual({
        installed: ["solo"],
      });
    });
  });
});

describe("repository creation warm-up admission", () => {
  it("warms only repository projects after their rows commit", async () => {
    await withAccount(async (env) => {
      const validate = vi
        .spyOn(validation, "validateProjectGitCredentials")
        .mockResolvedValue({ login: null, email: null });
      const refresh = vi
        .spyOn(branchRules, "refreshProjectBranchRules")
        .mockResolvedValue(undefined);
      const warm = vi
        .spyOn(warmup, "warmProjectRepository")
        .mockImplementation(async (db, input) => {
          const [project] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, input.projectId));
          expect(project?.repoUrl).toBe(input.repoUrl);
        });
      try {
        await create(env, { slug: "scratch" });
        await flushBackgroundWork();
        expect(warm).not.toHaveBeenCalled();
        const repoUrl = "https://github.com/o/warm";
        const id = await create(env, {
          slug: "warm",
          repoUrl,
          gitProvider: "github",
          defaultBranch: "main",
          gitToken: await sealTestSecret(
            env.db,
            env.accountId,
            "warm-pat",
            gitTokenBinding(repoUrl),
          ),
        });
        await flushBackgroundWork();
        expect(warm).toHaveBeenCalledExactlyOnceWith(env.db, {
          projectId: id,
          accountId: env.accountId,
          repoUrl,
          createdBy: env.userId,
        });
      } finally {
        await flushBackgroundWork();
        warm.mockRestore();
        refresh.mockRestore();
        validate.mockRestore();
      }
    });
  });
});
