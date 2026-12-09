import { sealTestSecret } from "../helpers/secrets";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { PGlite } from "@electric-sql/pglite";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { agents, events, roles, tasks } from "@/server/db/schema";
import type { EventPayloadJson } from "@/server/db/json-types";
import { decodeTime, ulid } from "ulid";
import { insertTaskEventRow, insertTaskEventRows, mintTaskEventId } from "@/server/engine/events";
import {
  CUTOVER_EVENT_ID_PREFIX,
  setTaskEventClockForTest,
  taskEventIdSql,
} from "@/server/engine/event-id";
import { lifecycleEffectOriginKey } from "@/server/task-state/effects/arm";
import {
  hasUndeliveredUiEvents,
  readUiCatchUpEvents,
  resumeHorizonFromActivity,
  setResumeHorizonReaderForTests,
} from "@/server/ui/catch-up";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { readStaleJournals } from "@/server/ui/journal-heads";
import type { ChatVerbosity } from "@/lib/transcript-verbosity";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";
import { must } from "../helpers/assert";

interface Fixture {
  userId: string;
  outsiderId: string;
  taskId: string;
  agentA: number;
  agentB: number;
}

let pglite: PGlite;
let fx: Fixture;
let seq = 0;

async function seed(): Promise<Fixture> {
  seq += 1;
  const auth = await getAuth();
  const owner = await signUpAndCreateOrganization({
    auth,
    email: `heads${String(seq)}@example.com`,
    password: "password12345",
    handle: `heads${String(seq)}`,
    organizationHandle: `heads-org-${String(seq)}`,
  });
  const outsider = await signUpAndCreateOrganization({
    auth,
    email: `heads-out${String(seq)}@example.com`,
    password: "password12345",
    handle: `headsout${String(seq)}`,
    organizationHandle: `heads-out-org-${String(seq)}`,
  });
  const callerHeaders = new Headers(owner.headers);
  const { createTRPCContext } = await import("@/server/trpc/context");
  const { appRouter } = await import("@/server/trpc/router");
  const caller = appRouter.createCaller(await createTRPCContext(callerHeaders));
  const project = must(
    await caller.project.createForAccount({
      accountId: owner.organizationId,
      slug: `heads-proj-${String(seq)}`,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(getDb(), owner.organizationId, "tok"),
    }),
    "project",
  );
  const task = must(
    await caller.task.create({ projectId: project.id, slug: "t", title: "T", content: "T" }),
    "task",
  );
  const db = getDb();
  const roleId = must(
    (await db.select({ id: roles.id }).from(roles).where(eq(roles.projectId, project.id)))[0],
    "role",
  ).id;
  const inserted = await db
    .insert(agents)
    .values(
      ["a", "b"].map((wire, i) => ({
        taskId: task.id,
        roleId,
        state: "idle" as const,
        agentConfig: { type: "claude" as const, model: "sonnet" },
        worktreePath: "",
        branchName: "",
        wireName: wire,
        instanceIndex: i + 1,
      })),
    )
    .returning();
  return {
    userId: owner.userId,
    outsiderId: outsider.userId,
    taskId: task.id,
    agentA: must(inserted[0], "agentA").id,
    agentB: must(inserted[1], "agentB").id,
  };
}

/** Inserts one row and returns its id. Ids are monotonic in insertion order. */
async function add(
  payload: EventPayloadJson,
  {
    agentId = null,
    source = "runtime",
  }: { agentId?: number | null; source?: "runtime" | "user" } = {},
): Promise<string> {
  const id = mintTaskEventId();
  await getDb()
    .insert(events)
    .values({ id, taskId: fx.taskId, agentId, eventType: payload.type, source, payload });
  return id;
}

const userChat = (text: string) =>
  add({ type: "UserChat", userId: fx.userId, text }, { source: "user" });

const presentationWorktree = (agentId: number) =>
  add(
    {
      type: "WorktreeChanged",
      agentId: String(agentId),
      dirty: true,
      changedFiles: [{ path: "a.ts", kind: "modified", additions: 1, deletions: 0 }],
      uncommittedOnly: true,
    },
    { agentId },
  );

