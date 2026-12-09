import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { roles, projectLinks, projects, workflowRoles, workflows } from "@/server/db/schema";
import { roleRouter } from "@/server/trpc/routers/role";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { ulid } from "ulid";
import { workflowRouter } from "@/server/trpc/routers/workflow";

function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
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

describe("role.avatar", () => {
  /**
   * `role.create` accepts a client-minted id, and both create/update round-trip
   * `avatarVariant`.
   *
   * The avatar seed is `${role.id}:${avatarVariant}`, so the picker in the create
   * drawer can only show the face the row will actually wear if the client's id
   * is the id that gets stored. If someone later "tidies" the `id` input away in
   * favour of a server-side `crypto.randomUUID()`, the UI keeps working and
   * silently saves a different face than the one the user picked — these cases
   * are what catch that.
   */

  const baseRole = {
    description: "d",
    systemPrompt: "x",
    agent: { type: "claude" as const, model: "sonnet" },
  };

  describe("role.create — client-minted id and avatar variant", () => {
    it("stores the exact id the client supplied, so the previewed face is the saved face", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        const id = crypto.randomUUID();

        const created = await caller.create({
          projectId: s.projectId,
          id,
          name: "Picked",
          avatarVariant: 7,
          ...baseRole,
        });

        expect(created?.id).toBe(id);
        expect(created?.avatarVariant).toBe(7);

        const rows = await db.select().from(roles).where(eq(roles.id, id));
        expect(rows[0]?.avatarVariant).toBe(7);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("defaults the variant to 0 when the client sends none", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));

        const created = await caller.create({ projectId: s.projectId, name: "Plain", ...baseRole });

        expect(created?.avatarVariant).toBe(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("reports a reused id as a conflict rather than a server fault", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        const id = crypto.randomUUID();

        await caller.create({ projectId: s.projectId, id, name: "First", ...baseRole });

        // What a double-submit of the create drawer produces.
        await expect(
          caller.create({ projectId: s.projectId, id, name: "Second", ...baseRole }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("role.update — avatar variant", () => {
    it("round-trips a stepped variant", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        const created = await caller.create({
          projectId: s.projectId,
          name: "Steppable",
          ...baseRole,
        });
        const id = created?.id ?? "";

        const updated = await caller.update({ projectId: s.projectId, id, avatarVariant: 42 });

        expect(updated?.avatarVariant).toBe(42);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the variant alone when the patch omits it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        const created = await caller.create({
          projectId: s.projectId,
          name: "Renamed",
          avatarVariant: 5,
          ...baseRole,
        });
        const id = created?.id ?? "";

        // A rename must not disturb the face — that is the whole point of
        // seeding on the immutable id rather than the name.
        const updated = await caller.update({ projectId: s.projectId, id, name: "RenamedAgain" });

        expect(updated?.avatarVariant).toBe(5);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("role.project-scope", () => {
  function ctxFor(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
    return {
      db,
      session: {
        session: {
          id: "role-scope-session",
          userId: s.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "role-scope-token",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "role-scope-owner",
          email: "role-scope@example.test",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  const roleInput = {
    description: "Adviser",
    systemPrompt: "Inspect the linked project and report advice.",
    agent: { type: "claude" as const, model: "sonnet" },
  };

  async function insertProject(db: TestDb, accountId: string, slug: string, repo: boolean) {
    const id = ulid();
    await db.insert(projects).values({
      id,
      accountId,
      slug,
      ...(repo
        ? {
            repoUrl: `https://github.com/acme/${slug}`,
            defaultBranch: `${slug}-main`,
            gitProvider: "github" as const,
          }
        : {}),
    });
    if (repo)
      await seedProjectGitToken(db, { accountId, projectId: id, plaintext: `${slug}-token` });
    return id;
  }

  async function link(
    db: TestDb,
    accountId: string,
    sourceProjectId: string,
    targetProjectId: string,
  ) {
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId,
      sourceProjectId,
      targetProjectId,
    });
  }

  describe("role project scope authoring", () => {
    it("creates, switches, and clears a directly linked scope, including a repo-less target", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const caller = roleRouter.createCaller(ctxFor(db, s));
        const first = await insertProject(db, s.accountId, "scope-one", true);
        const second = await insertProject(db, s.accountId, "scope-two-no-repo", false);
        await link(db, s.accountId, s.projectId, first);
        await link(db, s.accountId, s.projectId, second);

        const created = await caller.create({
          projectId: s.projectId,
          name: "adviser",
          scopeProjectId: first,
          ...roleInput,
        });
        expect(created?.scopeProjectId).toBe(first);

        const switched = await caller.update({
          projectId: s.projectId,
          id: created?.id ?? "",
          scopeProjectId: second,
        });
        expect(switched?.scopeProjectId).toBe(second);

        const cleared = await caller.update({
          projectId: s.projectId,
          id: created?.id ?? "",
          scopeProjectId: null,
        });
        expect(cleared?.scopeProjectId).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(["unlinked", "reverse-only", "transitive-only", "cross-account", "self"] as const)(
      "rejects a %s target without mutating the role",
      async (variant) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const s = await scaffoldTask(db, { withWorker: false });
          const caller = roleRouter.createCaller(ctxFor(db, s));
          const created = await caller.create({
            projectId: s.projectId,
            name: `adviser-${variant}`,
            ...roleInput,
          });
          const roleId = created?.id ?? "";
          let requestedId: string;

          if (variant === "self") {
            requestedId = s.projectId;
          } else if (variant === "cross-account") {
            const otherAccountId = ulid();
            await seedAccount(db, {
              id: otherAccountId,
              slug: `foreign-${otherAccountId.slice(0, 6)}`,
              createdAt: new Date(),
            });
            requestedId = await insertProject(
              db,
              otherAccountId,
              `foreign-${ulid().slice(0, 6)}`,
              true,
            );
          } else {
            requestedId = await insertProject(db, s.accountId, `target-${variant}`, true);
            if (variant === "reverse-only") {
              await link(db, s.accountId, requestedId, s.projectId);
            } else if (variant === "transitive-only") {
              const middle = await insertProject(db, s.accountId, "scope-middle", true);
              await link(db, s.accountId, s.projectId, middle);
              await link(db, s.accountId, middle, requestedId);
            }
          }

          await expect(
            caller.update({
              projectId: s.projectId,
              id: roleId,
              scopeProjectId: requestedId,
            }),
          ).rejects.toBeDefined();

          const [after] = await db
            .select({ scopeProjectId: roles.scopeProjectId })
            .from(roles)
            .where(eq(roles.id, roleId));
          expect(after?.scopeProjectId).toBeNull();
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("rejects both directions of the scoped-validator invariant without mutation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false });
        const caller = roleRouter.createCaller(ctxFor(db, s));
        const targetId = await insertProject(db, s.accountId, "validator-target", true);
        await link(db, s.accountId, s.projectId, targetId);

        await expect(
          caller.create({
            projectId: s.projectId,
            name: "invalid-scoped-validator",
            isValidator: true,
            scopeProjectId: targetId,
            ...roleInput,
          }),
        ).rejects.toBeDefined();

        const scoped = await caller.create({
          projectId: s.projectId,
          name: "scoped-first",
          scopeProjectId: targetId,
          ...roleInput,
        });
        await expect(
          caller.update({
            projectId: s.projectId,
            id: scoped?.id ?? "",
            isValidator: true,
          }),
        ).rejects.toBeDefined();
        const [after] = await db
          .select()
          .from(roles)
          .where(eq(roles.id, scoped?.id ?? ""));
        expect(after).toMatchObject({ scopeProjectId: targetId, isValidator: false });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("role.validator-flip", () => {
  /**
   * `role.update({ isValidator })`, `role.delete` and `role.restore` guards.
   *
   * workflow.create/update enforce the validator invariants against a workflow's
   * role set, but flipping `isValidator`, archiving or restoring a role mutates
   * the effective set of every workflow that role belongs to. These cases pin
   * the guard: a coordinator role can never become a validator, and every
   * workflow with an active validator keeps a valid default. The mutation keeps
   * a valid default, nominates the sole remaining active validator, or clears
   * it; two or more active validators without a valid default refuse it.
   */

  function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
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

  /** A second role wired into the scaffold's workflow as a worker. */
  async function addWorkerRole(
    db: TestDb,
    projectId: string,
    workflowId: string,
    name: string,
    isValidator: boolean,
  ): Promise<string> {
    const id = ulid();
    await db.insert(roles).values({
      id,
      projectId,
      name,
      description: name,
      systemPrompt: "x",
      agent: { type: "claude", model: "sonnet" },
      isValidator,
    });
    await db.insert(workflowRoles).values({ workflowId, roleId: id });
    return id;
  }

  describe("role.update — isValidator flip guards", () => {
    it("rejects making a workflow's coordinator role a validator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));

        await expect(
          caller.update({ projectId: s.projectId, id: s.coordinatorRoleId, isValidator: true }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const row = await db
          .select({ isValidator: roles.isValidator })
          .from(roles)
          .where(eq(roles.id, s.coordinatorRoleId))
          .limit(1);
        expect(row[0]?.isValidator).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("allows a second validator in a REGULAR workflow that has a default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "reviewer", false);

        const updated = await caller.update({
          projectId: s.projectId,
          id: second,
          isValidator: true,
        });
        expect(updated?.isValidator).toBe(true);
        const [wf] = await db
          .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
          .from(workflows)
          .where(eq(workflows.id, s.workflowId));
        expect(wf?.defaultValidatorRoleId).toBe(s.workerRoleId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses a second validator when the workflow has no default to keep", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        // Raw write: a validator member with no stored default.
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "reviewer", false);

        await expect(
          caller.update({ projectId: s.projectId, id: second, isValidator: true }),
        ).rejects.toThrow(/choose its default validator first/);
        const [row] = await db
          .select({ isValidator: roles.isValidator })
          .from(roles)
          .where(eq(roles.id, second));
        expect(row?.isValidator).toBe(false);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("allows a second validator when the only affected workflow is a GOAL workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db
          .update(workflows)
          .set({ isGoalWorkflow: true })
          .where(eq(workflows.id, s.workflowId));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "val-be", false);

        const updated = await caller.update({
          projectId: s.projectId,
          id: second,
          isValidator: true,
        });
        expect(updated?.isValidator).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("unmarking the default validator moves the default to the sole remaining validator", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "val-be", true);
        await db
          .update(workflows)
          .set({ isGoalWorkflow: true, defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));

        await caller.update({ projectId: s.projectId, id: s.workerRoleId, isValidator: false });
        const [wf] = await db
          .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
          .from(workflows)
          .where(eq(workflows.id, s.workflowId));
        expect(wf?.defaultValidatorRoleId).toBe(second);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses unmarking the default validator when two validators remain", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        await addWorkerRole(db, s.projectId, s.workflowId, "val-be", true);
        await addWorkerRole(db, s.projectId, s.workflowId, "val-sec", true);
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));

        await expect(
          caller.update({ projectId: s.projectId, id: s.workerRoleId, isValidator: false }),
        ).rejects.toThrow(/choose its default validator first/);
        const [role] = await db
          .select({ isValidator: roles.isValidator })
          .from(roles)
          .where(eq(roles.id, s.workerRoleId));
        expect(role?.isValidator).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("archiving the sole default validator clears the default, and restoring it sets it again", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));
        const readDefault = async () =>
          (
            await db
              .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
              .from(workflows)
              .where(eq(workflows.id, s.workflowId))
          )[0]?.defaultValidatorRoleId;

        await caller.delete({ projectId: s.projectId, id: s.workerRoleId });
        expect(await readDefault()).toBeNull();

        await caller.restore({ projectId: s.projectId, id: s.workerRoleId });
        expect(await readDefault()).toBe(s.workerRoleId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("archive workflow, archive its sole validator, restore the role, restore the workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const roleCaller = roleRouter.createCaller(buildCtx(db, s));
        const wfCaller = workflowRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        await db
          .update(workflows)
          .set({ defaultValidatorRoleId: s.workerRoleId })
          .where(eq(workflows.id, s.workflowId));

        await wfCaller.delete({ projectId: s.projectId, id: s.workflowId });
        await roleCaller.delete({ projectId: s.projectId, id: s.workerRoleId });
        await roleCaller.restore({ projectId: s.projectId, id: s.workerRoleId });
        const restored = await wfCaller.restore({ projectId: s.projectId, id: s.workflowId });
        expect(restored?.deletedAt).toBeNull();
        expect(restored?.defaultValidatorRoleId).toBe(s.workerRoleId);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("the first validator of a regular workflow becomes its default; turning it OFF clears it", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));

        const on = await caller.update({
          projectId: s.projectId,
          id: s.workerRoleId,
          isValidator: true,
        });
        expect(on?.isValidator).toBe(true);
        const readDefault = async () =>
          (
            await db
              .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
              .from(workflows)
              .where(eq(workflows.id, s.workflowId))
          )[0]?.defaultValidatorRoleId;
        expect(await readDefault()).toBe(s.workerRoleId);

        // Re-setting the flag on an already-legal validator must not trip the
        // guard (it would find ITSELF as the workflow's existing validator).
        const again = await caller.update({
          projectId: s.projectId,
          id: s.workerRoleId,
          isValidator: true,
        });
        expect(again?.isValidator).toBe(true);

        const off = await caller.update({
          projectId: s.projectId,
          id: s.workerRoleId,
          isValidator: false,
        });
        expect(off?.isValidator).toBe(false);
        expect(await readDefault()).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("ignores archived workflows on a role edit, and restore re-checks the default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const roleCaller = roleRouter.createCaller(buildCtx(db, s));
        const wfCaller = workflowRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "reviewer", false);

        // An archived workflow is dormant: it does not block a role edit.
        await wfCaller.delete({ projectId: s.projectId, id: s.workflowId });
        const updated = await roleCaller.update({
          projectId: s.projectId,
          id: second,
          isValidator: true,
        });
        expect(updated?.isValidator).toBe(true);

        // Restore re-probes: two active validators and no default refuse.
        await expect(
          wfCaller.restore({ projectId: s.projectId, id: s.workflowId }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        const stillArchived = await db
          .select({ deletedAt: workflows.deletedAt })
          .from(workflows)
          .where(eq(workflows.id, s.workflowId))
          .limit(1);
        expect(stillArchived[0]?.deletedAt).not.toBeNull();

        // With one validator left, restore nominates it as the default.
        await roleCaller.update({ projectId: s.projectId, id: second, isValidator: false });
        const restored = await wfCaller.restore({ projectId: s.projectId, id: s.workflowId });
        expect(restored?.deletedAt).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("restore refuses a workflow whose coordinator became a validator while archived", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const roleCaller = roleRouter.createCaller(buildCtx(db, s));
        const wfCaller = workflowRouter.createCaller(buildCtx(db, s));

        await wfCaller.delete({ projectId: s.projectId, id: s.workflowId });
        // Legal while the workflow is dormant.
        const flipped = await roleCaller.update({
          projectId: s.projectId,
          id: s.coordinatorRoleId,
          isValidator: true,
        });
        expect(flipped?.isValidator).toBe(true);

        await expect(
          wfCaller.restore({ projectId: s.projectId, id: s.workflowId }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("an ARCHIVED validator member does not block a new default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
        const second = await addWorkerRole(db, s.projectId, s.workflowId, "reviewer", false);
        await db.update(roles).set({ deletedAt: new Date() }).where(eq(roles.id, s.workerRoleId));

        await caller.update({ projectId: s.projectId, id: second, isValidator: true });
        const [wf] = await db
          .select({ defaultValidatorRoleId: workflows.defaultValidatorRoleId })
          .from(workflows)
          .where(eq(workflows.id, s.workflowId));
        expect(wf?.defaultValidatorRoleId).toBe(second);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("allows a validator role that belongs to no workflow", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));
        const loose = ulid();
        await db.insert(roles).values({
          id: loose,
          projectId: s.projectId,
          name: "loose",
          description: "L",
          systemPrompt: "x",
          agent: { type: "claude", model: "sonnet" },
          isValidator: false,
        });

        const updated = await caller.update({
          projectId: s.projectId,
          id: loose,
          isValidator: true,
        });
        expect(updated?.isValidator).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("deterministically names the lexicographically-lowest-id workflow when the coordinator role coordinates two", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const caller = roleRouter.createCaller(buildCtx(db, s));

        // A second ACTIVE regular workflow sharing the scaffold's coordinator
        // role. `workflows.id` is a ulid — two rows can land in the same
        // millisecond and sort by their random tail, so the "first" probe hit
        // is NOT necessarily the first one inserted. The production fix pins
        // this with `.orderBy(workflows.id)`; compute the expected winner from
        // the ACTUAL generated ids rather than assuming insertion order.
        //
        // Crucially, this row is FORCED to have an id that sorts LOWER than
        // the scaffold's `workflowId` even though it is inserted SECOND —
        // i.e. insertion order and id order must actively disagree. Without
        // that, an unordered scan can coincidentally return rows in insertion
        // order (which is what a small in-memory PGlite table tends to do),
        // making the assertion pass even against the un-fixed, unordered
        // query and giving zero regression protection.
        //
        // Derived by decrementing the last character of the scaffold's actual
        // `workflowId` (not a hard-coded ulid prefix — ulid's timestamp chars
        // are '0' for any date until far in the future, so a fixed "smaller"
        // prefix wouldn't reliably beat a freshly generated ulid). This
        // guarantees strict `<` ordering by construction, independent of
        // today's date or ulid internals.
        const last = s.workflowId.length - 1;
        const secondWorkflowId =
          s.workflowId.slice(0, last) + String.fromCharCode(s.workflowId.charCodeAt(last) - 1);
        await db.insert(workflows).values({
          id: secondWorkflowId,
          projectId: s.projectId,
          name: "W2",
          coordinatorRoleId: s.coordinatorRoleId,
        });
        // Sanity check on the forced ordering itself, not just a computed
        // expectation — if this ever failed, the scenario below would no
        // longer be exercising the ORDER BY at all.
        expect(secondWorkflowId < s.workflowId).toBe(true);

        const expectedName = s.workflowId < secondWorkflowId ? "W" : "W2";

        const capture = async () => {
          try {
            await caller.update({
              projectId: s.projectId,
              id: s.coordinatorRoleId,
              isValidator: true,
            });
            throw new Error("expected update() to reject");
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        };

        const first = await capture();
        const second = await capture();

        expect(first).toBe(
          `This role coordinates workflow "${expectedName}" and cannot be a validator role`,
        );
        expect(second).toBe(first);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("role — the Manager role", () => {
  async function withManagerRole(
    fn: (env: {
      db: TestDb;
      s: Awaited<ReturnType<typeof scaffoldTask>>;
      managerRoleId: string;
      caller: ReturnType<typeof roleRouter.createCaller>;
    }) => Promise<void>,
  ) {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const managerRoleId = ulid();
      await db.insert(roles).values({
        id: managerRoleId,
        projectId: s.projectId,
        name: "Manager",
        description: "Manager",
        systemPrompt: "",
        agent: { type: "claude", model: "opus" },
      });
      await db.update(projects).set({ managerRoleId }).where(eq(projects.id, s.projectId));
      await fn({ db, s, managerRoleId, caller: roleRouter.createCaller(buildCtx(db, s)) });
    } finally {
      await destroyTestDatabase(pglite);
    }
  }

  const managerRow = async (db: TestDb, id: string) =>
    (await db.select().from(roles).where(eq(roles.id, id)))[0];

  it("lists the Manager role only when asked to", async () => {
    await withManagerRole(async ({ s, managerRoleId, caller }) => {
      const ids = async (includeManager?: boolean) =>
        (await caller.list({ projectId: s.projectId, includeManager })).map((r) => r.id);
      expect(await ids()).not.toContain(managerRoleId);
      expect(await ids(true)).toContain(managerRoleId);
    });
  });

  it("updates the Manager role's agent and prompt additions, empty additions included", async () => {
    await withManagerRole(async ({ db, s, managerRoleId, caller }) => {
      await caller.update({
        projectId: s.projectId,
        id: managerRoleId,
        agent: { type: "claude", model: "sonnet" },
        systemPrompt: "Prefer small tasks.",
      });
      expect(await managerRow(db, managerRoleId)).toMatchObject({
        agent: { type: "claude", model: "sonnet" },
        systemPrompt: "Prefer small tasks.",
      });
      await caller.update({ projectId: s.projectId, id: managerRoleId, systemPrompt: "" });
      expect((await managerRow(db, managerRoleId))?.systemPrompt).toBe("");
    });
  });

  it.each([
    { name: "Boss" },
    { description: "Boss" },
    { isValidator: true },
    { scopeProjectId: null },
    { avatarVariant: 1 },
  ])("refuses a Manager role identity change %o and writes nothing", async (patch) => {
    await withManagerRole(async ({ db, s, managerRoleId, caller }) => {
      const before = await managerRow(db, managerRoleId);
      await expect(
        caller.update({
          projectId: s.projectId,
          id: managerRoleId,
          agent: { type: "claude", model: "sonnet" },
          ...patch,
        }),
      ).rejects.toThrow("Only the Manager role's agent and prompt additions can change");
      expect(await managerRow(db, managerRoleId)).toEqual(before);
    });
  });

  it("still requires a prompt for any other role", async () => {
    await withManagerRole(async ({ s, caller }) => {
      await expect(
        caller.update({ projectId: s.projectId, id: s.coordinatorRoleId, systemPrompt: "" }),
      ).rejects.toThrow("Role prompt is required");
    });
  });

  it("refuses another account's Manager role and leaves it unchanged", async () => {
    await withManagerRole(async ({ db, s, managerRoleId }) => {
      const other = await scaffoldTask(db);
      const outsider = roleRouter.createCaller(buildCtx(db, other));
      const before = await managerRow(db, managerRoleId);
      const patch = { id: managerRoleId, agent: { type: "claude" as const, model: "sonnet" } };
      await expect(outsider.update({ projectId: s.projectId, ...patch })).rejects.toThrow();
      await expect(outsider.update({ projectId: other.projectId, ...patch })).rejects.toThrow(
        "Role not found",
      );
      expect(await managerRow(db, managerRoleId)).toEqual(before);
    });
  });

  it("migrates stored Manager prompts to empty additions and leaves other roles alone", async () => {
    await withManagerRole(async ({ db, s, managerRoleId }) => {
      await db
        .update(roles)
        .set({ systemPrompt: "Stored copy of the built-in Manager prompt." })
        .where(eq(roles.id, managerRoleId));
      const before = await managerRow(db, s.coordinatorRoleId);
      const migration = await readFile(
        resolve("drizzle/migrations/20261207144756_manager_role_prompt_additions/migration.sql"),
        "utf8",
      );
      await db.execute(sql.raw(migration));
      expect((await managerRow(db, managerRoleId))?.systemPrompt).toBe("");
      expect(await managerRow(db, s.coordinatorRoleId)).toEqual(before);
    });
  });

  it("still refuses to archive the Manager role", async () => {
    await withManagerRole(async ({ s, managerRoleId, caller }) => {
      await expect(caller.delete({ projectId: s.projectId, id: managerRoleId })).rejects.toThrow(
        "Cannot delete the manager role",
      );
    });
  });
});
