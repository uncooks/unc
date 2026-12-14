import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import { describe, expect, it, beforeAll, afterAll, afterEach, beforeEach } from "vitest";
import { ulid } from "ulid";
import { and, eq } from "drizzle-orm";
import {
  agents,
  events,
  accountIntegrationProjects,
  accountIntegrations,
} from "@/server/db/schema";
import { agentEventRowsNdjson } from "@/server/engine/session-events-export";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { type PGlite } from "@electric-sql/pglite";
import { promptSnapshotFingerprint } from "@/lib/agent-rules";
import { resetServerEnvCache } from "@/env/server";
import { buildEventsOnlyExport } from "@/server/engine/session-export-fallback";
import { getExport, exportBlob } from "@/server/engine/session-export-store";
import { getFileStorage, setFileStorageForTests } from "@/server/storage";
import { EXPORT_SPOOL_DIR } from "@/server/engine/session-export-spool";
import type { PendingSessionExport } from "@/server/runtime/session-export-waiter";
async function exportBytes(db: TestDb, id: string): Promise<Buffer> {
  const row = await getExport(db, id);
  if (!row?.blobId) throw new Error("Export has no blob");
  const blob = await exportBlob(db, row.blobId);
  if (!blob) throw new Error("Export blob missing");
  const parts: Buffer[] = [];
  for await (const part of (await getFileStorage(blob.backend).read(
    blob.objectKey,
  )) as AsyncIterable<Buffer>)
    parts.push(part);
  return Buffer.concat(parts);
}