const lifecycleWorktree = (agentId: number) =>
  add(
    {
      type: "WorktreeChanged",
      uncommittedOnly: true,
      agentId,
      executionGeneration: 0,
      runtimeId: "runtime-1",
      spawnIncarnationId: null,
      streamObsoleteReason: "stream superseded",
      dirty: true,
      changedFileCount: 1,
    },
    { agentId },
  );

const presentationCommit = (agentId: number) =>
  add(
    {
      type: "CommitDetected",
      agentId: String(agentId),
      sha: "0123456789abcdef",
      branch: "unc/t-1/coordinator",
      message: "commit",
      changedFiles: [],
    },
    { agentId },
  );

const lifecycleCommit = (agentId: number) =>
  add(
    {
      type: "CommitDetected",
      agentId,
      executionGeneration: 0,
      runtimeId: "runtime-1",
      spawnIncarnationId: null,
      sha: "0123456789abcdef",
      branch: "unc/t-1/coordinator",
      message: "commit",
      changedFileCount: 0,
    },
    { agentId },
  );

/** What the `/api/task-events` catch-up actually delivers. */
async function catchUpDelivers(after: string | null, verbosity: ChatVerbosity): Promise<boolean> {
  const { rows } = await readUiCatchUpEvents(getDb(), { taskId: fx.taskId, after, verbosity });
  return rows.some((row) => uiEventWireFromRowOrNull(row) !== null);
}

/** The stale answer, asserted equal to the catch-up's own. */
async function stale(after: string | null, verbosity: ChatVerbosity = "verbose"): Promise<boolean> {
  const [task] = await getDb()
    .select({ floor: tasks.eventsVisibleAfterId })
    .from(tasks)
    .where(eq(tasks.id, fx.taskId));
  const answer = await hasUndeliveredUiEvents(getDb(), {
    taskId: fx.taskId,
    after,
    eventsVisibleAfterId: task?.floor ?? null,
    verbosity,
  });
  expect(answer).toBe(await catchUpDelivers(after, verbosity));
  return answer;
}

beforeEach(async () => {
  ({ pglite } = await createTestDatabase());
  fx = await seed();
});

afterEach(async () => {
  setTaskEventClockForTest(null);
  setResumeHorizonReaderForTests(null);
  await destroyTestDatabase(pglite);
});

