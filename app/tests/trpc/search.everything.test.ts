import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { sealTestSecret, seedAccount } from "../helpers/secrets";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { describe, expect, it } from "vitest";
import { monotonicFactory, ulid } from "ulid";
import { and, eq, inArray, sql } from "drizzle-orm";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { normalizeProviderDocumentTitle } from "@/lib/provider-document-title";
import type { TestDb } from "../helpers/db";
import { getAuth } from "@/server/auth/auth";
import {
  users,
  accounts,
  accountKeys,
  credentialAccounts,
  members,
  sessions,
  documents,
  events,
  plans,
  projects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { CHAT_EVENT_TYPES } from "@/server/trpc/routers/search";
import { buildSearchTsQueries, chatTextVec } from "@/server/db/text-search";
import { HL_START, HL_STOP, SEARCH_GROUPS, SEARCH_QUERY_MAX_CHARS } from "@/lib/search-highlight";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { insertDocumentFixtures } from "../helpers/document-fixtures";

// Keep one immutable authenticated seed; every case still gets a reset database.
let replayAdmin:
  | ((db: TestDb) => Promise<Awaited<ReturnType<typeof signUpAndCreateOrganization>>>)
  | undefined;

async function adminCaller(db: TestDb) {
  let identity: Awaited<ReturnType<typeof signUpAndCreateOrganization>>;
  if (replayAdmin) {
    identity = await replayAdmin(db);
  } else {
    const auth = await getAuth();
    identity = await signUpAndCreateOrganization({
      auth,
      email: "admin@example.com",
      password: "password12345",
      handle: "admin",
      organizationHandle: "test-org",
    });
    const usersRows = await db.select().from(users);
    const accountsRows = await db.select().from(accounts);
    const accountKeysRows = await db.select().from(accountKeys);
    const credentialAccountsRows = await db.select().from(credentialAccounts);
    const membersRows = await db.select().from(members);
    const sessionsRows = await db.select().from(sessions);
    replayAdmin = async (target) => {
      await target.transaction(async (tx) => {
        await tx.insert(users).values(usersRows);
        await tx.insert(accounts).values(accountsRows);
        await tx.insert(accountKeys).values(accountKeysRows);
        await tx.insert(credentialAccounts).values(credentialAccountsRows);
        await tx.insert(members).values(membersRows);
        await tx.insert(sessions).values(sessionsRows);
      });
      return identity;
    };
  }
  const { headers, organizationId, userId } = identity;
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), organizationId, userId, headers };
}

/** A caller for the same session whose queries are recorded. */
async function observedCaller(pglite: Parameters<typeof observeTestDatabase>[0], headers: Headers) {
  const observed = observeTestDatabase(pglite);
  const ctx = await createTRPCContext(headers);
  ctx.db = observed.db;
  return { caller: appRouter.createCaller(ctx), queries: observed.queries };
}

/**
 * Seeds `n` matches for `term` in every group of one project: tasks (two of
 * them archived), live documents, chat messages, memories, roles and
 * workflows.
 */
async function seedEveryGroup(
  db: TestDb,
  caller: Awaited<ReturnType<typeof adminCaller>>["caller"],
  input: { organizationId: string; userId: string; term: string; n: number; projectSlug?: string },
) {
  const { term, n } = input;
  const project = must(
    await caller.project.createForAccount({
      accountId: input.organizationId,
      slug: input.projectSlug ?? `p-${term}`,
      repoUrl: `https://github.com/o/${term}`,
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(db, input.organizationId, "tok"),
      defaultKinds: false,
    }),
    "project",
  );
  const taskIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const task = must(
      await caller.task.create({
        projectId: project.id,
        slug: `t-${term}-${String(i)}`,
        title: `${term} task ${String(i)}`,
        content: "body",
      }),
      "task",
    );
    taskIds.push(task.id);
  }
  for (const id of taskIds.slice(0, 2)) {
    await installLegacyTaskStatusPreset(db, id, "completed");
  }
  const host = must(taskIds[0], "host task");
  await insertDocumentFixtures(
    db,
    Array.from({ length: n }, (_, i) => ({
      id: ulid(),
      projectId: project.id,
      taskId: host,
      sourceTaskId: host,
      sourceTaskNumber: 1,
      sourceTaskTitle: "host",
      seq: i + 1,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      title: `${term} doc ${String(i)}`,
      body: `${term} body`,
    })),
  );
  await db.insert(events).values(
    Array.from({ length: n }, (_, i) => ({
      id: ulid(),
      taskId: host,
      eventType: "UserChat",
      source: "user" as const,
      payload: {
        type: "UserChat" as const,
        userId: input.userId,
        text: `${term} message ${String(i)}`,
      },
    })),
  );
  const kind = must(
    await caller.memory.createKind({ projectId: project.id, name: "arch", description: "arch" }),
    "kind",
  );
  for (let i = 0; i < n; i++) {
    await caller.memory.create({
      projectId: project.id,
      kindId: kind.id,
      description: `${term} memory ${String(i)}`,
      content: "body",
    });
    const role = must(
      await caller.role.create({
        projectId: project.id,
        name: `${term}-role-${String(i)}`,
        description: `${term} role`,
        systemPrompt: "prompt",
        agent: { type: "claude", model: "opus" },
      }),
      "role",
    );
    await caller.workflow.create({
      projectId: project.id,
      name: `${term}-flow-${String(i)}`,
      coordinatorRoleId: role.id,
      roleIds: [],
    });
  }
  return { project, taskIds };
}

/**
 * `search.everything` backs the global ⌘K palette. This suite covers its
 * TASKS group, which carries forward the ranking the removed `task.searchAll`
 * had: the task's own text (title/brief/content, weighted A/B/C) plus its
 * plans (content, weight D), scoped across every project the caller is a
 * member of rather than one `projectId`. It seeds distinct matches per field
 * and asserts recall, ranking priority, cross-project reach (same account),
 * and membership scoping (a different account's tasks never leak in).
 */