describe("session-events-export", () => {
  /**
   * `agentEventRowsNdjson` — the archive half of the unified session export.
   *
   * Three properties matter here and none of them are shared with the transcript
   * replay query (`task.loadPreviousSession`), which is where the temptation to
   * reuse would come from:
   *
   *  - **Scope.** Exactly `(taskId, agentId)`. A capability minted for one export
   *    must not be able to read a sibling agent's feed, and the registry-scoped
   *    route trusts this function to be the enforcement point.
   *  - **Completeness.** No row cap, no verbosity filter, no `ConversationReset`
   *    floor, and no `uiEventWireFromRowOrNull` drop. An archive that silently
   *    omits the rows a strict wire schema rejects is worse than no archive.
   *  - **Paging.** Keyset on `events.id`, page size 1000. The boundary case is
   *    seeded past 1000 rows on purpose: an off-by-one in the cursor advance
   *    would either duplicate or skip exactly one row per page, and a 5-row
   *    fixture would never see it.
   */

  /** Drain the generator into one string. */
  async function collect(db: TestDb, taskId: string, agentId: number): Promise<string> {
    let out = "";
    for await (const chunk of agentEventRowsNdjson(db, taskId, agentId)) out += chunk;
    return out;
  }

  interface NdjsonRow {
    id: string;
    taskId: string;
    agentId: number | null;
    eventType: string;
    source: string;
    payload: { type: string };
    createdAt: string;
  }

  /** Parse NDJSON, asserting the framing itself along the way. */
  function parseNdjson(text: string): NdjsonRow[] {
    if (text === "") return [];
    // Every chunk the generator yields is newline-terminated, so the text ends
    // with "\n" and splitting leaves exactly one trailing empty segment.
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.split("\n");
    expect(lines.pop()).toBe("");
    return lines.map((line) => JSON.parse(line) as NdjsonRow);
  }

  function eventRow(
    taskId: string,
    agentId: number,
    overrides?: Partial<typeof events.$inferInsert>,
  ): typeof events.$inferInsert {
    return {
      id: ulid(),
      taskId,
      agentId,
      eventType: "AgentMessage",
      source: "agent",
      payload: { type: "AgentMessage", agentId: String(agentId), text: "hi" },
      createdAt: new Date(),
      ...overrides,
    } as typeof events.$inferInsert;
  }

  describe("agentEventRowsNdjson — scope and ordering", () => {
    let db: TestDb;
    let pglite: PGlite;
    let s: ScaffoldResult;
    let otherTask: ScaffoldResult;
    let coordId: number;
    let workerId: number;
    let mine: string[];

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      s = await scaffoldTask(db, { taskSlug: `ndjson-${ulid().slice(0, 8)}` });
      coordId = s.coordinator.id;
      workerId = s.worker?.id ?? 0;
      expect(workerId).toBeGreaterThan(0);

      // A second task under the SAME account, whose agent rows also belong to
      // `coordId`'s account — the taskId half of the scope predicate is the only
      // thing that can exclude them.
      otherTask = await scaffoldTask(db, {
        accountId: s.accountId,
        userId: s.userId,
        taskNumber: 2,
        taskSlug: `ndjson-other-${ulid().slice(0, 8)}`,
      });

      // Interleave the three groups so ordering cannot pass by insertion luck.
      const rows: (typeof events.$inferInsert)[] = [];
      mine = [];
      for (let i = 0; i < 6; i++) {
        const own = eventRow(s.taskId, coordId);
        mine.push(own.id);
        rows.push(own);
        rows.push(eventRow(s.taskId, workerId));
        rows.push(eventRow(otherTask.taskId, otherTask.coordinator.id));
      }
      // A row with a NULL agent_id on the same task: task-scoped but agent-less
      // (the column is `set null` on agent delete), so it belongs to nobody's
      // export.
      rows.push(eventRow(s.taskId, coordId, { agentId: null }));
      await db.insert(events).values(rows);
      mine = (
        await db
          .select({ id: events.id })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.agentId, coordId)))
      ).map((row) => row.id);
    });

    afterAll(async () => {
      await destroyTestDatabase(pglite);
    });

    it("returns only the (taskId, agentId) pair's rows", async () => {
      const got = parseNdjson(await collect(db, s.taskId, coordId));
      expect(got.map((r) => r.id).sort()).toEqual([...mine].sort());
      expect(got.every((r) => r.taskId === s.taskId)).toBe(true);
      expect(got.every((r) => r.agentId === coordId)).toBe(true);
    });

    it("excludes another agent's rows on the same task", async () => {
      const got = parseNdjson(await collect(db, s.taskId, workerId));
      expect(got).toHaveLength(7);
      expect(got.some((r) => mine.includes(r.id))).toBe(false);
    });

    it("excludes the same agent id on a different task", async () => {
      // Deliberately query the OTHER task with THIS task's agent id: a scope that
      // only filtered on agentId would return the other task's rows; one that
      // only filtered on taskId would return them too. Both must be empty.
      expect(parseNdjson(await collect(db, otherTask.taskId, coordId))).toHaveLength(0);
      expect(parseNdjson(await collect(db, s.taskId, otherTask.coordinator.id))).toHaveLength(0);
    });

    it("emits rows in ascending events.id order", async () => {
      const got = parseNdjson(await collect(db, s.taskId, coordId));
      const ids = got.map((r) => r.id);
      expect(ids).toEqual([...ids].sort());
    });

    it("yields nothing for an agent with no events", async () => {
      const [ghost] = await db
        .insert(agents)
        .values({
          taskId: s.taskId,
          roleId: s.workerRoleId,
          state: "idle",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w-ghost",
          branchName: "b-ghost",
          wireName: "ghost",
          instanceIndex: 9,
        })
        .returning();
      expect(ghost).toBeTruthy();
      expect(await collect(db, s.taskId, ghost?.id ?? -1)).toBe("");
    });

    it("emits every DB column as valid JSON on each line", async () => {
      const got = parseNdjson(await collect(db, s.taskId, coordId));
      expect(got.length).toBeGreaterThan(0);
      for (const row of got) {
        expect(typeof row.id).toBe("string");
        expect(row.taskId).toBe(s.taskId);
        expect(row.agentId).toBe(coordId);
        expect(typeof row.eventType).toBe("string");
        expect(typeof row.source).toBe("string");
        expect(row.payload).toBeTypeOf("object");
        // `createdAt` is a Date column; JSON.stringify turns it into an ISO
        // string, which must round-trip back to a real instant.
        expect(Number.isNaN(Date.parse(row.createdAt))).toBe(false);
      }
    });
  });

  describe("agentEventRowsNdjson — losslessness", () => {
    let db: TestDb;
    let pglite: PGlite;

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterAll(async () => {
      await destroyTestDatabase(pglite);
    });

    it("keeps rows the UI wire schema drops, verbose-only rows, and rows before a ConversationReset", async () => {
      const s = await scaffoldTask(db, { taskSlug: `lossless-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;

      // 1. A row `uiEventWireFromRowOrNull` refuses: an event type the strict
      //    wire union has no member for. This is precisely the shape an archive
      //    exists to preserve — a since-removed or malformed payload.
      const unrenderable = eventRow(s.taskId, agentId, {
        eventType: "SomeSinceRemovedEventType",
        source: "system",
        payload: { type: "SomeSinceRemovedEventType", nonsense: true } as never,
      });
      // 2. A verbosity-filtered row: `AgentThinking` is verbose-only, so concise
      //    replay hides it.
      const verboseOnly = eventRow(s.taskId, agentId, {
        eventType: "AgentThinking",
        source: "agent",
        payload: { type: "AgentThinking", agentId: String(agentId), text: "..." } as never,
      });
      // 3. Rows straddling a ConversationReset: replay floors at the reset, an
      //    archive must not.
      const beforeReset = eventRow(s.taskId, agentId);
      const reset = eventRow(s.taskId, agentId, {
        eventType: "ConversationReset",
        source: "system",
        payload: { type: "ConversationReset", agentId: String(agentId) } as never,
      });
      const afterReset = eventRow(s.taskId, agentId);

      await db.insert(events).values([beforeReset, unrenderable, verboseOnly, reset, afterReset]);

      // Guard the premise: if the wire helper ever starts accepting this row the
      // test stops proving anything, so fail loudly rather than pass vacuously.
      const rendered = uiEventWireFromRowOrNull({
        ...(unrenderable as typeof events.$inferSelect),
        createdAt: new Date(),
      });
      expect(rendered).toBeNull();

      const ids = parseNdjson(await collect(db, s.taskId, agentId)).map((r) => r.id);
      expect(ids).toContain(unrenderable.id);
      expect(ids).toContain(verboseOnly.id);
      expect(ids).toContain(beforeReset.id);
      expect(ids).toContain(reset.id);
      expect(ids).toContain(afterReset.id);
      expect(ids).toHaveLength(6);
    });

    it("applies no row cap — 2500 rows all come back, no duplicates and no gaps", async () => {
      // The page size is 1000, so this crosses the boundary twice and ends on a
      // short page. `task.loadPreviousSession` caps at 2000; if that cap ever
      // leaks into this path, 2500 becomes 2000 and this fails.
      const s = await scaffoldTask(db, { taskSlug: `paging-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      const TOTAL = 2500;

      const expected: string[] = [];
      const batch: (typeof events.$inferInsert)[] = [];
      for (let i = 0; i < TOTAL; i++) {
        const row = eventRow(s.taskId, agentId, {
          payload: {
            type: "AgentMessage",
            agentId: String(agentId),
            responseId: i,
            text: `msg-${String(i)}`,
          },
        });
        expected.push(row.id);
        batch.push(row);
      }
      // ULIDs generated in the same millisecond are monotonic within a process,
      // so insertion order IS id order — sort anyway so the expectation is about
      // the query, not about ulid()'s internals.
      expected.sort();
      for (let i = 0; i < batch.length; i += 500) {
        await db.insert(events).values(batch.slice(i, i + 500));
      }

      const got = parseNdjson(await collect(db, s.taskId, agentId)).map((r) => r.id);
      expect(got).toHaveLength(TOTAL + 1);
      expect(new Set(got).size).toBe(TOTAL + 1);
      expect(got.filter((id) => expected.includes(id))).toEqual(expected);
    });

    it("terminates on an exact multiple of the page size", async () => {
      // 1000 rows: the first page is full, so the generator must issue one more
      // query, get zero rows, and stop — the branch a `rows.length < PAGE_SIZE`
      // early return never exercises.
      const s = await scaffoldTask(db, { taskSlug: `exact-page-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      const batch: (typeof events.$inferInsert)[] = [];
      for (let i = 0; i < 1000; i++) batch.push(eventRow(s.taskId, agentId));
      for (let i = 0; i < batch.length; i += 500) {
        await db.insert(events).values(batch.slice(i, i + 500));
      }

      const got = parseNdjson(await collect(db, s.taskId, agentId));
      expect(got).toHaveLength(1001);
      expect(new Set(got.map((r) => r.id)).size).toBe(1001);
    });
  });
});

describe("session-export-fallback", () => {
  /**
   * The events-only fallback ZIP — what a user gets when the runtime cannot
   * contribute a transcript (disconnected, refused the command, or overran the
   * 120 s waiter).
   *
   * The contract is: *always* hand back a real, openable ZIP, and put the reason
   * the transcript is missing INSIDE it. A toast is gone the moment the tab is
   * closed; a ZIP that surfaces in someone's downloads folder six months later
   * has to explain itself. So `manifest.warnings` is asserted for content, not
   * just presence, and `events.jsonl` is compared line-for-line against the
   * generator that produced it.
   */

  let dir: string;

  beforeEach(async () => {
    process.env.VITEST = "true";
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-session-export-fallback-"));
    process.env.UPLOADS_DIR = dir;
    resetServerEnvCache();
    setFileStorageForTests("local", null);
  });

  afterEach(async () => {
    setFileStorageForTests("local", null);
    await fsp.rm(dir, { recursive: true, force: true });
    delete process.env.UPLOADS_DIR;
    resetServerEnvCache();
  });

  interface ManifestJson {
    exportId: string;
    taskId: string;
    agentId: number;
    agentName: string;
    adapter: string;
    sessionId: string | null;
    exportedAt: string;
    warnings: string[];
  }

  /** Member names only — JSZip also lists a `spawn/` directory entry. */
  function zipFileNames(zip: JSZip): string[] {
    return Object.keys(zip.files)
      .filter((name) => !zip.files[name]?.dir)
      .sort();
  }

  async function seedEvents(db: TestDb, taskId: string, agentId: number, n: number): Promise<void> {
    const rows: (typeof events.$inferInsert)[] = [];
    for (let i = 0; i < n; i++) {
      rows.push({
        id: ulid(),
        taskId,
        agentId,
        eventType: "AgentMessage",
        source: "agent",
        payload: { type: "AgentMessage", agentId: String(agentId), text: `line ${String(i)}` },
        createdAt: new Date(),
      } as typeof events.$inferInsert);
    }
    if (rows.length > 0) await db.insert(events).values(rows);
  }

  function meta(
    exportId: string,
    taskId: string,
    agentId: number,
    accountId: string,
  ): PendingSessionExport {
    return {
      exportId,
      taskId,
      agentId,
      accountId,
      requestedBy: "fixture-user",
      projectId: "fixture-project",
      filename: `unc-session-${taskId}-${String(agentId)}.zip`,
      createdAt: Date.now(),
    };
  }

  describe("buildEventsOnlyExport", () => {
    let db: TestDb;
    let pglite: PGlite;

    beforeEach(async () => {
      ({ db, pglite } = await createTestDatabase());
    });

    afterEach(async () => {
      await destroyTestDatabase(pglite);
    });

    it("writes an openable ZIP with manifest.json + events.jsonl and the reason inside", async () => {
      const s = await scaffoldTask(db, { taskSlug: `fb-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      await seedEvents(db, s.taskId, agentId, 12);

      const exportId = ulid();
      const warning =
        "The agent's runtime is not connected — this export contains the event feed only.";
      const result = await buildEventsOnlyExport(
        db,
        meta(exportId, s.taskId, agentId, s.accountId),
        {
          exportId,
          taskId: s.taskId,
          agentId,
          agentName: s.coordinator.wireName,
          adapter: "claude",
          sessionId: null,
          exportedAt: new Date().toISOString(),
        },
        [warning],
      );

      expect(result.url).toBe(`/api/session-export/${exportId}/download`);
      expect(result.filename).toBe(`unc-session-${s.taskId}-${String(agentId)}.zip`);

      const zip = await JSZip.loadAsync(await exportBytes(db, exportId));
      // `spawn/config.json` is the control plane's half of the launch snapshot —
      // the runtime writes the fuller one, and this path exists precisely because
      // the runtime cannot be reached. No `spawn/prompt.md`: this agent never had
      // a prompt snapshot.
      expect(zipFileNames(zip)).toEqual(["events.jsonl", "manifest.json", "spawn/config.json"]);

      const manifest = JSON.parse(
        await (zip.file("manifest.json")?.async("string") ?? Promise.resolve("null")),
      ) as ManifestJson;
      expect(manifest.exportId).toBe(exportId);
      expect(manifest.taskId).toBe(s.taskId);
      expect(manifest.agentId).toBe(agentId);
      expect(manifest.agentName).toBe(s.coordinator.wireName);
      expect(manifest.adapter).toBe("claude");
      expect(manifest.sessionId).toBeNull();
      // Presence is not enough — the point is that the reason is legible.
      expect(manifest.warnings).toEqual([warning]);
      expect(Number.isNaN(Date.parse(manifest.exportedAt))).toBe(false);

      // Round-trip: the archived NDJSON must equal what the generator emits.
      let expected = "";
      for await (const chunk of agentEventRowsNdjson(db, s.taskId, agentId)) expected += chunk;
      const archived = await (zip.file("events.jsonl")?.async("string") ?? Promise.resolve(""));
      expect(archived).toBe(expected);
      expect(archived.trimEnd().split("\n")).toHaveLength(13);
    });

    it("registers the export as downloadable and leaves no temp file behind", async () => {
      const s = await scaffoldTask(db, { taskSlug: `fb-reg-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      await seedEvents(db, s.taskId, agentId, 3);

      const exportId = ulid();
      await buildEventsOnlyExport(
        db,
        meta(exportId, s.taskId, agentId, s.accountId),
        {
          exportId,
          taskId: s.taskId,
          agentId,
          agentName: s.coordinator.wireName,
          adapter: "codex",
          sessionId: "sess-1",
          exportedAt: new Date().toISOString(),
        },
        ["nope"],
      );

      const completed = await getExport(db, exportId);
      expect(completed?.accountId).toBe(s.accountId);
      expect(completed?.taskId).toBe(s.taskId);
      expect(completed?.agentId).toBe(agentId);

      const entries = await fsp.readdir(EXPORT_SPOOL_DIR);
      expect(
        entries.some((name) => name.endsWith(".zip") && name === `${completed?.blobId ?? ""}.zip`),
      ).toBe(false);
    });

    it("still produces a valid ZIP for an agent with only its lifecycle baseline", async () => {
      // The degenerate case is the one most likely to reach a user: a worker that
      // errored before saying anything, exported after its runtime dropped. An
      // empty `events.jsonl` is correct; a corrupt or missing archive is not.
      const s = await scaffoldTask(db, { taskSlug: `fb-empty-${ulid().slice(0, 8)}` });
      const exportId = ulid();
      await buildEventsOnlyExport(
        db,
        meta(exportId, s.taskId, s.coordinator.id, s.accountId),
        {
          exportId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
          agentName: s.coordinator.wireName,
          adapter: "opencode",
          sessionId: null,
          exportedAt: new Date().toISOString(),
        },
        ["runtime gone"],
      );

      const zip = await JSZip.loadAsync(await exportBytes(db, exportId));
      expect(zipFileNames(zip)).toEqual(["events.jsonl", "manifest.json", "spawn/config.json"]);
      const archived = await zip.file("events.jsonl")?.async("string");
      expect(archived).toContain('"eventType":"AgentLifecycleCreated"');
    });

    it("survives a >1000-row feed, so the fallback shares the keyset paging path", async () => {
      // The fallback streams the same generator the runtime-fed path GETs. If
      // paging broke only under the stream-into-jszip framing, the events-only
      // ZIP would silently truncate at the page boundary.
      const s = await scaffoldTask(db, { taskSlug: `fb-page-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      await seedEvents(db, s.taskId, agentId, 1100);

      const exportId = ulid();
      await buildEventsOnlyExport(
        db,
        meta(exportId, s.taskId, agentId, s.accountId),
        {
          exportId,
          taskId: s.taskId,
          agentId,
          agentName: s.coordinator.wireName,
          adapter: "claude",
          sessionId: null,
          exportedAt: new Date().toISOString(),
        },
        ["runtime disconnected"],
      );

      const zip = await JSZip.loadAsync(await exportBytes(db, exportId));
      const archived = await (zip.file("events.jsonl")?.async("string") ?? Promise.resolve(""));
      const lines = archived.trimEnd().split("\n");
      expect(lines).toHaveLength(1101);
      expect(new Set(lines.map((l) => (JSON.parse(l) as { id: string }).id)).size).toBe(1101);
    });

    it("cleans up and rethrows when the export directory cannot be written", async () => {
      // `UPLOADS_DIR` pointing at a file rather than a directory is the cheap
      // stand-in for a full or read-only disk. The caller (tRPC) has no fallback
      // left at this point, so the error MUST propagate — silently returning a
      // url for a file that does not exist would 404 the user with no explanation.
      const s = await scaffoldTask(db, { taskSlug: `fb-fail-${ulid().slice(0, 8)}` });
      const blocker = path.join(dir, "blocker");
      await fsp.writeFile(blocker, "not a directory");
      process.env.UPLOADS_DIR = blocker;
      resetServerEnvCache();
      setFileStorageForTests("local", null);

      const exportId = ulid();
      await expect(
        buildEventsOnlyExport(
          db,
          meta(exportId, s.taskId, s.coordinator.id, s.accountId),
          {
            exportId,
            taskId: s.taskId,
            agentId: s.coordinator.id,
            agentName: s.coordinator.wireName,
            adapter: "claude",
            sessionId: null,
            exportedAt: new Date().toISOString(),
          },
          ["x"],
        ),
      ).rejects.toThrow();

      // And nothing was promoted to downloadable.
      expect(await getExport(db, exportId)).toBeNull();
    });

    it("carries the prompt and the config the control plane sent at spawn", async () => {
      // The whole reason the export exists is to answer "what was this agent
      // actually given?". With no runtime to ask, the control plane's own record
      // is the only answer available — and it must say which half it is, so
      // nobody reads a missing `args` as "the CLI got no flags".
      const s = await scaffoldTask(db, { taskSlug: `fb-spawn-${ulid().slice(0, 8)}` });
      const agentId = s.coordinator.id;
      const serverId = ulid();
      await db.insert(accountIntegrations).values({
        id: serverId,
        accountId: s.accountId,
        provider: "mcp",
        mcpTransport: "http",
        accessMode: "selected_projects",
        displayName: "metabase",
        alias: "metabase",
        url: "https://metabase.example.com/mcp",
        authType: "none",
      });
      await db.insert(accountIntegrationProjects).values({
        accountId: s.accountId,
        accountIntegrationId: serverId,
        projectId: s.projectId,
      });
      await db
        .update(agents)
        .set({
          promptSnapshot: "YOU ARE THE COORDINATOR",
          // The row-level pair check refuses a snapshot without its fingerprint.
          promptSnapshotFingerprint: promptSnapshotFingerprint("coordinator", {
            type: "claude",
            model: "opus",
          }),
          sessionId: "sess-9",
        })
        .where(eq(agents.id, agentId));

      const exportId = ulid();
      await buildEventsOnlyExport(
        db,
        meta(exportId, s.taskId, agentId, s.accountId),
        {
          exportId,
          taskId: s.taskId,
          agentId,
          agentName: s.coordinator.wireName,
          adapter: "claude",
          sessionId: "sess-9",
          exportedAt: new Date().toISOString(),
        },
        ["runtime gone"],
      );

      const zip = await JSZip.loadAsync(await exportBytes(db, exportId));
      expect(await zip.file("spawn/prompt.md")?.async("string")).toBe("YOU ARE THE COORDINATOR");

      const config = JSON.parse(
        await (zip.file("spawn/config.json")?.async("string") ?? Promise.resolve("null")),
      ) as {
        source: string;
        agentName: string;
        sessionId: string | null;
        promptFile: string | null;
        mcpServers: { alias: string; id: string }[] | null;
      };
      expect(config.source).toBe("control-plane");
      expect(config.agentName).toBe(s.coordinator.wireName);
      expect(config.sessionId).toBe("sess-9");
      expect(config.promptFile).toBe("prompt.md");
      expect(config.mcpServers).toEqual([{ alias: "metabase", id: serverId }]);
    });
  });
});