describe("hasUndeliveredUiEvents", () => {
  it("is current at the newest row and stale behind it", async () => {
    const first = await userChat("one");
    const second = await userChat("two");
    expect(await stale(second)).toBe(false);
    expect(await stale(first)).toBe(true);
  });

  it("is stale for a null cursor with events and current with no visible events", async () => {
    expect(await stale(null)).toBe(false);
    await userChat("one");
    expect(await stale(null)).toBe(true);
  });

  it("is current in concise mode when only a verbose-only row is newer", async () => {
    const cursor = await userChat("one");
    await add(
      {
        type: "TokenUsage",
        agentId: String(fx.agentA),
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
      { agentId: fx.agentA },
    );
    expect(await stale(cursor, "concise")).toBe(false);
    expect(await stale(cursor, "verbose")).toBe(true);
  });

  it("reads nothing at or below eventsVisibleAfterId", async () => {
    await userChat("before reset");
    const floor = await userChat("reset point");
    await getDb().update(tasks).set({ eventsVisibleAfterId: floor }).where(eq(tasks.id, fx.taskId));
    expect(await stale(null)).toBe(false);
    await userChat("after reset");
    expect(await stale(null)).toBe(true);
  });

  it("is stale for presentation repository rows after the cursor", async () => {
    const cursor = await userChat("one");
    await presentationWorktree(fx.agentA);
    expect(await stale(cursor)).toBe(true);

    const next = await userChat("two");
    await presentationCommit(fx.agentA);
    expect(await stale(next)).toBe(true);
  });

  it("is current for lifecycle repository rows after the cursor", async () => {
    const cursor = await userChat("one");
    await lifecycleWorktree(fx.agentA);
    await lifecycleCommit(fx.agentA);
    expect(await stale(cursor)).toBe(false);
  });

  it("answers a null cursor by payload shape of repository rows", async () => {
    await lifecycleWorktree(fx.agentA);
    await lifecycleCommit(fx.agentA);
    expect(await stale(null)).toBe(false);
    await presentationCommit(fx.agentA);
    expect(await stale(null)).toBe(true);
  });

  it("walks past more than one page of lifecycle rows to an older presentation row", async () => {
    const cursor = await userChat("one");
    await presentationCommit(fx.agentA);
    for (let i = 0; i < 20; i++) await lifecycleCommit(fx.agentA);
    expect(await stale(cursor)).toBe(true);
  });

  it("is current when a newer same-agent lifecycle WorktreeChanged collapses the presentation row", async () => {
    const cursor = await userChat("one");
    await presentationWorktree(fx.agentA);
    await lifecycleWorktree(fx.agentA);
    expect(await catchUpDelivers(cursor, "verbose")).toBe(false);
    expect(await stale(cursor)).toBe(false);
  });

  it("is stale when the newer lifecycle WorktreeChanged belongs to another agent", async () => {
    const cursor = await userChat("one");
    await presentationWorktree(fx.agentA);
    await lifecycleWorktree(fx.agentB);
    expect(await stale(cursor)).toBe(true);
  });

  it("is stale through the finalizing AgentMessage of a delta above the cursor", async () => {
    const cursor = await userChat("one");
    await add(
      {
        type: "AgentResponseDelta",
        agentId: String(fx.agentA),
        responseId: 7,
        delta: "he",
      },
      { agentId: fx.agentA },
    );
    await add(
      {
        type: "AgentMessage",
        agentId: String(fx.agentA),
        responseId: 7,
        text: "hello",
      },
      { agentId: fx.agentA },
    );
    expect(await stale(cursor)).toBe(true);
  });
});

describe("readStaleJournals", () => {
  it("lists stale visible tasks only, once each", async () => {
    const cursor = await userChat("one");
    const request = {
      verbosity: "verbose" as const,
      cursors: [
        { taskId: fx.taskId, cursor: null },
        { taskId: fx.taskId, cursor: null },
        { taskId: "missing-task", cursor: null },
      ],
    };
    expect(await readStaleJournals(getDb(), fx.userId, request)).toEqual([fx.taskId]);
    expect(await readStaleJournals(getDb(), fx.outsiderId, request)).toEqual([]);
    expect(
      await readStaleJournals(getDb(), fx.userId, {
        verbosity: "verbose",
        cursors: [{ taskId: fx.taskId, cursor }],
      }),
    ).toEqual([]);
  });
});

describe("DB-clock task event ids", () => {
  /** A replica writing one chat with its own suffix minter, as its own process would. */
  async function replicaChat(suffix: string, text: string): Promise<string> {
    const [row] = await getDb()
      .insert(events)
      .values({
        id: taskEventIdSql(fx.taskId, suffix),
        taskId: fx.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fx.userId, text },
      })
      .returning();
    return must(row, "inserted chat").id;
  }
  const replay = (after: string | null) =>
    readUiCatchUpEvents(getDb(), { taskId: fx.taskId, after, verbosity: "verbose" });
  /** Every open transaction certified as finished: H never caps the cursor. */
  const quietDatabase = () => {
    setResumeHorizonReaderForTests(() => Promise.resolve("7ZZZZZZZZY" + "Z".repeat(16)));
  };

  it("delivers a lagging replica's later row to a client resuming from the certified cursor", async () => {
    quietDatabase();
    const t = Date.now() + 60_000;
    setTaskEventClockForTest(t);
    const e1 = await replicaChat("ZZZZZZ0000000001", "from A");
    const first = await replay(null);
    expect(first.rows.map((row) => row.id)).toContain(e1);
    const resumeAfter = must(first.horizon, "certified cursor");
    expect(resumeAfter >= e1).toBe(true);
    // B's clock runs 50 ms behind A's, and its suffix sorts below A's.
    setTaskEventClockForTest(t - 50);
    const e2 = await replicaChat("0000000000000001", "from B");
    expect(e2 > e1).toBe(true);
    expect((await replay(resumeAfter)).rows.map((row) => row.id)).toEqual([e2]);
  });

  it("mints ids whose time is at or after the row's createdAt", async () => {
    const row = must(
      await insertTaskEventRow(getDb(), {
        taskId: fx.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fx.userId, text: "hi" },
      }),
      "chat",
    );
    expect(decodeTime(row.id)).toBeGreaterThanOrEqual(row.createdAt.getTime());
  });

  it("mints valid ids below the cutover sentinel and keeps the sentinel out of the replay head", async () => {
    quietDatabase();
    const sentinel = `${CUTOVER_EVENT_ID_PREFIX}${"0".repeat(15)}1`;
    await getDb()
      .insert(events)
      .values({
        id: sentinel,
        taskId: fx.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fx.userId, text: "retained by the cutover" },
      });
    const chat = must(
      await insertTaskEventRow(getDb(), {
        taskId: fx.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fx.userId, text: "after the cutover" },
      }),
      "chat",
    );
    const lifecycle = must(
      await insertTaskEventRow(getDb(), {
        taskId: fx.taskId,
        agentId: fx.agentA,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          type: "WorktreeChanged",
          uncommittedOnly: true,
          agentId: fx.agentA,
          executionGeneration: 0,
          runtimeId: "runtime-1",
          spawnIncarnationId: null,
          streamObsoleteReason: "stream superseded",
          dirty: true,
          changedFileCount: 1,
        },
      }),
      "lifecycle event",
    );
    for (const id of [chat.id, lifecycle.id]) {
      expect(id < CUTOVER_EVENT_ID_PREFIX).toBe(true);
      expect(() => lifecycleEffectOriginKey(id)).not.toThrow();
    }
    expect(lifecycle.id > chat.id).toBe(true);
    expect((await replay(null)).head).toBe(lifecycle.id);
  });

  it("keeps input order for one task's batch, even under a statement clock below the task max", async () => {
    await replicaChat("0000000000000001", "max");
    setTaskEventClockForTest(Date.now() - 3_600_000);
    const texts = ["one", "two", "three"];
    const rows = await getDb().transaction((tx) =>
      insertTaskEventRows(
        tx,
        texts.map((text, responseId) => ({
          taskId: fx.taskId,
          agentId: fx.agentA,
          eventType: "AgentMessage",
          source: "runtime" as const,
          payload: {
            type: "AgentMessage" as const,
            agentId: String(fx.agentA),
            responseId,
            text,
          },
        })),
      ),
    );
    expect(rows.map((row) => (row.payload as { text: string }).text)).toEqual(texts);
    const ids = rows.map((row) => row.id);
    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids.map((id) => id.slice(0, 10))).size).toBe(1);
  });

  it("mints above a reset floor that an ahead app clock wrote before the fix", async () => {
    quietDatabase();
    const floor = ulid(Date.now() + 120_000);
    await getDb()
      .insert(events)
      .values({
        id: floor,
        taskId: fx.taskId,
        agentId: null,
        eventType: "ConversationReset",
        source: "system",
        payload: { type: "ConversationReset" },
      });
    await getDb().update(tasks).set({ eventsVisibleAfterId: floor }).where(eq(tasks.id, fx.taskId));
    const chat = must(
      await insertTaskEventRow(getDb(), {
        taskId: fx.taskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: fx.userId, text: "after the floor" },
      }),
      "chat",
    );
    expect(chat.id > floor).toBe(true);
    expect((await replay(null)).rows.map((row) => row.id)).toContain(chat.id);
  });

  it("certifies no resume horizon when activity is untracked or any backend is hidden or untracked", () => {
    const horizonMs = String(Date.UTC(2026, 10, 25));
    expect(resumeHorizonFromActivity({ track: "on", blind: false, horizonMs })).toBe(
      ulid(Number(horizonMs) - 1).slice(0, 10) + "Z".repeat(16),
    );
    expect(resumeHorizonFromActivity({ track: "off", blind: false, horizonMs })).toBeNull();
    // `bool_or(state IS NULL OR state = 'disabled')`: a hidden or disabled backend.
    expect(resumeHorizonFromActivity({ track: "on", blind: true, horizonMs })).toBeNull();
    expect(resumeHorizonFromActivity({ track: "on", blind: null, horizonMs })).toBeNull();
    expect(resumeHorizonFromActivity({ track: "on", blind: false, horizonMs: null })).toBeNull();
  });
});
