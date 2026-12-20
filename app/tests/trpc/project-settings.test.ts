import {
  branchLabelValue,
  isValidBranchName,
  isInDefaultNamespace,
  defaultAgentBranchName,
  customAgentBranchName,
  renderBranchName,
  DEFAULT_BRANCH_NAME_TEMPLATE,
} from "@/lib/branch-name-template";
import { originChannelBranchKey } from "@/server/integrations/routing/channel-identity";
import { afterAll, beforeAll, describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { projects, PROJECT_CLEANUP_COMMAND_MAX, PROJECT_DESCRIPTION_MAX } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization, scaffoldTask } from "../helpers/fixtures";
import { projectRouter } from "@/server/trpc/routers/project";

describe("project-description", () => {
  describe("project description and repository shape", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let caller: ReturnType<typeof appRouter.createCaller>;
    let outsider: ReturnType<typeof appRouter.createCaller>;
    let accountId: string;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      const auth = await getAuth();
      const owner = await signUpAndCreateOrganization({
        auth,
        email: "project-description@example.com",
        password: "password12345",
        handle: "project-description",
        organizationHandle: "project-description-org",
      });
      accountId = owner.organizationId;
      const ctx = await createTRPCContext(owner.headers);
      ctx.db = db;
      caller = appRouter.createCaller(ctx);
      const other = await signUpAndCreateOrganization({
        auth,
        email: "project-description-other@example.com",
        password: "password12345",
        handle: "project-description-other",
        organizationHandle: "project-description-other-org",
      });
      const otherCtx = await createTRPCContext(other.headers);
      otherCtx.db = db;
      outsider = appRouter.createCaller(otherCtx);
    });

    afterAll(async () => destroyTestDatabase(pglite));

    it("creates, reads, edits, and whitespace-clears a repo-less project description", async () => {
      const created = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "described",
        description: "  Shared product context  ",
      });
      expect((await caller.project.get({ id: created?.id ?? "" })).description).toBe(
        "Shared product context",
      );
      expect((await caller.project.list()).find((p) => p.id === created?.id)?.description).toBe(
        "Shared product context",
      );

      const edited = await caller.project.update({
        id: created?.id ?? "",
        description: "  Revised context  ",
      });
      expect(edited?.description).toBe("Revised context");
      const cleared = await caller.project.update({ id: created?.id ?? "", description: " \n\t " });
      expect(cleared?.description).toBeNull();
    });

    it("accepts 333 characters, rejects 334 atomically, and fences membership", async () => {
      expect(PROJECT_DESCRIPTION_MAX).toBe(333);
      const created = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "description-bound",
        description: "x".repeat(PROJECT_DESCRIPTION_MAX),
      });
      expect((await caller.project.get({ id: created.id })).description).toHaveLength(
        PROJECT_DESCRIPTION_MAX,
      );
      await expect(
        caller.projectRemotes.createForAccount({
          accountId,
          slug: "description-over-cap",
          description: "y".repeat(PROJECT_DESCRIPTION_MAX + 1),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(
        caller.project.update({
          id: created?.id ?? "",
          description: "y".repeat(PROJECT_DESCRIPTION_MAX + 1),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await caller.project.get({ id: created?.id ?? "" })).description).toBe(
        "x".repeat(PROJECT_DESCRIPTION_MAX),
      );
      await expect(
        outsider.project.update({ id: created?.id ?? "", description: "stolen" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("keeps a legacy long description readable until explicitly shortened or cleared", async () => {
      const created = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "legacy-description",
      });
      const id = created?.id ?? "";
      const longDescription = "x".repeat(PROJECT_DESCRIPTION_MAX + 1);
      await db.update(projects).set({ description: longDescription }).where(eq(projects.id, id));
      expect((await caller.project.get({ id })).description).toBe(longDescription);
      expect((await caller.project.list()).find((row) => row.id === id)?.description).toBe(
        longDescription,
      );
      expect((await caller.project.update({ id, memoryEnabled: false }))?.description).toBe(
        longDescription,
      );
      await expect(
        caller.project.update({ id, description: longDescription }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await caller.project.get({ id })).description).toBe(longDescription);
      const shortened = longDescription.slice(0, PROJECT_DESCRIPTION_MAX);
      expect((await caller.project.update({ id, description: shortened }))?.description).toBe(
        shortened,
      );
      expect((await caller.project.update({ id, description: "" }))?.description).toBeNull();
    });

    it("validates, reads, and resets branch name templates atomically", async () => {
      const created = await caller.projectRemotes.createForAccount({
        accountId,
        slug: "branch-template",
      });
      const id = created?.id ?? "";
      expect((await caller.project.get({ id })).branchNameTemplate).toBeNull();
      const valid = [
        "{label}/{number}-{slug}",
        "{label}-{number}/{slug}",
        "{channel}-{number}-{slug}",
        "{label}/{number}-{channel}-{slug}",
      ];
      for (const template of valid) {
        expect(
          (await caller.project.update({ id, branchNameTemplate: "  " + template + "  " }))
            ?.branchNameTemplate,
        ).toBe(template);
        expect((await caller.project.get({ id })).branchNameTemplate).toBe(template);
      }
      for (const invalid of [
        "{label}/{slug}",
        "{number}/{unknown}",
        "{number",
        "{number}}",
        "foo @{number}",
        "{channel}/{number}",
        "unc/x-{number}",
        "unc/{slug}-{number}",
        "{label}/{slug}-{number}",
        "x".repeat(93) + "{number}",
      ]) {
        await expect(
          caller.project.update({ id, branchNameTemplate: invalid }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect((await caller.project.get({ id })).branchNameTemplate).toBe(valid.at(-1));
      }
      await expect(
        outsider.project.update({ id, branchNameTemplate: "work/{number}" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (const reset of [DEFAULT_BRANCH_NAME_TEMPLATE, "", "  ", null]) {
        await caller.project.update({ id, branchNameTemplate: "work/{number}" });
        expect(
          (await caller.project.update({ id, branchNameTemplate: reset }))?.branchNameTemplate,
        ).toBeNull();
        expect((await caller.project.get({ id })).branchNameTemplate).toBeNull();
      }
    });

    it("rejects unverified repository fields even with valid project details", async () => {
      const input = {
        accountId,
        slug: "partial-repo",
        description: "context",
        repoUrl: "https://github.com/o/r",
      };
      await expect(caller.projectRemotes.createForAccount(input)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(
        await db.select().from(projects).where(eq(projects.slug, "partial-repo")),
      ).toHaveLength(0);
    });
  });
});

describe("project-cleanup-command", () => {
  /**
   * `project.update` `cleanupCommand`: the shell command run in a worktree once
   * its agent is finished with it.
   *
   * Blank has to mean OFF rather than "run an empty command", because clearing the
   * field in the settings UI sends `""` — and an empty command that reaches the
   * runtime is a claim consumed, a process spawned, and nothing cleaned.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

  function buildCtx(db: TestDb, s: Scaffold) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: s.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  async function storedCommand(db: TestDb, projectId: string) {
    const [row] = await db
      .select({ cleanupCommand: projects.cleanupCommand })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    return row?.cleanupCommand;
  }

  describe("project.update cleanupCommand", () => {
    it("is off by default, persists a command, and reads back through project.get", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));

        expect(await storedCommand(db, s.projectId)).toBeNull();

        const command = "cargo clean && pnpm -C app clean && pnpm -C docs clean";
        await caller.update({ id: s.projectId, cleanupCommand: command });

        expect(await storedCommand(db, s.projectId)).toBe(command);
        expect((await caller.get({ id: s.projectId })).cleanupCommand).toBe(command);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("treats blank and whitespace as clearing the setting", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));
        await caller.update({ id: s.projectId, cleanupCommand: "cargo clean" });

        await caller.update({ id: s.projectId, cleanupCommand: "" });
        expect(await storedCommand(db, s.projectId)).toBeNull();

        await caller.update({ id: s.projectId, cleanupCommand: "cargo clean" });
        await caller.update({ id: s.projectId, cleanupCommand: "   " });
        expect(await storedCommand(db, s.projectId)).toBeNull();

        await caller.update({ id: s.projectId, cleanupCommand: "cargo clean" });
        await caller.update({ id: s.projectId, cleanupCommand: null });
        expect(await storedCommand(db, s.projectId)).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("trims what it stores, so the command sent to a runtime is the one that was typed", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));

        await caller.update({ id: s.projectId, cleanupCommand: "  cargo clean  " });
        expect(await storedCommand(db, s.projectId)).toBe("cargo clean");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a command past the bound without touching the column", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));
        await caller.update({ id: s.projectId, cleanupCommand: "cargo clean" });

        await expect(
          caller.update({
            id: s.projectId,
            cleanupCommand: "x".repeat(PROJECT_CLEANUP_COMMAND_MAX + 1),
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect(await storedCommand(db, s.projectId)).toBe("cargo clean");

        // The bound itself is accepted.
        const atBound = "x".repeat(PROJECT_CLEANUP_COMMAND_MAX);
        await caller.update({ id: s.projectId, cleanupCommand: atBound });
        expect(await storedCommand(db, s.projectId)).toBe(atBound);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("is left alone by an update that does not mention it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));
        await caller.update({ id: s.projectId, cleanupCommand: "cargo clean" });

        await caller.update({ id: s.projectId, validatorMaxTodos: 5 });

        expect(await storedCommand(db, s.projectId)).toBe("cargo clean");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a project the caller is not a member of", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskNumber: 1, taskSlug: "task-1" });
        const stranger = await scaffoldTask(db, { taskNumber: 2, taskSlug: "task-2" });
        const caller = projectRouter.createCaller(buildCtx(db, stranger));

        await expect(
          caller.update({ id: s.projectId, cleanupCommand: "rm -rf /" }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await storedCommand(db, s.projectId)).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("project-harness-settings", () => {
  describe("project harness settings", () => {
    it("persists bounded project settings and rejects fixed-off overrides", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const caller = projectRouter.createCaller({
          db,
          session: {
            session: {
              id: "sess-test",
              userId: scaffold.userId,
              expiresAt: new Date(Date.now() + 86_400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: scaffold.accountId,
            },
            user: {
              id: scaffold.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        });
        expect((await caller.get({ id: scaffold.projectId })).harnessSettings).toBeNull();
        const settings = {
          version: 1 as const,
          claude: { commitAttribution: false, workflows: true },
        };
        expect(
          (await caller.update({ id: scaffold.projectId, harnessSettings: settings }))
            ?.harnessSettings,
        ).toEqual(settings);
        await expect(
          caller.update({
            id: scaffold.projectId,
            harnessSettings: { version: 1, opencode: { native: { share: "manual" } } },
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          caller.update({
            id: scaffold.projectId,
            harnessSettings: {
              version: 1,
              opencode: { env: { OPENCODE_CONFIG_CONTENT: '{"share":"auto"}' } },
            },
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(
          caller.update({
            id: scaffold.projectId,
            harnessSettings: { version: 1, claude: { env: { LANG_NOTE: "é".repeat(3000) } } },
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        expect((await caller.get({ id: scaffold.projectId })).harnessSettings).toEqual(settings);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("project-update-validator-max-todos", () => {
  /**
   * `project.update` `validatorMaxTodos` (validation refactor): the per-project
   * cap on a validator agent's completed todos before it is recycled. Zod clamps
   * the input to 1..50 int; a valid value persists.
   */

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

  function buildCtx(db: TestDb, s: Scaffold) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: s.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  describe("project.update validatorMaxTodos", () => {
    it("persists a valid value (including the 1 and 50 boundaries); the column defaults to 2", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));

        // Default before anyone touches it.
        const before = await db
          .select()
          .from(projects)
          .where(eq(projects.id, s.projectId))
          .limit(1);
        expect(before[0]?.validatorMaxTodos).toBe(2);

        for (const value of [1, 7, 50]) {
          const updated = await caller.update({ id: s.projectId, validatorMaxTodos: value });
          expect(updated?.validatorMaxTodos).toBe(value);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects 0, 51, and non-integer values without touching the column", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = projectRouter.createCaller(buildCtx(db, s));

        for (const value of [0, 51, 1.5, -3]) {
          await expect(
            caller.update({ id: s.projectId, validatorMaxTodos: value }),
          ).rejects.toMatchObject({
            code: "BAD_REQUEST",
          });
        }
        const row = await db.select().from(projects).where(eq(projects.id, s.projectId)).limit(1);
        expect(row[0]?.validatorMaxTodos).toBe(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a project the caller is not a member of with NOT_FOUND", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskNumber: 1, taskSlug: "task-1" });
        const stranger = await scaffoldTask(db, { taskNumber: 2, taskSlug: "task-2" });
        const caller = projectRouter.createCaller(buildCtx(db, stranger));

        await expect(
          caller.update({ id: s.projectId, validatorMaxTodos: 5 }),
        ).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("branch name rendering", () => {
  const inputs = { label: "Feature Work", channel: "45", number: 7, slug: "login" };
  it("normalizes labels and collapses absent origin issue tokens", () => {
    expect(branchLabelValue(" -- FEATURE *** Work! ")).toBe("feature-work");
    expect(branchLabelValue("X".repeat(45))).toBe("x".repeat(40));
    expect(branchLabelValue(null)).toBe("unc");
    expect(branchLabelValue("///")).toBe("unc");
    expect(renderBranchName("{label}/{number}-{channel}-{slug}", inputs)).toBe(
      "feature-work/7-45-login",
    );
    const absent = { ...inputs, label: null, channel: null };
    expect(renderBranchName("{label}/{number}-{channel}-{slug}", absent)).toBe("unc/7-login");
    expect(renderBranchName("work/{number}_{channel}", absent)).toBe("work/7");
    expect(renderBranchName("work/{channel}.{number}", absent)).toBe("work/7");
    expect(renderBranchName("work/{number}_{channel}.{slug}", absent)).toBe("work/7_login");
    expect(renderBranchName("{channel}/{number}", absent)).toBeNull();
    expect(renderBranchName("{label}/{slug}-{number}", absent)).toBeNull();
  });
  it("uses wire names and suffixes without reinterpreting the base", () => {
    expect(defaultAgentBranchName(inputs, "coordinator")).toBe("unc/login-7/coordinator");
    expect(defaultAgentBranchName(inputs, "ts", "-followup-2")).toBe("unc/login-7/ts-followup-2");
    expect(customAgentBranchName("work/7", "coordinator")).toBe("work/7");
    expect(customAgentBranchName("work/7", "ts")).toBe("work/7-ts");
    expect(customAgentBranchName("work/7", "coordinator", "-followup-2")).toBe("work/7-followup-2");
    expect(customAgentBranchName("work/7", "ts", "-checkpoint-id")).toBe("work/7-ts-checkpoint-id");
  });
  it("reserves default directories but not unrelated siblings", () => {
    for (const name of ["unc/a-1", "unc/add-login-123/ts", "unc/a-1-2/x"])
      expect(isInDefaultNamespace(name)).toBe(true);
    for (const name of ["unc/7-login", "unc/add-login-123-ts", "work/add-login-123", "unc/A-1"])
      expect(isInDefaultNamespace(name)).toBe(false);
  });
  it("rejects invalid ref syntax and lengths", () => {
    for (const name of [
      "",
      "/a",
      "a/",
      "a//b",
      "a..b",
      "-a",
      "a.",
      "a/.b",
      "a.lock/b",
      "a/b.lock",
      "a b",
      "a\\b",
      "a~b",
      "a".repeat(201),
    ])
      expect(isValidBranchName(name)).toBe(false);
    for (const name of ["a", "Work/a_b-1.2", "a".repeat(200)])
      expect(isValidBranchName(name)).toBe(true);
  });
  it("extracts only a well-formed forge issue origin", () => {
    for (const provider of ["github", "gitlab"]) {
      expect(
        originChannelBranchKey(
          JSON.stringify([provider, "issue_comment", { targetKind: "issue", number: 45 }]),
        ),
      ).toBe("45");
    }
    for (const key of [
      null,
      "bad JSON",
      "{}",
      JSON.stringify(["github", "issue_comment", { targetKind: "pr", number: 45 }]),
      JSON.stringify(["slack", "thread", { number: 45 }]),
      JSON.stringify(["github", "issue_comment", { targetKind: "issue", number: -1 }]),
    ])
      expect(originChannelBranchKey(key)).toBeNull();
  });
});