describe("search.everything — cross-project tsquery over title/brief/content/plan", () => {
  it("matches each searchable field, ranks by weight, and carries project/account info", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);

      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-search",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      const mk = async (slug: string, title: string, content: string) =>
        must(await caller.task.create({ projectId: project.id, slug, title, content }), slug);

      // Title match (weight A).
      const authTask = await mk("t-auth", "Refactor authentication flow", "misc body");
      // Content match (weight C).
      const contentTask = await mk(
        "t-content",
        "unrelated title",
        "the widgetronic subsystem is here",
      );
      // Brief match (weight B) — `create` has no brief field, so set it directly.
      const briefTask = await mk("t-brief", "unrelated title", "misc body");
      await db
        .update(tasks)
        .set({ brief: "quokkatoken lives in the brief" })
        .where(eq(tasks.id, briefTask.id));
      // Plan match (weight D) — task text is inert; only its plan carries the term.
      const planTask = await mk("t-plan", "unrelated title", "misc body");
      await ensureTaskPlanCycleClaimTx(db, planTask.id, 1);
      await db.insert(plans).values({
        id: ulid(),
        taskId: planTask.id,
        content: "the plan discusses platypustoken at length",
        approvalStatus: "pending",
        cycle: 1,
        revision: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // No-match control.
      await mk("t-none", "nothing to see", "empty body");

      // Ranking: one task matches "zebra" in its title (A), another in content (C).
      const titleZebra = await mk("t-zebra-title", "zebra stripes", "misc");
      const contentZebra = await mk("t-zebra-content", "plain", "a zebra grazes");

      const ids = async (query: string) =>
        (await caller.search.everything({ query })).backlog.map((r) => r.id);

      // Recall per field.
      expect(await ids("authentication")).toEqual([authTask.id]);
      expect(await ids("widgetronic")).toEqual([contentTask.id]);
      expect(await ids("quokkatoken")).toEqual([briefTask.id]);
      expect(await ids("platypustoken")).toEqual([planTask.id]);

      // No match → empty; blank query short-circuits to empty.
      expect(await ids("unmatchableword")).toEqual([]);
      expect(await ids("   ")).toEqual([]);

      // Ranking priority: title hit (A) outranks content hit (C).
      expect(await ids("zebra")).toEqual([titleZebra.id, contentZebra.id]);

      // Each result carries enough to render + link a global-search dropdown row,
      // including who created it — search ignores the sidebar's person scope, so
      // a result has to say whose task it is.
      const authRow = (await caller.search.everything({ query: "authentication" })).backlog[0];
      expect(authRow).toMatchObject({
        id: authTask.id,
        title: "Refactor authentication flow",
        projectId: project.id,
        projectName: "p-search",
        accountSlug: "test-org",
        createdBy: userId,
        creatorName: "admin",
        phase: "setup",
        outcome: null,
      });
      expect(typeof authRow?.number).toBe("number");

      // Archived (completed/cancelled) tasks still match — the palette doesn't
      // filter them out (done tasks stay findable via global search) — but each
      // row FLAGS its archived-ness, so a hit that isn't in the sidebar's live
      // list explains itself instead of reading as a bug.
      await installLegacyTaskStatusPreset(db, contentTask.id, "completed");
      const archivedWidget = await caller.search.everything({ query: "widgetronic" });
      expect(archivedWidget.backlog).toEqual([]);
      expect(archivedWidget.archive[0]?.id).toBe(contentTask.id);

      // A failure sits in Backlog until the user archives it, then moves.
      await db
        .update(taskStates)
        .set({ outcome: "error", closureCause: "runtime" })
        .where(eq(taskStates.taskId, contentTask.id));
      expect(
        (await caller.search.everything({ query: "widgetronic" })).backlog.map((r) => r.id),
      ).toEqual([contentTask.id]);
      await db
        .update(tasks)
        .set({ errorArchivedAt: new Date() })
        .where(eq(tasks.id, contentTask.id));
      const archivedFailure = await caller.search.everything({ query: "widgetronic" });
      expect(archivedFailure.backlog).toEqual([]);
      expect(archivedFailure.archive.map((r) => r.id)).toEqual([contentTask.id]);
      await db
        .update(taskStates)
        .set({ outcome: "success", closureCause: "user" })
        .where(eq(taskStates.taskId, contentTask.id));
      await db.update(tasks).set({ errorArchivedAt: null }).where(eq(tasks.id, contentTask.id));

      // Cross-project reach: a match in a DIFFERENT project of the SAME account
      // is still returned (unlike the old per-project `task.search`) — the
      // palette is scoped by membership, not by a single `projectId`.
      const other = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-other",
          repoUrl: "https://github.com/o/r2",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "other project",
      );
      const otherTask = must(
        await caller.task.create({
          projectId: other.id,
          slug: "t-auth2",
          title: "Refactor authentication elsewhere",
          content: "x",
        }),
        "other task",
      );
      expect(new Set(await ids("authentication"))).toEqual(new Set([authTask.id, otherTask.id]));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not return tasks from an account the caller is not a member of", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Owner sets up a project with a matching task.
      const { caller: owner, organizationId } = await adminCaller(db);
      const project = must(
        await owner.project.createForAccount({
          accountId: organizationId,
          slug: "p-private",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      await owner.task.create({
        projectId: project.id,
        slug: "t-secret",
        title: "SECRET zorptoken plan",
        content: "c",
      });

      // A different, unrelated user searching the same term sees nothing.
      const auth = await getAuth();
      const { headers } = await signUpAndCreateOrganization({
        auth,
        email: "outsider@example.com",
        password: "password12345",
        handle: "outsider",
        organizationHandle: "other-org",
      });
      const outsiderCtx = await createTRPCContext(headers);
      outsiderCtx.db = db;
      const outsider = appRouter.createCaller(outsiderCtx);

      const outsiderHits = await outsider.search.everything({ query: "zorptoken" });
      expect(outsiderHits.backlog).toEqual([]);
      // The COUNT must be scoped too, not just the rows — a non-zero chip over
      // an empty list would leak the existence of another account's task.
      expect(outsiderHits.counts.backlog).toBe(0);
      // Sanity: the owner's own search still finds it.
      const ownIds = (await owner.search.everything({ query: "zorptoken" })).backlog.map(
        (r) => r.id,
      );
      expect(ownIds).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("surfaces kind='goal' matches but not kind='manager'", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-goal-search",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      const goalTask = must(
        await caller.task.create({
          projectId: project.id,
          slug: "g-1",
          title: "migrate the flurbotron subsystem",
          content: "x",
        }),
        "goal task",
      );
      await updateTaskPolicy(db, goalTask.id, { kind: "goal", baseBranch: "goal/101" });
      const managerTask = must(
        await caller.task.create({
          projectId: project.id,
          slug: "m-1",
          title: "manage the flurbotron subsystem",
          content: "x",
        }),
        "manager task",
      );
      await updateTaskPolicy(db, managerTask.id, { kind: "manager" });

      const result = await caller.search.everything({ query: "flurbotron" });
      const ids = [...result.backlog, ...result.archive].map((row) => row.id);
      expect(ids).toContain(goalTask.id);
      expect(ids).not.toContain(managerTask.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("searches document titles and bodies with one ranked result per document", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const makeProject = async (slug: string, repoUrl: string) =>
        must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug,
            repoUrl,
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(db, organizationId, "tok"),
          }),
          slug,
        );
      const project = await makeProject("p-doc-search", "https://github.com/o/docs");
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-doc-owner",
          title: "Document owner",
          content: "No indexed document terms here.",
        }),
        "document task",
      );

      const titleDocumentId = ulid();
      const bodyDocumentId = ulid();
      const normalizedProviderTitleId = ulid();
      const normalizedProviderTitle = normalizeProviderDocumentTitle(
        "Quasar\nindex\u2028\u202e\0\ud800<script>ignored as markup</script>" + "界".repeat(250),
      );
      await insertDocumentFixtures(db, [
        {
          id: titleDocumentId,
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: 7,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Nebula migration plan",
          body: "",
        },
        {
          id: bodyDocumentId,
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: 8,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Launch notes",
          // The preface keeps its own words well outside the one headline
          // fragment the snippet is allowed, so the snippet has to come from
          // where the query words actually are.
          body: [
            "## Unrelated preface",
            "",
            "This preface discusses ordinary deployment checks first, then spends several more sentences on staffing, on the launch calendar, on the customer communication plan, and on the support rota that follows the release.",
            "",
            "## Rollback detail",
            "",
            "The nebula migration uses a crystalline aardvark checkpoint.",
            "",
            "## Second nebula section",
            "",
            "Nebula cleanup happens after launch.",
          ].join("\n"),
        },
        {
          id: normalizedProviderTitleId,
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: 6,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: normalizedProviderTitle,
          body: "",
        },
      ]);
      await db.insert(documents).values({
        id: "reserved-search-document",
        projectId: project.id,
        placement: "library",
        state: "reserved",
        seq: 11,
      });

      const bodyOnly = await caller.search.everything({ query: "crystalline aardvark" });
      expect(bodyOnly.documents).toHaveLength(1);
      expect(bodyOnly.documents[0]).toMatchObject({
        id: bodyDocumentId,
        seq: 8,
        wire: "doc_8",
        title: "Launch notes",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        projectId: project.id,
        projectName: "p-doc-search",
        accountSlug: "test-org",
        taskNumber: task.number,
        taskTitle: "Document owner",
        backing: { kind: "native" },
        attachment: null,
        access: { read: true, edit: false, reason: "read_only" },
        retention: { pinned: false, reasons: [] },
      });
      expect(bodyOnly.documents[0]?.snippet).toContain("crystalline");
      expect(bodyOnly.documents[0]?.snippet).toContain("aardvark");
      expect(bodyOnly.documents[0]?.snippet).not.toContain("ordinary deployment");
      const reserved = await caller.search.everything({ query: "reserved-search-document" });
      expect(reserved.documents).toEqual([]);
      expect(reserved.counts.document).toBe(0);

      const ranked = await caller.search.everything({ query: "nebula" });
      expect(ranked.documents.map((document) => document.id)).toEqual([
        titleDocumentId,
        bodyDocumentId,
      ]);
      // The body document matches the query in three places. It still
      // contributes one row and one count, with one headline over its body.
      expect(ranked.counts.document).toBe(2);
      expect(ranked.documents.filter((document) => document.id === bodyDocumentId)).toHaveLength(1);
      expect(ranked.documents[1]?.snippet).toMatch(/nebula/i);

      const indexedTitleFirst = await caller.search.everything({ query: "quasar index" });
      const indexedTitleSecond = await caller.search.everything({ query: "quasar index" });
      expect(indexedTitleFirst.documents).toEqual(indexedTitleSecond.documents);
      expect(indexedTitleFirst.documents).toContainEqual(
        expect.objectContaining({
          id: normalizedProviderTitleId,
          title: normalizedProviderTitle,
        }),
      );

      const tiedAt = new Date("2026-01-02T03:04:05.000Z");
      const tiedSeq9 = ulid();
      const tiedSeq10 = ulid();
      // Reverse insertion order so heap order cannot accidentally look like
      // the documented seq tiebreak.
      await insertDocumentFixtures(db, [
        {
          id: tiedSeq10,
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: 10,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Tievector parity",
          body: "",
          updatedAt: tiedAt,
        },
        {
          id: tiedSeq9,
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: 9,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: "Tievector parity",
          body: "",
          updatedAt: tiedAt,
        },
      ]);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const tied = await caller.search.everything({ query: "tievector" });
        expect(tied.documents.map((document) => document.seq)).toEqual([9, 10]);
      }

      const otherProject = await makeProject("p-doc-search-other", "https://github.com/o/docs2");
      const otherTask = must(
        await caller.task.create({
          projectId: otherProject.id,
          slug: "t-doc-owner-other",
          title: "Other owner",
          content: "Inert.",
        }),
        "other document task",
      );
      const otherDocumentId = ulid();
      await insertDocumentFixtures(db, {
        id: otherDocumentId,
        projectId: otherProject.id,
        taskId: otherTask.id,
        sourceTaskId: otherTask.id,
        sourceTaskNumber: otherTask.number,
        sourceTaskTitle: otherTask.title,
        seq: 1,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Nebula operations",
        body: "",
      });

      const unscoped = await caller.search.everything({ query: "nebula" });
      expect(new Set(unscoped.documents.map((document) => document.id))).toEqual(
        new Set([titleDocumentId, bodyDocumentId, otherDocumentId]),
      );
      expect(unscoped.counts.document).toBe(3);
      const scoped = await caller.search.everything({ query: "nebula", projectId: project.id });
      expect(scoped.documents.map((document) => document.id)).toEqual([
        titleDocumentId,
        bodyDocumentId,
      ]);
      expect(scoped.counts.document).toBe(2);

      const auth = await getAuth();
      const outsiderIdentity = await signUpAndCreateOrganization({
        auth,
        email: "document-search-outsider@example.com",
        password: "password12345",
        handle: "document-search-outsider",
        organizationHandle: "document-search-outsider-org",
      });
      const outsiderContext = await createTRPCContext(outsiderIdentity.headers);
      outsiderContext.db = db;
      const outsider = appRouter.createCaller(outsiderContext);
      const hidden = await outsider.search.everything({ query: "nebula" });
      expect(hidden.documents).toEqual([]);
      expect(hidden.counts.document).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The other four groups. Each is a distinct index — chat is the only one
   * without a stored tsvector column (it matches through a partial EXPRESSION
   * index over `payload->>'text'`), so a regression there would be invisible
   * from the tasks group alone.
   */
  it("searches chat, memory, workflows and roles, and counts every group", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-groups",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
          defaultKinds: false,
        }),
        "project",
      );

      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-host",
          title: "host task",
          content: "inert body",
        }),
        "task",
      );

      // Chat: one user message, one agent message, and two non-chat events that
      // happen to contain the term. Neither non-chat event belongs in search.
      await db.insert(events).values([
        {
          id: ulid(),
          taskId: task.id,
          eventType: "UserChat",
          source: "user",
          payload: { type: "UserChat", userId, text: "does the grommitron need a rebuild?" },
        },
        {
          id: ulid(),
          taskId: task.id,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            agentId: "a1",
            responseId: 1,
            text: "the grommitron is fine",
          },
        },
        {
          id: ulid(),
          taskId: task.id,
          eventType: "SystemInput",
          source: "system",
          payload: { type: "SystemInput", kind: "assignment", text: "grommitron system notice" },
        },
        {
          id: ulid(),
          taskId: task.id,
          eventType: "DocumentUpdated",
          source: "agent",
          payload: {
            type: "DocumentUpdated",
            documentId: ulid(),
            documentSeq: 1,
            title: "Grommitron spec",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            version: 2,
            action: "patched",
            text: "Grommitron spec",
          },
        },
      ]);

      // Memory needs a kind first.
      const kind = must(
        await caller.memory.createKind({
          projectId: project.id,
          name: "arch",
          description: "architecture",
        }),
        "kind",
      );
      await caller.memory.create({
        projectId: project.id,
        kindId: kind.id,
        description: "the grommitron subsystem boundary",
        content: "body text",
      });

      const role = must(
        await caller.role.create({
          projectId: project.id,
          name: "grommitron-smith",
          description: "keeps the grommitron running",
          systemPrompt: "you are a smith",
          agent: { type: "claude", model: "opus" },
        }),
        "role",
      );
      await caller.workflow.create({
        projectId: project.id,
        name: "grommitron-flow",
        // The coordinator cannot also be a participant, so no worker roles here.
        coordinatorRoleId: role.id,
        roleIds: [],
      });

      const hits = await caller.search.everything({ query: "grommitron" });

      // Only actual chat rows match. DocumentUpdated must not leak into any
      // group merely because its title contains the query.
      expect(hits.messages).toHaveLength(2);
      expect(hits.messages.map((m) => m.eventType).sort()).toEqual(["AgentMessage", "UserChat"]);
      expect(hits.messages.some((message) => message.eventType === "DocumentUpdated")).toBe(false);
      // Each row resolves exactly one author, per its type.
      const userMsg = must(
        hits.messages.find((m) => m.eventType === "UserChat"),
        "user msg",
      );
      expect(userMsg.userName).toBe("admin");
      expect(userMsg.taskNumber).toBe(task.number);

      expect(hits.memories.map((m) => m.description)).toEqual([
        "the grommitron subsystem boundary",
      ]);
      expect(hits.memories[0]?.kindName).toBe("arch");
      expect(hits.workflows.map((w) => w.name)).toEqual(["grommitron-flow"]);
      expect(hits.roles.map((r) => r.name)).toEqual(["grommitron-smith"]);

      // Counts describe the whole matching population, per group.
      expect(hits.counts).toMatchObject({ message: 2, memory: 1, workflow: 1, role: 1 });

      // A term nobody used returns empty everywhere, with zeroed counts.
      const none = await caller.search.everything({ query: "unmatchableword" });
      expect(none.messages).toEqual([]);
      expect(none.counts).toEqual({
        backlog: 0,
        archive: 0,
        document: 0,
        message: 0,
        memory: 0,
        workflow: 0,
        role: 0,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("narrows to one project when `projectId` is passed, and honours `groups`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const mkProject = async (slug: string, repo: string) =>
        must(
          await caller.project.createForAccount({
            accountId: organizationId,
            slug,
            repoUrl: repo,
            defaultBranch: "main",
            gitProvider: "github",
            gitToken: await sealTestSecret(db, organizationId, "tok"),
          }),
          slug,
        );
      const a = await mkProject("p-a", "https://github.com/o/a");
      const b = await mkProject("p-b", "https://github.com/o/b");

      const inA = must(
        await caller.task.create({
          projectId: a.id,
          slug: "t-a",
          title: "sprocketron in A",
          content: "inert body",
        }),
        "task a",
      );
      const inB = must(
        await caller.task.create({
          projectId: b.id,
          slug: "t-b",
          title: "sprocketron in B",
          content: "inert body",
        }),
        "task b",
      );

      // Unscoped: both projects.
      const all = await caller.search.everything({ query: "sprocketron" });
      expect(new Set(all.backlog.map((t) => t.id))).toEqual(new Set([inA.id, inB.id]));
      expect(all.counts.backlog).toBe(2);

      // Scoped: only the named project, and the COUNT narrows with the rows —
      // a count that ignored the scope would advertise unreachable results.
      const scoped = await caller.search.everything({ query: "sprocketron", projectId: a.id });
      expect(scoped.backlog.map((t) => t.id)).toEqual([inA.id]);
      expect(scoped.counts.backlog).toBe(1);

      // Live task signals refresh only these envelope-owned groups. The narrow
      // query must use the same membership, ranking, and counts as the full
      // palette query or the signal refresh would rewrite a correct envelope.
      const refreshedTaskGroups = await caller.search.taskGroups({
        query: "sprocketron",
        projectId: a.id,
      });
      expect(refreshedTaskGroups).toEqual({
        backlog: scoped.backlog,
        archive: scoped.archive,
        counts: {
          backlog: scoped.counts.backlog,
          archive: scoped.counts.archive,
        },
      });

      // `groups` restricts which groups are POPULATED, while counts stay whole
      // so the segmented control can still show what the other groups hold.
      const tasksOnly = await caller.search.everything({
        query: "sprocketron",
        groups: ["memory"],
      });
      expect(tasksOnly.backlog).toEqual([]);
      expect(tasksOnly.counts.backlog).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * Regression for the ranking that put twelve finished tasks above the one
   * whose brief literally opened with the query.
   *
   * Two things conspired. `toOrQuery` relaxes `update claude config` to
   * `update OR claude OR config`, and Postgres divides an OR rank by the term
   * count, so covering all three words in the brief (0.24317) barely beat
   * covering one of them in a title (0.20264). Then the uncapped plan rank
   * added up to +0.097 on top — bigger than that gap, and available only to
   * tasks that had already been planned, i.e. tasks that had already run.
   *
   * The seed below is that exact shape, so the assertion fails on the old
   * formula: the plan-carrying title match used to score ~0.300 against the
   * literal match's 0.243.
   */
  it("ranks a literal phrase match above a plan-padded single-word title hit", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-literal-rank",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );

      const seed = async (
        number: number,
        slug: string,
        title: string,
        brief: string,
        status: "created" | "completed",
      ) => {
        const id = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id,
            projectId: project.id,
            // Past the onboarding Manager tasks every new project holds.
            number: number + 10,
            kind: "regular",
            slug,
            title,
            brief,
            content: "",
            createdBy: userId,

            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:search-rank:${id}`,
          ingress: "browser",

          receipt: { scope: "project", scopeId: project.id },
        });
        if (status === "completed") await installLegacyTaskStatusPreset(db, id, "completed");
        return id;
      };

      // A titleless task opens its brief with the exact query and has no plan.
      const literal = await seed(
        1,
        "t-literal",
        "",
        "update claude config for all agents: * awaySummaryEnabled false; * disableArtifact true",
        "created",
      );
      // The comparison task has one query word in its title (weight A) and
      // a long plan that repeats all three.
      const planned = await seed(
        2,
        "t-planned",
        "Add allowed-workflow selection to goal tasks, refactor coordinator config into the workflow",
        "Add workflow selection to goal tasks",
        "created",
      );
      await ensureTaskPlanCycleClaimTx(db, planned, 1);
      await db.insert(plans).values({
        id: ulid(),
        taskId: planned,
        approvalStatus: "pending",
        cycle: 1,
        revision: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
        content:
          "Update the claude config file. ".repeat(40) + "The agent writes files. ".repeat(60),
      });
      // Same literal match, but finished — it belongs in Archive, and it must
      // not take a Backlog slot no matter how well it scores.
      const done = await seed(
        3,
        "t-done",
        "",
        "update claude config for all agents, the finished one",
        "completed",
      );

      const hits = await caller.search.everything({ query: "update claude config" });
      expect(hits.backlog.map((r) => r.id)).toEqual([literal, planned]);
      expect(hits.archive.map((r) => r.id)).toEqual([done]);
      expect(hits.counts).toMatchObject({ backlog: 2, archive: 1 });

      // A single-word query applies both bonuses to every matching row, so the
      // weight ordering inside one is untouched: the title hit (A) still beats
      // the brief hit (B).
      const oneWord = await caller.search.everything({ query: "config" });
      expect(oneWord.backlog.map((r) => r.id)).toEqual([planned, literal]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("finds words inside paths and identifiers in tasks, documents and chat", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-identifiers",
          repoUrl: "https://github.com/o/r",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const seedTask = async (number: number, title: string, brief: string) => {
        const id = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            id,
            projectId: project.id,
            // Past the onboarding Manager tasks every new project holds.
            number: number + 10,
            kind: "regular",
            slug: `t-identifiers-${number}`,
            title,
            brief,
            content: "",
            createdBy: userId,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `test:search-identifiers:${id}`,
          ingress: "browser",
          receipt: { scope: "project", scopeId: project.id },
        });
        return id;
      };
      const pathTask = await seedTask(
        1,
        "Fix the alpha",
        "beta rollout touches src/features/notifications/service.ts via setupResponseHandler",
      );
      await seedTask(2, "Unrelated", "nothing to see");
      await insertDocumentFixtures(db, {
        id: ulid(),
        projectId: project.id,
        taskId: pathTask,
        sourceTaskId: pathTask,
        sourceTaskNumber: 1,
        sourceTaskTitle: "Fix the alpha",
        seq: 1,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Routing notes",
        body: "We changed src/features/notifications/service.ts and setupResponseHandler.",
      });
      const wellKnownId = ulid();
      const pathMessageId = ulid();
      await db.insert(events).values([
        {
          id: wellKnownId,
          taskId: pathTask,
          eventType: "AgentMessage",
          source: "runtime",
          payload: {
            type: "AgentMessage",
            agentId: "a1",
            responseId: 1,
            text: "Serve /.well-known/apple-app-site-association from the edge.",
          },
        },
        {
          id: pathMessageId,
          taskId: pathTask,
          eventType: "UserChat",
          source: "user",
          payload: {
            type: "UserChat",
            userId,
            text: "check setupResponseHandler in src/features/notifications/service.ts",
          },
        },
      ]);

      for (const query of [
        "ResponseHandler",
        "service.ts",
        "notifications",
        "src/features/notifications/service.ts",
        "notificat",
        "ResponseHa",
      ]) {
        const hits = await caller.search.everything({ query });
        expect(
          hits.backlog.map((row) => row.id),
          query,
        ).toEqual([pathTask]);
        expect(hits.documents, query).toHaveLength(1);
        expect(
          hits.messages.map((row) => row.id),
          query,
        ).toEqual([pathMessageId]);
        // The chips describe exactly the rows shown.
        expect(hits.counts, query).toMatchObject({
          backlog: hits.backlog.length,
          document: hits.documents.length,
          message: hits.messages.length,
        });
      }

      const wellKnown = await caller.search.everything({ query: "well-known" });
      expect(wellKnown.messages.map((row) => row.id)).toEqual([wellKnownId]);
      expect(wellKnown.counts.message).toBe(1);

      // The hit exists only as a prefix of a split path segment; the snippet
      // still marks it.
      const prefix = await caller.search.everything({ query: "notificat" });
      expect(prefix.messages[0]?.snippet).toContain(`${HL_START}notifications${HL_STOP}`);
      const split = await caller.search.everything({ query: "service.ts" });
      expect(split.backlog[0]?.snippet).toContain(`${HL_START}service${HL_STOP}`);

      // Title and brief are separate fields: no phrase across them.
      const crossField = await caller.search.everything({ query: '"alpha beta"' });
      expect(crossField.backlog).toEqual([]);
      expect(crossField.counts.backlog).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the Messages predicate on events_chat_text_vec_idx", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const plan = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return tx.execute(
          sql`EXPLAIN SELECT ${events.id} FROM ${events} WHERE ${and(
            inArray(events.eventType, CHAT_EVENT_TYPES),
            sql`${chatTextVec(events.payload)} @@ ${buildSearchTsQueries("grommitron notificat").match}`,
          )}`,
        );
      });
      const text = (plan.rows as Record<string, string>[])
        .map((row) => Object.values(row).join(" "))
        .join("\n");
      expect(text).toContain("events_chat_text_vec_idx");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("search — chat the task page no longer shows", () => {
  it("drops chat behind the reset floor and discarded chats; messageTarget agrees", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-floor",
          repoUrl: "https://github.com/o/floor",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
          defaultKinds: false,
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-floor",
          title: "floor task",
          content: "inert body",
        }),
        "task",
      );
      const other = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-floor-other",
          title: "other task",
          content: "inert body",
        }),
        "task",
      );
      const nextId = monotonicFactory();
      const chat = (taskId: string, text: string) => ({
        id: nextId(),
        taskId,
        eventType: "UserChat" as const,
        source: "user" as const,
        payload: { type: "UserChat" as const, userId, text },
      });
      const beforeFloor = chat(task.id, "zorblax before the reset");
      const floor = chat(task.id, "unrelated reset marker");
      const discarded = chat(task.id, "zorblax discarded draft");
      const kept = chat(task.id, "zorblax kept message");
      const otherTask = chat(other.id, "zorblax in the other task");
      await db.insert(events).values([beforeFloor, floor, discarded, kept, otherTask]);
      await db.insert(events).values({
        id: nextId(),
        taskId: task.id,
        eventType: "UserChatCancelled",
        source: "user",
        payload: { type: "UserChatCancelled", userId, triggeringEventId: discarded.id },
      });
      await db.update(tasks).set({ eventsVisibleAfterId: floor.id }).where(eq(tasks.id, task.id));

      const result = await caller.search.everything({ query: "zorblax", groups: ["message"] });
      expect(result.messages.map((m) => m.id).sort()).toEqual([kept.id, otherTask.id].sort());
      expect(result.counts.message).toBe(2);

      const target = (eventId: string, taskId = task.id) =>
        caller.search.messageTarget({ projectId: project.id, taskId, eventId });
      expect(await target(kept.id)).toEqual({ visible: true });
      expect(await target(beforeFloor.id)).toEqual({ visible: false });
      expect(await target(discarded.id)).toEqual({ visible: false });
      // Another task's event never resolves through this task.
      expect(await target(otherTask.id)).toEqual({ visible: false });
      expect(await target(otherTask.id, other.id)).toEqual({ visible: true });
      await expect(target("zzzz")).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("serves the discard probe from events_user_chat_cancelled_trigger_idx", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const plan = await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL enable_seqscan = off`);
        return tx.execute(
          sql`EXPLAIN SELECT ${events.id} FROM ${events} WHERE ${events.eventType} = 'UserChatCancelled' AND (${events.payload}->>'triggeringEventId') = ${ulid()}`,
        );
      });
      const text = (plan.rows as Record<string, string>[])
        .map((row) => Object.values(row).join(" "))
        .join("\n");
      expect(text).toContain("events_user_chat_cancelled_trigger_idx");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not let a non-member resolve a message", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-private",
          repoUrl: "https://github.com/o/private",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
          defaultKinds: false,
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-private",
          title: "private task",
          content: "inert body",
        }),
        "task",
      );
      const id = ulid();
      await db.insert(events).values({
        id,
        taskId: task.id,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId, text: "secret" },
      });
      const auth = await getAuth();
      const outsider = await signUpAndCreateOrganization({
        auth,
        email: "outsider@example.com",
        password: "password12345",
        handle: "outsider",
        organizationHandle: "outsider-org",
      });
      const ctx = await createTRPCContext(outsider.headers);
      ctx.db = db;
      const outsiderCaller = appRouter.createCaller(ctx);
      expect(
        await outsiderCaller.search.messageTarget({
          projectId: project.id,
          taskId: task.id,
          eventId: id,
        }),
      ).toEqual({ visible: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("search.everything — query shape, counts and input hardening", () => {
  const groupRows = (
    result: Awaited<
      ReturnType<Awaited<ReturnType<typeof adminCaller>>["caller"]["search"]["everything"]>
    >,
  ) => ({
    backlog: result.backlog.length,
    archive: result.archive.length,
    document: result.documents.length,
    memory: result.memories.length,
    message: result.messages.length,
    workflow: result.workflows.length,
    role: result.roles.length,
  });

  it("reports the full match count for every group in All and every focused mode", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      await seedEveryGroup(db, caller, { organizationId, userId, term: "quillwort", n: 8 });
      const expected = {
        backlog: 6,
        archive: 2,
        document: 8,
        memory: 8,
        message: 8,
        workflow: 8,
        role: 8,
      };

      const all = await caller.search.everything({ query: "quillwort" });
      expect(all.counts).toEqual(expected);
      // "All" caps every group at five rows; the counts still read the totals.
      expect(groupRows(all)).toEqual({
        ...expected,
        backlog: 5,
        document: 5,
        memory: 5,
        message: 5,
        workflow: 5,
        role: 5,
      });

      for (const group of SEARCH_GROUPS) {
        const focused = await caller.search.everything({ query: "quillwort", groups: [group] });
        expect(focused.counts).toEqual(expected);
        const rows = groupRows(focused);
        expect(rows[group]).toBe(expected[group]);
        for (const other of SEARCH_GROUPS) {
          if (other !== group) expect(rows[other]).toBe(0);
        }
      }

      const taskGroups = await caller.search.taskGroups({
        query: "quillwort",
        groups: ["archive"],
      });
      expect(taskGroups.counts).toEqual({ backlog: 6, archive: 2 });
      expect(taskGroups.backlog).toEqual([]);
      expect(taskGroups.archive).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["project", "account"] as const)(
    "excludes all hit and count branches under the %s deletion clock",
    async (clock) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { caller, organizationId, userId } = await adminCaller(db);
        const query = "quillwort";
        let deletingAccountId = organizationId;
        if (clock === "account") {
          const deletingAccount = await seedAccount(db, { slug: "deleting-org" });
          deletingAccountId = deletingAccount.id;
          await db.insert(members).values({
            id: ulid(),
            organizationId: deletingAccountId,
            userId,
            role: "owner",
            createdAt: new Date(),
          });
        }
        const { project: liveProject } = await seedEveryGroup(db, caller, {
          organizationId,
          userId,
          term: query,
          n: 3,
          projectSlug: "live",
        });
        const { project: deletingProject } = await seedEveryGroup(db, caller, {
          organizationId: deletingAccountId,
          userId,
          term: query,
          n: 3,
          projectSlug: "deleting",
        });
        const expected = {
          backlog: 1,
          archive: 2,
          document: 3,
          memory: 3,
          message: 3,
          workflow: 3,
          role: 3,
        };
        const before = await caller.search.everything({ query });
        expect(before.counts).toEqual({
          backlog: 2,
          archive: 4,
          document: 6,
          memory: 6,
          message: 6,
          workflow: 6,
          role: 6,
        });

        if (clock === "project") {
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, deletingProject.id));
        } else {
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, deletingAccountId));
        }

        const all = await caller.search.everything({ query });
        expect(all.counts).toEqual(expected);
        expect(groupRows(all)).toEqual(expected);
        for (const rows of [
          all.backlog,
          all.archive,
          all.documents,
          all.memories,
          all.messages,
          all.workflows,
          all.roles,
        ]) {
          expect([...new Set(rows.map((row) => row.projectId))]).toEqual([liveProject.id]);
        }

        for (const group of SEARCH_GROUPS) {
          const focused = await caller.search.everything({ query, groups: [group] });
          expect(focused.counts).toEqual(expected);
          expect(groupRows(focused)[group]).toBe(expected[group]);
        }

        const taskGroups = await caller.search.taskGroups({ query });
        expect(taskGroups.counts).toEqual({ backlog: 1, archive: 2 });
        expect(taskGroups.backlog.map((row) => row.projectId)).toEqual([liveProject.id]);
        expect(taskGroups.archive.map((row) => row.projectId)).toEqual([
          liveProject.id,
          liveProject.id,
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("runs one query per group plus the document authority projection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId, headers } = await adminCaller(db);
      await seedEveryGroup(db, caller, { organizationId, userId, term: "brambleton", n: 2 });
      const observed = await observedCaller(pglite, headers);

      observed.queries.length = 0;
      const withDocuments = await observed.caller.search.everything({ query: "brambleton" });
      expect(withDocuments.documents).toHaveLength(2);
      // 7 group queries + 3 authority queries (provider rows, pins, canvas mirrors).
      expect(observed.queries).toHaveLength(10);

      observed.queries.length = 0;
      const withoutDocuments = await observed.caller.search.everything({
        query: "brambleton memory",
        groups: ["memory"],
      });
      expect(withoutDocuments.memories).toHaveLength(2);
      expect(withoutDocuments.counts.document).toBe(2);
      // Focused: one rows query for memories, count-only for the other six.
      expect(observed.queries).toHaveLength(7);

      observed.queries.length = 0;
      const allWithoutDocuments = await observed.caller.search.everything({ query: "task" });
      expect(allWithoutDocuments.archive).toHaveLength(2);
      expect(allWithoutDocuments.documents).toEqual([]);
      expect(allWithoutDocuments.counts.document).toBe(0);
      // All mode with no document rows: the 7 group queries and no authority projection.
      expect(observed.queries).toHaveLength(7);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks a match past the first headline window in long chat and task text", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, userId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-long",
          repoUrl: "https://github.com/o/long",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const filler = "lorem ipsum dolor ".repeat(1500);
      expect(filler.length).toBeGreaterThan(16384);
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-long",
          title: "long body",
          content: `${filler} zanzibarite`,
        }),
        "task",
      );
      await db.insert(events).values({
        id: ulid(),
        taskId: task.id,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId, text: `${filler} zanzibarite` },
      });

      const hits = await caller.search.everything({ query: "zanzibarite" });
      expect(hits.backlog.map((row) => row.id)).toEqual([task.id]);
      expect(hits.backlog[0]?.snippet).toContain(`${HL_START}zanzibarite${HL_STOP}`);
      expect(hits.messages).toHaveLength(1);
      expect(hits.messages[0]?.snippet).toContain(`${HL_START}zanzibarite${HL_STOP}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks stemmed, prefix and literal matches deep in long documents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-long-docs",
          repoUrl: "https://github.com/o/long-docs",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-long-docs",
          title: "Document owner",
          content: "Owner of the long documents.",
        }),
        "task",
      );
      const filler = "lorem ipsum dolor ".repeat(2000);
      expect(filler.length).toBeGreaterThan(32000);
      // [query, body, the word the snippet must mark]
      const cases = [
        ["zanzibarite", `${filler} zanzibarite`, "zanzibarite"],
        // english stems both to `polici`; neither spelling occurs in the other.
        ["policies", `${filler} policy`, "policy"],
        // `runtime` stems to `runtim`, so the opening word is no match for `run`.
        ["running", `runtime ${filler} running`, "running"],
        // Stopword prefixes reach these through the `unc_simple` halves.
        ["not", `${filler} notifications`, "notifications"],
        ["for", `${filler} format`, "format"],
        ["can", `${filler} canvas`, "canvas"],
      ] as const;
      const ids = cases.map(() => ulid());
      await insertDocumentFixtures(
        db,
        cases.map(([query, body], index) => ({
          id: ids[index] ?? "",
          projectId: project.id,
          taskId: task.id,
          sourceTaskId: task.id,
          sourceTaskNumber: task.number,
          sourceTaskTitle: task.title,
          seq: index + 1,
          kind: GENERAL_DOCUMENT_KIND_NAME,
          title: `Long document ${query}`,
          body,
        })),
      );

      for (const [index, [query, , marked]] of cases.entries()) {
        const hits = await caller.search.everything({ query, groups: ["document"] });
        const hit = hits.documents.find((row) => row.id === ids[index]);
        expect(hit, query).toBeDefined();
        expect(hit?.snippet, query).toContain(`${HL_START}${marked}${HL_STOP}`);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("puts the task a numeric query names first, archived or not", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-numbers",
          repoUrl: "https://github.com/o/numbers",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const named = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-named",
          title: "Quokka refactor",
          content: "Nothing numeric in here.",
        }),
        "named task",
      );
      const number = String(named.number);
      const mentions = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-mentions",
          title: `Follow up on ${number} ${number} ${number}`,
          content: `Picks up where ${number} stopped.`,
        }),
        "mentioning task",
      );

      for (const query of [number, `#${number}`]) {
        const hits = await caller.search.everything({ query });
        expect(
          hits.backlog.map((row) => [row.id, row.numberMatch]),
          query,
        ).toEqual([
          [named.id, true],
          [mentions.id, false],
        ]);
      }

      await installLegacyTaskStatusPreset(db, named.id, "completed");
      const archived = await caller.search.everything({ query: `#${number}` });
      expect(archived.archive.map((row) => [row.id, row.numberMatch])).toEqual([[named.id, true]]);
      expect(archived.backlog.map((row) => [row.id, row.numberMatch])).toEqual([
        [mentions.id, false],
      ]);
      expect(archived.counts.archive).toBe(1);

      const text = await caller.search.everything({ query: "quokka" });
      expect(text.archive.map((row) => [row.id, row.numberMatch])).toEqual([[named.id, false]]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects overlong queries, treats NUL as a word break, and survives odd input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await adminCaller(db);
      const project = must(
        await caller.project.createForAccount({
          accountId: organizationId,
          slug: "p-input",
          repoUrl: "https://github.com/o/input",
          defaultBranch: "main",
          gitProvider: "github",
          gitToken: await sealTestSecret(db, organizationId, "tok"),
        }),
        "project",
      );
      const task = must(
        await caller.task.create({
          projectId: project.id,
          slug: "t-input",
          title: "abcword defword",
          content: "body",
        }),
        "task",
      );

      const tooLong = "x".repeat(SEARCH_QUERY_MAX_CHARS + 1);
      await expect(caller.search.everything({ query: tooLong })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(caller.search.taskGroups({ query: tooLong })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(
        caller.search.everything({ query: "x".repeat(SEARCH_QUERY_MAX_CHARS) }),
      ).resolves.toBeDefined();

      const nul = "abcword\u0000defword";
      expect((await caller.search.everything({ query: nul })).backlog.map((row) => row.id)).toEqual(
        [task.id],
      );
      expect((await caller.search.taskGroups({ query: nul })).backlog.map((row) => row.id)).toEqual(
        [task.id],
      );
      expect((await caller.search.everything({ query: "\u0000" })).counts.backlog).toBe(0);

      const odd = [
        "'",
        "''",
        "\\",
        "a\\",
        "a'b",
        ":*",
        "a:*",
        "&",
        "|",
        "!",
        "!!",
        "(",
        ")",
        "<->",
        "a & b",
        "-",
        "--",
        '"',
        '"unterminated',
        'foo"bar',
        "or",
        "a or",
        "...",
        "///",
        "a/b/c.ts",
        "😀",
        "日本語",
        "\u0001",
        "\t",
        "a\nb",
        "\u200b",
        "\ud800",
        "ab ".repeat(85),
      ];
      for (const query of odd) {
        await expect(
          caller.search.everything({ query }),
          JSON.stringify(query),
        ).resolves.toBeDefined();
        await expect(
          caller.search.taskGroups({ query }),
          JSON.stringify(query),
        ).resolves.toBeDefined();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
