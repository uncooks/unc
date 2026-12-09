import { updateTaskPolicy } from "../helpers/fixtures";
import { sealTestSecret } from "../helpers/secrets";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { createWireframe, wireframeCopy } from "@/lib/wireframe/model";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { getAuth } from "@/server/auth/auth";
import { projects, tasks, wireframes } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { RuntimeGitProvider } from "@/server/git/provider";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

/**
 * `mention.tasks` / `mention.wireframes` feed the `@` popover: title-only
 * matches inside one project the caller belongs to.
 */
describe("mention router", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let caller: ReturnType<typeof appRouter.createCaller>;
  let outsider: ReturnType<typeof appRouter.createCaller>;
  let projectId: string;
  let accountId: string;
  const slug = "p-mention";

  async function callerFor(handle: string) {
    const signedUp = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `${handle}@example.com`,
      password: "password12345",
      handle,
      organizationHandle: `${handle}-org`,
    });
    const ctx = await createTRPCContext(signedUp.headers);
    ctx.db = db;
    return { caller: appRouter.createCaller(ctx), organizationId: signedUp.organizationId };
  }

  async function task(title: string, updatedAt: Date) {
    const created = must(
      await caller.task.create({
        projectId,
        slug: `t-${String(updatedAt.getTime())}`,
        title,
        content: "body",
      }),
      title,
    );
    await db.update(tasks).set({ updatedAt }).where(eq(tasks.id, created.id));
    return created;
  }

  function wireframeDocument(title: string) {
    const elements = createWireframe();
    const root = elements[0];
    if (!root) throw new Error("wireframe fixture has no root");
    root.name = title;
    return wireframeDocumentSchema.parse(wireframeCopy(elements));
  }

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const mine = await callerFor("mention-owner");
    caller = mine.caller;
    accountId = mine.organizationId;
    outsider = (await callerFor("mention-outsider")).caller;
    projectId = must(
      await caller.project.createForAccount({
        accountId: mine.organizationId,
        slug,
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(db, mine.organizationId, "tok"),
      }),
      "project",
    ).id;
  });

  afterAll(async () => destroyTestDatabase(pglite));

  it("suggests at most 20 canonical forge items, scoped to the caller's project", async () => {
    const list = vi.spyOn(RuntimeGitProvider.prototype, "listForgeItems");
    const baseTime = Date.parse("2026-11-01T00:00:00Z");
    try {
      await expect(
        outsider.mention.forgeItems({ projectId, query: "search" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(caller.mention.forgeItems({ projectId, query: "search" })).resolves.toEqual({
        items: [],
      });
      expect(list).not.toHaveBeenCalled();
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, projectId));
      list.mockImplementation(({ targetKind }) =>
        Promise.resolve({
          items: Array.from({ length: 12 }, (_, index) => ({
            targetKind,
            number: index + 1,
            title: `Search item ${index + 1}`,
            state: targetKind === "pr" ? "merged" : "open",
            author: { id: "1", login: "reporter", bot: false },
            labels: ["bug"],
            updatedAt: new Date(
              baseTime + 1000 * (index + (targetKind === "pr" ? 12 : 0)),
            ).toISOString(),
            url: "https://irrelevant.example.test/provider-display",
          })),
        }),
      );
      const { items } = await caller.mention.forgeItems({ projectId, query: "  search  " });
      expect(items).toHaveLength(20);
      expect(items[0]).toEqual({
        host: "github.com",
        repoId: "7",
        targetKind: "pr",
        number: 12,
        ref: "pr/12",
        provider: "github",
        title: "Search item 12",
        url: "https://github.com/o/r/pull/12",
        state: "merged",
        updatedAt: new Date(baseTime + 23000).toISOString(),
      });
      expect(items.at(-1)?.ref).toBe("issue/5");
      expect(list.mock.calls.map(([input]) => input)).toEqual([
        { targetKind: "issue", state: "all", query: "search", page: 1 },
        { targetKind: "pr", state: "all", query: "search", page: 1 },
      ]);
      await expect(
        outsider.mention.forgeItems({ projectId, query: "search" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      list.mockRestore();
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, projectId));
    }
  });

  it("suggests accessible PRs when listing issues is forbidden", async () => {
    const denied = new GitProviderError("private provider detail", 403, "forbidden");
    const updatedAt = "2026-11-01T00:00:00.000Z";
    const list = vi.spyOn(RuntimeGitProvider.prototype, "listForgeItems");
    try {
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, projectId));
      list.mockImplementation(({ targetKind }) =>
        targetKind === "issue"
          ? Promise.reject(denied)
          : Promise.resolve({
              items: [
                {
                  targetKind,
                  number: 22,
                  title: "Accessible PR",
                  state: "open",
                  author: { login: "reporter", bot: false },
                  labels: [],
                  updatedAt,
                  url: "https://irrelevant.example.test/provider-display",
                },
              ],
              nextPage: 2,
            }),
      );

      await expect(caller.mention.forgeItems({ projectId, query: "22" })).resolves.toEqual({
        items: [
          {
            host: "github.com",
            repoId: "7",
            targetKind: "pr",
            number: 22,
            ref: "pr/22",
            provider: "github",
            title: "Accessible PR",
            url: "https://github.com/o/r/pull/22",
            state: "open",
            updatedAt,
          },
        ],
      });
      list.mockRejectedValue(denied);
      await expect(caller.mention.forgeItems({ projectId, query: "22" })).rejects.toMatchObject({
        code: "NOT_FOUND",
        message: "forge_item_not_found",
      });
    } finally {
      list.mockRestore();
      await db.update(projects).set({ forgeRepoId: null }).where(eq(projects.id, projectId));
    }
  });

  describe("tasks", () => {
    let manager: { id: string; number: number };

    beforeAll(async () => {
      await task("Ship 100% coverage", new Date("2026-01-01T00:00:00Z"));
      await task("Ship 1000 widgets", new Date("2026-01-02T00:00:00Z"));
      await task("Rename snake_case keys", new Date("2026-01-03T00:00:00Z"));
      await task("Rename snakeXcase keys", new Date("2026-01-04T00:00:00Z"));
      await task("Escape a\\b paths", new Date("2026-01-05T00:00:00Z"));
      await task("Escape ab paths", new Date("2026-01-06T00:00:00Z"));
      await task("Ordering open", new Date("2026-02-01T00:00:00Z"));
      const archivedNewest = await task("Ordering archived", new Date("2026-02-03T00:00:00Z"));
      await installLegacyTaskStatusPreset(db, archivedNewest.id, "completed");
      await db
        .update(tasks)
        .set({ updatedAt: new Date("2026-02-03T00:00:00Z") })
        .where(eq(tasks.id, archivedNewest.id));
      const numbered = await task("Plain numbered task", new Date("2026-01-07T00:00:00Z"));
      await db.update(tasks).set({ number: 77 }).where(eq(tasks.id, numbered.id));
      // Newer than the numbered task, so only the number match can put #77 first.
      // 77 sits past every number this file allocates, so later creates never collide.
      await task("Mentions 77 in its title", new Date("2026-03-01T00:00:00Z"));
      manager = await task("Ordering manager chat", new Date("2026-02-05T00:00:00Z"));
      await updateTaskPolicy(db, manager.id, { kind: "manager" });
    });

    const titles = async (query: string) =>
      (await caller.mention.tasks({ projectId, query })).map((row) => row.title);

    it("treats %, _ and \\ in the query as literal characters", async () => {
      expect(await titles("100%")).toEqual(["Ship 100% coverage"]);
      expect(await titles("snake_case")).toEqual(["Rename snake_case keys"]);
      expect(await titles("a\\b")).toEqual(["Escape a\\b paths"]);
    });

    it("ranks the exact number match first for 77 and #77", async () => {
      for (const query of ["77", "#77"]) {
        const rows = await caller.mention.tasks({ projectId, query });
        expect(rows[0]).toMatchObject({
          ref: `unc://${slug}/task/77`,
          number: 77,
          title: "Plain numbered task",
          archived: false,
        });
      }
      expect(await titles("77")).toEqual(["Plain numbered task", "Mentions 77 in its title"]);
    });

    it("orders equal title tiers by update time, including archived tasks", async () => {
      const rows = await caller.mention.tasks({ projectId, query: "ordering" });
      expect(rows.map((row) => [row.title, row.archived])).toEqual([
        ["Ordering archived", true],
        ["Ordering open", false],
      ]);
    });

    it("excludes manager tasks", async () => {
      const rows = await caller.mention.tasks({ projectId, limit: 20 });
      expect(rows.map((row) => row.number)).not.toContain(manager.number);
      expect(rows.length).toBeGreaterThan(0);
    });

    it("returns the most recent tasks for an empty query, capped by limit", async () => {
      const rows = await caller.mention.tasks({ projectId, query: "  ", limit: 2 });
      expect(rows.map((row) => row.title)).toEqual([
        "Mentions 77 in its title",
        "Ordering archived",
      ]);
    });

    it("rejects a limit above 20", async () => {
      await expect(caller.mention.tasks({ projectId, limit: 21 })).rejects.toThrow();
    });

    it("refuses a caller who is not a member of the project", async () => {
      await expect(outsider.mention.tasks({ projectId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });

  describe("wireframes", () => {
    beforeAll(async () => {
      const titlesInOrder = ["Checkout 100% flow", "Checkout 1000 flow", "Login screen"];
      for (const [index, title] of titlesInOrder.entries()) {
        const created = await caller.wireframe.create({
          projectId,
          document: wireframeDocument(title),
          commandId: `00000000-0000-4000-8000-00000000000${String(index)}`,
          rationale: "Draft",
        });
        await db
          .update(wireframes)
          .set({ title, updatedAt: new Date(Date.UTC(2026, 0, index + 1)) })
          .where(and(eq(wireframes.projectId, projectId), eq(wireframes.seq, index + 1)));
        expect(created.ref).toBe(`unc://${slug}/wireframe/${String(index + 1)}-1`);
      }
      const discarded = await caller.wireframe.create({
        projectId,
        document: wireframeDocument("Checkout discarded"),
        commandId: "00000000-0000-4000-8000-000000000009",
        rationale: "Draft",
      });
      await caller.wireframe.discard({ projectId, currentRef: discarded.ref });
    });

    it("matches titles literally and lists the most recently updated first", async () => {
      expect(await caller.mention.wireframes({ projectId, query: "100%" })).toEqual([
        {
          ref: `unc://${slug}/wireframe/1`,
          seq: 1,
          title: "Checkout 100% flow",
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]);
      const checkout = await caller.mention.wireframes({ projectId, query: "checkout" });
      expect(checkout.map((row) => row.title)).toEqual([
        "Checkout 1000 flow",
        "Checkout 100% flow",
      ]);
    });

    it("leaves out discarded wireframes", async () => {
      const all = await caller.mention.wireframes({ projectId, limit: 20 });
      expect(all.map((row) => row.title)).not.toContain("Checkout discarded");
      expect(all).toHaveLength(3);
    });

    it("rejects a limit above 20 and refuses non-members", async () => {
      await expect(caller.mention.wireframes({ projectId, limit: 21 })).rejects.toThrow();
      await expect(outsider.mention.wireframes({ projectId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });

  describe("project isolation and input bounds", () => {
    let siblingId: string;
    const siblingSlug = "p-mention-sibling";

    beforeAll(async () => {
      siblingId = must(
        await caller.project.createForAccount({
          accountId,
          slug: siblingSlug,
          repoUrl: "https://github.com/o/sibling",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, accountId, "tok"),
        }),
        "sibling project",
      ).id;
      await caller.task.create({
        projectId: siblingId,
        slug: "sibling-only",
        title: "Sibling only zebra",
        content: "body",
      });
      // An eleventh searchable task in project A, so the default limit bites.
      await caller.task.create({
        projectId,
        slug: "limit-filler",
        title: "Limit filler",
        content: "body",
      });
      await caller.wireframe.create({
        projectId: siblingId,
        document: wireframeDocument("Sibling zebra screen"),
        commandId: "00000000-0000-4000-8000-0000000000aa",
        rationale: "Draft",
      });
    });

    it("never lists a task or wireframe of another project of the same account", async () => {
      expect(await caller.mention.tasks({ projectId, query: "zebra" })).toEqual([]);
      expect(await caller.mention.wireframes({ projectId, query: "zebra" })).toEqual([]);
      const sibling = await caller.mention.tasks({ projectId: siblingId, query: "zebra" });
      // #1–#3 are the sibling's onboarding Manager tasks.
      expect(sibling.map((row) => row.ref)).toEqual([`unc://${siblingSlug}/task/4`]);
      const siblingFrames = await caller.mention.wireframes({
        projectId: siblingId,
        query: "zebra",
      });
      expect(siblingFrames.map((row) => row.ref)).toEqual([`unc://${siblingSlug}/wireframe/1`]);
    });

    it("does not match a number in another project", async () => {
      // Project A holds task #77; the sibling has only #1–#4.
      const rows = await caller.mention.tasks({ projectId: siblingId, query: "#77" });
      expect(rows).toEqual([]);
    });

    it("reports an unknown project the same way as a foreign one", async () => {
      await expect(caller.mention.tasks({ projectId: "missing" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(caller.mention.wireframes({ projectId: "missing" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("treats an unstorable number as title text instead of failing", async () => {
      await expect(
        caller.mention.tasks({ projectId, query: "#99999999999999999999" }),
      ).resolves.toEqual([]);
      await expect(caller.mention.tasks({ projectId, query: "#0" })).resolves.toEqual([]);
      await expect(caller.mention.tasks({ projectId, query: "#-1" })).resolves.toEqual([]);
    });

    it("applies the default limit of 10", async () => {
      expect(await caller.mention.tasks({ projectId })).toHaveLength(10);
    });

    it("rejects malformed input", async () => {
      for (const procedure of [caller.mention.tasks, caller.mention.wireframes]) {
        await expect(procedure({ projectId, query: "x".repeat(201) })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(procedure({ projectId, limit: 0 })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(procedure({ projectId, limit: 1.5 })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
        await expect(procedure({ projectId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
        // The input is strict, so a stray key fails.
        // @ts-expect-error taskId is not part of the mention input
        await expect(procedure({ projectId, taskId: "t" })).rejects.toMatchObject({
          code: "BAD_REQUEST",
        });
      }
    });

    it("matches wireframe titles case-insensitively with _ taken literally", async () => {
      const rows = await caller.mention.wireframes({ projectId, query: "LOGIN" });
      expect(rows.map((row) => row.title)).toEqual(["Login screen"]);
      expect(await caller.mention.wireframes({ projectId, query: "Login_screen" })).toEqual([]);
    });
  });
});
