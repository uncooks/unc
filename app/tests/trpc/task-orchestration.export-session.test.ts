import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { agentDataRemovals, tasks } from "@/server/db/schema";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import {
  createSessionExportWaiter,
  setSessionExportWaiterForTests,
} from "@/server/runtime/session-export-waiter";
import { setDefaultProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import assert from "node:assert/strict";
import os from "node:os";
/**
 * `task.exportAgentSession` end to end, through the real tRPC procedure, the
 * real HTTP route handlers and PGlite.
 *
 * The procedure's contract is "always resolve with a downloadable ZIP, or
 * throw" — never a partial, never a URL for a file that is not there. That
 * makes the interesting cases the ones where the runtime does NOT cooperate:
 *
 *  - runtime disconnected → events-only ZIP, reason recorded in the manifest;
 *  - runtime rejects / overruns → events-only ZIP under a **fresh** exportId,
 *    so the late upload the original id would still accept cannot overwrite the
 *    bytes the browser is about to download.
 *
 * The happy path is driven by having the `sendRuntimeCommand` mock behave like
 * a real runtime: it pulls the event feed through the events route with the
 * capability it was handed, zips it, and POSTs it back through the upload
 * route. So the two capability URLs in the command are exercised as URLs, not
 * just asserted as strings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import JSZip from "jszip";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { resetServerEnvCache } from "@/env/server";
import { agents, events, runtimes, sessionExports } from "@/server/db/schema";
import { installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "../helpers/replica";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { POST as UPLOAD_POST } from "@/app/api/session-export/[exportId]/route";
import { GET as EVENTS_GET } from "@/app/api/session-export/[exportId]/events/route";
import { getExport, exportBlob } from "@/server/engine/session-export-store";
import { getFileStorage, setFileStorageForTests } from "@/server/storage";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { TEST_SPAWN_INCARNATION_ID } from "../helpers/runtime-signal";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return { ...actual, isRuntimeConnected: vi.fn(() => true) };
});

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

import {
  isRuntimeConnected,
  resetRuntimeConnectionsForTests,
  sendCommandWithAck,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";

async function selectReplacementDefault(
  db: TestDb,
  owner: { accountId: string; projectId: string },
) {
  const replacement = await attachFixtureRepository(db, owner, {
    repoUrl: "https://github.com/o/replacement",
    forgeRepoId: "8",
    name: "replacement",
  });
  await db.transaction((tx) => setDefaultProjectRemote(tx, replacement));
  return replacement.repoUrl;
}

const connectedMock = vi.mocked(isRuntimeConnected);
const sendMock = vi.mocked(sendRuntimeCommand);

/** The one command variant under test, narrowed out of the wire union. */
type ExportCommand = Extract<RuntimeCommandBody, { type: "ExportAgentSession" }>;

/** Narrow a captured command body, failing loudly rather than casting blind. */
function asExportCommand(body: RuntimeCommandBody | undefined): ExportCommand {
  if (body?.type !== "ExportAgentSession") {
    throw new Error(`expected an ExportAgentSession command, got ${String(body?.type)}`);
  }
  return body;
}

let dir: string;
let db: TestDb;
let pglite: PGlite;
const verifiedOwner = {
  provider: "github",
  forgeOrigin: "https://github.com",
  repositoryId: "7",
} as const;
const pinnedRepoUrl = "https://www.github.com/o/parked";

beforeEach(async () => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  connectedMock.mockReturnValue(true);
  sendMock.mockResolvedValue({ commandId: "test", accepted: true } as never);
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), "unc-session-export-trpc-"));
  process.env.UPLOADS_DIR = dir;
  resetServerEnvCache();
  setFileStorageForTests("local", null);
  ({ db, pglite } = await createTestDatabase());
});

afterEach(async () => {
  resetRuntimeConnectionsForTests();
  await destroyTestDatabase(pglite);
  await fsp.rm(dir, { recursive: true, force: true });
  delete process.env.UPLOADS_DIR;
  resetServerEnvCache();
  setFileStorageForTests("local", null);
});

/** Signed-in user + org + task + agents, with a caller bound to the test db. */
async function setup(
  label: string,
  opts?: { withRuntime?: boolean; relay?: boolean; taskStatus?: "completed" },
) {
  const unique = ulid().slice(0, 10).toLowerCase();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `${label}-${unique}@example.com`,
    password: "password12345",
    handle: `${label}${unique}`,
    organizationHandle: `${label}-org-${unique}`,
  });
  const runtimeId =
    (opts?.withRuntime ?? true)
      ? (await createTestRuntime(db, { accountId: organizationId })).runtimeId
      : null;
  const s = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    taskSlug: `${label}-${unique}`,
    taskStatus: opts?.taskStatus,
    ...(runtimeId === null ? {} : { withRuntime: { coordinatorRuntimeId: runtimeId } }),
  });
  if (runtimeId !== null && !opts?.relay) {
    await connectTestRuntime(db, runtimeId);
  }
  await db
    .update(agents)
    .set({
      state: "unknown",
      worktreePath: `/repos/worktrees/frozen-store/${String(s.coordinator.id)}`,
      executionProjectId: s.projectId,
      executionRepo: {
        kind: "git",
        projectId: s.projectId,
        repoUrl: "https://github.com/o/parked",
        effectiveRepoUrl: pinnedRepoUrl,
        verifiedOwner,
        gitProvider: "github",
        defaultBranch: "main",
        readOnly: false,
      },
    })
    .where(eq(agents.id, s.coordinator.id));
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return { caller: appRouter.createCaller(ctx), headers, s, organizationId, runtimeId };
}

async function markRemoval(
  fixture: Awaited<ReturnType<typeof setup>>,
  scope: "checkout" | "agent" = "checkout",
) {
  const { runtimeId, s } = fixture;
  assert(runtimeId);
  const agentId = s.coordinator.id;
  await db.transaction(async (tx) => {
    await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, s.taskId)).for(TASK_ROW_LOCK);
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("update");
    await requestAgentDataRemoval(tx, [{ agentId, runtimeId, scope }]);
  });
  const row = await removalPending(db, runtimeId, agentId);
  assert(row);
  return row;
}

async function terminallyCleanedGitSession(label: string) {
  const fixture = await setup(label, { taskStatus: "completed" });
  const { s, runtimeId } = fixture;
  const agentId = s.coordinator.id;
  const sessionId = crypto.randomUUID();
  await db
    .update(agents)
    .set({
      sessionId,
      sessionProvisional: false,
      turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    })
    .where(eq(agents.id, agentId));
  await selectReplacementDefault(db, s);
  const row = await markRemoval(fixture);
  await settleAgentDataRemoval(db, row, { done: true });
  const [cleaned] = await db.select().from(agents).where(eq(agents.id, agentId));
  expect(cleaned).toMatchObject({
    worktreePath: "",
    sessionId,
    sessionProvisional: false,
    runtimeId,
    executionRepo: { kind: "git", effectiveRepoUrl: pinnedRepoUrl, verifiedOwner },
  });
  assert(cleaned?.executionRepo?.kind === "git");
  return { ...fixture, sessionId, executionRepo: cleaned.executionRepo };
}

async function seedEvents(taskId: string, agentId: number, n: number): Promise<string[]> {
  const rows: (typeof events.$inferInsert)[] = [];
  for (let i = 0; i < n; i++) {
    const id = ulid();
    rows.push({
      id,
      taskId,
      agentId,
      eventType: "AgentMessage",
      source: "agent",
      payload: { type: "AgentMessage", agentId: String(agentId), text: `m${String(i)}` },
      createdAt: new Date(),
    } as typeof events.$inferInsert);
  }
  await db.insert(events).values(rows);
  return (
    await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.agentId, agentId)))
  )
    .map(({ id }) => id)
    .sort();
}

/** Split a capability URL into the pieces the route handlers want. */
function parseCapabilityUrl(raw: string): { exportId: string; token: string; url: string } {
  const u = new URL(raw);
  const parts = u.pathname.split("/").filter(Boolean);
  // `/api/session-export/<id>` or `/api/session-export/<id>/events`
  const idx = parts.indexOf("session-export");
  return {
    exportId: decodeURIComponent(parts[idx + 1] ?? ""),
    token: u.searchParams.get("token") ?? "",
    url: raw,
  };
}

/**
 * Behave like a real runtime: GET the feed with the capability we were handed,
 * zip it with a manifest, POST it back. Returns the NDJSON it saw.
 */
async function actAsRuntime(cmd: ExportCommand): Promise<string> {
  const ev = parseCapabilityUrl(cmd.eventsUrl);
  const evRes = await EVENTS_GET(new Request(ev.url), {
    params: Promise.resolve({ exportId: ev.exportId }),
  });
  if (evRes.status !== 200) throw new Error(`events route said ${String(evRes.status)}`);
  const ndjson = await evRes.text();

  const zip = new JSZip();
  zip.file(
    "manifest.json",
    JSON.stringify({
      ...(JSON.parse(cmd.manifest) as object),
      files: ["transcript.jsonl"],
      warnings: [],
    }),
  );
  zip.file("events.jsonl", ndjson);
  zip.file("transcript.jsonl", '{"pretend":"adapter transcript"}\n');
  const bytes = await zip.generateAsync({ type: "nodebuffer" });

  const up = parseCapabilityUrl(cmd.uploadUrl);
  const upRes = await UPLOAD_POST(
    new Request(up.url, {
      method: "POST",
      body: new Uint8Array(bytes),
      headers: { "Content-Length": String(bytes.length) },
    }),
    { params: Promise.resolve({ exportId: up.exportId }) },
  );
  if (upRes.status !== 204) throw new Error(`upload route said ${String(upRes.status)}`);
  return ndjson;
}

function lastExportCommand(): ExportCommand {
  const call = sendMock.mock.calls.find((c) => c[1].type === "ExportAgentSession");
  expect(call).toBeDefined();
  return asExportCommand(call?.[1]);
}

async function exportBytes(id: string): Promise<Buffer> {
  const row = await getExport(db, id);
  if (!row?.blobId) throw new Error("Export has no blob");
  const blob = await exportBlob(db, row.blobId);
  if (!blob) throw new Error("Blob missing");
  const parts: Buffer[] = [];
  for await (const part of (await getFileStorage(blob.backend).read(
    blob.objectKey,
  )) as AsyncIterable<Buffer>)
    parts.push(part);
  return Buffer.concat(parts);
}
async function readZip(exportId: string): Promise<JSZip> {
  return JSZip.loadAsync(await exportBytes(exportId));
}

describe("task.exportAgentSession — runtime-fed happy path", () => {
  it("hands the runtime two working capability URLs and returns the delivered ZIP", async () => {
    const { caller, s } = await setup("exp");
    const ids = await seedEvents(s.taskId, s.coordinator.id, 4);
    await selectReplacementDefault(db, s);
    // A sibling agent's rows, to prove the capability is scoped to one agent.
    await seedEvents(s.taskId, s.worker?.id ?? 0, 3);

    sendMock.mockImplementation(async (_rt, cmd, _timeout, _authority, _id, _before, fence) => {
      assert(fence);
      const send = vi.fn();
      await fence(send);
      expect(send).toHaveBeenCalledOnce();
      await actAsRuntime(asExportCommand(cmd));
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "c",
        accepted: true,
      };
    });

    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });

    const cmd = lastExportCommand();
    expect(cmd.type).toBe("ExportAgentSession");
    expect(cmd.agentId).toBe(String(s.coordinator.id));
    expect(cmd.adapter).toBe("claude");
    expect(cmd).toMatchObject({
      repoUrl: pinnedRepoUrl,
      verifiedOwner,
      worktreePath: `/repos/worktrees/frozen-store/${String(s.coordinator.id)}`,
    });
    // The delivered ZIP keeps the command's exportId — no fresh id on success.
    expect(result.url).toBe(`/api/session-export/${cmd.exportId}/download`);
    expect(result.filename).toBe(`unc-session-${s.taskId}-${String(s.coordinator.id)}.zip`);

    const zip = await readZip(cmd.exportId);
    expect(Object.keys(zip.files).sort()).toEqual([
      "events.jsonl",
      "manifest.json",
      "transcript.jsonl",
    ]);
    const archived = (await zip.file("events.jsonl")?.async("string")) ?? "";
    expect(
      archived
        .trimEnd()
        .split("\n")
        .map((l) => (JSON.parse(l) as { id: string }).id),
    ).toEqual(ids);

    // The manifest the control plane authored survived the runtime's merge.
    const manifest = JSON.parse((await zip.file("manifest.json")?.async("string")) ?? "{}") as {
      exportId: string;
      agentName: string;
      adapter: string;
      warnings: string[];
    };
    expect(manifest.exportId).toBe(cmd.exportId);
    expect(manifest.agentName).toBe("coordinator");
    expect(manifest.warnings).toEqual([]);

    expect(await getExport(db, cmd.exportId)).toMatchObject({
      accountId: s.accountId,
      requestedBy: s.userId,
    });
  });

  it("requests the exact retained Git session after terminal worktree cleanup", async () => {
    const { caller, s, sessionId, runtimeId } = await terminallyCleanedGitSession("closed-export");
    await seedEvents(s.taskId, s.coordinator.id, 2);
    const physicalSend = vi.fn<(runtime: string, command: ExportCommand) => void>();
    sendMock.mockImplementationOnce(async (...args) => {
      const cmd = asExportCommand(args[1]);
      await runSendBoundary(args, () => {
        physicalSend(args[0], cmd);
      });
      await actAsRuntime(cmd);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "exported",
        accepted: true,
      };
    });

    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });

    expect(physicalSend).toHaveBeenCalledOnce();
    const [host, cmd] = physicalSend.mock.calls[0] ?? [];
    expect(host).toBe(runtimeId);
    expect(cmd).toMatchObject({
      agentId: String(s.coordinator.id),
      sessionId,
      repoUrl: pinnedRepoUrl,
      verifiedOwner,
    });
    assert(cmd);
    expect(cmd).not.toHaveProperty("worktreePath");
    expect(result.url).toBe(`/api/session-export/${cmd.exportId}/download`);
    const zip = await readZip(cmd.exportId);
    expect(await zip.file("transcript.jsonl")?.async("string")).toContain("adapter transcript");
  });

  it("exports a codex agent with no sessionId and a scratch (repo-less) execution target", async () => {
    // No adapter check, no sessionId requirement, no live-process gate — the
    // session most worth keeping usually belongs to an agent whose process is
    // long gone (`unknown` = the runtime no longer tracks it).
    const { caller, s } = await setup("codex");
    await db
      .update(agents)
      .set({
        agentConfig: { type: "codex", model: "gpt-5" },
        sessionId: null,
        state: "unknown",
        worktreePath: `/repos/agents/${String(s.coordinator.id)}/scratch`,
        executionRepo: { kind: "scratch", projectId: s.projectId, readOnly: false },
      })
      .where(eq(agents.id, s.coordinator.id));
    await seedEvents(s.taskId, s.coordinator.id, 2);

    sendMock.mockImplementation((async (_rt: string, cmd: RuntimeCommandBody) => {
      await actAsRuntime(asExportCommand(cmd));
      return { commandId: "c", accepted: true };
    }) as never);

    await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });

    const cmd = lastExportCommand();
    expect(cmd.adapter).toBe("codex");
    expect(cmd.sessionId).toBeNull();
    // `scratch` means repo-less, NOT "fall back to the project's repo" — the
    // runtime reads a null here as the scratch workspace layout.
    expect(cmd.repoUrl).toBeNull();
    expect(cmd.verifiedOwner).toBeUndefined();
    expect(cmd.worktreePath).toBe(`/repos/agents/${String(s.coordinator.id)}/scratch`);
  });
});

describe("task.exportAgentSession — degraded paths", () => {
  it.each([
    { scope: "checkout", error: null, connected: true, warning: null },
    {
      scope: "checkout",
      error: "filesystem refused removal",
      connected: true,
      warning: "filesystem refused removal",
    },
    { scope: "agent", error: null, connected: true, warning: "conversation is being removed" },
    { scope: "checkout", error: null, connected: false, warning: "runtime is not connected" },
  ] as const)(
    "handles an export with $scope removal (error=$error, connected=$connected)",
    async ({ scope, error, connected, warning }) => {
      const f = await setup("removing");
      connectedMock.mockReturnValue(connected);
      const row = await markRemoval(f, scope);
      if (error)
        await db
          .update(agentDataRemovals)
          .set({ lastError: error })
          .where(eq(agentDataRemovals.id, row.id));
      const input = { projectId: f.s.projectId, taskId: f.s.taskId, agentId: f.s.coordinator.id };
      if (warning) {
        const result = await f.caller.task.exportAgentSession(input);
        const zip = await readZip(result.url.split("/")[3] ?? "");
        expect(await zip.file("manifest.json")?.async("string")).toContain(warning);
        expect(zip.file("transcript.jsonl")).toBeNull();
      } else {
        await expect(f.caller.task.exportAgentSession(input)).rejects.toMatchObject({
          code: "PRECONDITION_FAILED",
          message:
            "Download the session again after this agent's files are removed. This usually takes a few seconds.",
        });
        expect(await db.select().from(sessionExports)).toEqual([]);
      }
      expect(sendMock).not.toHaveBeenCalled();
    },
  );

  it("discards a refused unsent export and retries without a path", async () => {
    const f = await setup("raced");
    const sessionId = crypto.randomUUID();
    await db.update(agents).set({ sessionId }).where(eq(agents.id, f.s.coordinator.id));
    const waiter = createSessionExportWaiter();
    setSessionExportWaiterForTests(waiter);
    const framed = vi.fn();
    sendMock.mockImplementationOnce(async (...args) => {
      await markRemoval(f);
      await runSendBoundary(args, framed);
      throw new Error("export should be refused at the final fence");
    });
    const input = { projectId: f.s.projectId, taskId: f.s.taskId, agentId: f.s.coordinator.id };
    await expect(f.caller.task.exportAgentSession(input)).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(framed).not.toHaveBeenCalled();
    expect(waiter.count()).toBe(0);
    expect(await db.select().from(sessionExports)).toEqual([]);
    assert(f.runtimeId);
    const removal = await removalPending(db, f.runtimeId, f.s.coordinator.id);
    assert(removal);
    await settleAgentDataRemoval(db, removal, { done: true });
    sendMock.mockImplementationOnce(async (...args) => {
      const command = asExportCommand(args[1]);
      await runSendBoundary(args, () => {
        expect(command.sessionId).toBe(sessionId);
        expect(command).not.toHaveProperty("worktreePath");
      });
      await actAsRuntime(command);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "exported",
        accepted: true,
      };
    });
    const result = await f.caller.task.exportAgentSession(input);
    expect(
      await (
        await readZip(result.url.split("/")[3] ?? "")
      )
        .file("transcript.jsonl")
        ?.async("string"),
    ).toContain("adapter transcript");
  });

  it("builds an events-only ZIP when the runtime is disconnected, and says so in the manifest", async () => {
    const { caller, s } = await setup("disc");
    connectedMock.mockReturnValue(false);
    const ids = await seedEvents(s.taskId, s.coordinator.id, 5);

    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });

    // No command was even attempted.
    expect(sendMock).not.toHaveBeenCalled();

    const exportId = result.url.split("/")[3] ?? "";
    expect((await getExport(db, exportId))?.requestedBy).toBe(s.userId);
    const zip = await readZip(exportId);
    // The control plane's own half of the launch snapshot rides along: with no
    // runtime to ask, what we SENT at spawn is the only answer available.
    // (Member names only — JSZip also lists a `spawn/` directory entry.)
    expect(
      Object.keys(zip.files)
        .filter((name) => !zip.files[name]?.dir)
        .sort(),
    ).toEqual(["events.jsonl", "manifest.json", "spawn/config.json"]);
    const manifest = JSON.parse((await zip.file("manifest.json")?.async("string")) ?? "{}") as {
      warnings: string[];
    };
    expect(manifest.warnings).toHaveLength(1);
    expect(manifest.warnings[0]).toMatch(/runtime is not connected/i);

    const archived = (await zip.file("events.jsonl")?.async("string")) ?? "";
    expect(
      archived
        .trimEnd()
        .split("\n")
        .map((l) => (JSON.parse(l) as { id: string }).id),
    ).toEqual(ids);
  });

  it("does not export a replacement session using the same checkout path", async () => {
    const { caller, s } = await setup("replaced");
    await db.update(agents).set({ sessionId: "session-S" }).where(eq(agents.id, s.coordinator.id));
    const physicalSend = vi.fn();
    sendMock.mockImplementationOnce(
      async (_rt, _body, _timeout, _authority, _id, _before, fence) => {
        assert(fence);
        await db
          .update(agents)
          .set({ sessionId: "session-T" })
          .where(eq(agents.id, s.coordinator.id));
        await fence(physicalSend);
        throw new Error("Export admitted a replacement session");
      },
    );
    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });
    const cmd = lastExportCommand();
    expect(cmd.sessionId).toBe("session-S");
    expect(physicalSend).not.toHaveBeenCalled();
    const zip = await readZip(result.url.split("/")[3] ?? "");
    expect(zip.file("transcript.jsonl")).toBeNull();
  });

  it.each(["session", "repository owner"] as const)(
    "refuses a cleaned Git export when the retained %s changes before the send",
    async (changed) => {
      const { caller, s, sessionId, executionRepo } =
        await terminallyCleanedGitSession("stale-export");
      await seedEvents(s.taskId, s.coordinator.id, 1);
      const physicalSend = vi.fn<() => void>();
      sendMock.mockImplementationOnce(async (...args) => {
        await db
          .update(agents)
          .set(
            changed === "session"
              ? { sessionId: crypto.randomUUID() }
              : {
                  executionRepo: {
                    ...executionRepo,
                    verifiedOwner: { ...verifiedOwner, repositoryId: "9" },
                  },
                },
          )
          .where(eq(agents.id, s.coordinator.id));
        await runSendBoundary(args, physicalSend);
        throw new Error("Export admitted stale retained execution evidence");
      });

      const result = await caller.task.exportAgentSession({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
      });

      const original = lastExportCommand();
      expect(original).toMatchObject({ sessionId, repoUrl: pinnedRepoUrl, verifiedOwner });
      expect(original).not.toHaveProperty("worktreePath");
      expect(physicalSend).not.toHaveBeenCalled();
      expect((await getExport(db, original.exportId))?.state).toBe("failed");
      expect(result.url).not.toBe(`/api/session-export/${original.exportId}/download`);
      const fallback = await readZip(result.url.split("/")[3] ?? "");
      expect(fallback.file("transcript.jsonl")).toBeNull();
      expect(fallback.file("events.jsonl")).not.toBeNull();
    },
  );

  it("uses events only when a Git checkout lacks verified ownership", async () => {
    const { caller, s } = await setup("unverified");
    await db.update(agents).set({ executionRepo: null }).where(eq(agents.id, s.coordinator.id));
    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });
    expect(sendMock).not.toHaveBeenCalled();
    const zip = await readZip(result.url.split("/")[3] ?? "");
    expect(zip.file("transcript.jsonl")).toBeNull();
  });

  it("returns a completed runtime export when command failure loses the pending CAS", async () => {
    const { caller, s } = await setup("cas-loser");
    sendMock.mockImplementationOnce(async (_runtime, body) => {
      await actAsRuntime(asExportCommand(body));
      throw new Error("ack lost after completion");
    });
    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });
    const cmd = lastExportCommand();
    expect(result.url).toBe(`/api/session-export/${cmd.exportId}/download`);
    expect(await db.select().from(sessionExports)).toHaveLength(1);
  });

  it("falls back under a FRESH exportId when the runtime rejects the command", async () => {
    const { caller, s } = await setup("reject");
    await seedEvents(s.taskId, s.coordinator.id, 2);
    sendMock.mockRejectedValue(new Error("runtime refused: unknown command"));

    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });

    const cmd = lastExportCommand();
    const fallbackId = result.url.split("/")[3] ?? "";
    expect(fallbackId).not.toBe(cmd.exportId);
    expect(fallbackId).not.toBe("");

    const zip = await readZip(fallbackId);
    const manifest = JSON.parse((await zip.file("manifest.json")?.async("string")) ?? "{}") as {
      exportId: string;
      warnings: string[];
    };
    // The manifest's own id is rewritten too — a manifest claiming an id whose
    // ZIP is a different file is how you get an unfalsifiable bug report.
    expect(manifest.exportId).toBe(fallbackId);
    expect(manifest.warnings[0]).toBe("Runtime transcript unavailable: Internal server error");

    // Only the fallback exists; the original id was never written.
    expect(
      (await db.select().from(sessionExports).where(eq(sessionExports.state, "completed"))).map(
        (row) => row.id,
      ),
    ).toEqual([fallbackId]);
    expect((await getExport(db, cmd.exportId))?.state).toBe("failed");
    expect(await getExport(db, fallbackId)).not.toBeNull();
  });

  it("a late runtime upload on the original id cannot clobber the fallback ZIP", async () => {
    // This is the entire reason the fallback mints a fresh id. A runtime that
    // merely overran the waiter still holds a valid capability for the ORIGINAL
    // exportId and will POST when it finishes. Reusing that id would land its
    // `rename` on the file the browser is about to download — under a manifest
    // that says the transcript is missing.
    const { caller, s } = await setup("late");
    await seedEvents(s.taskId, s.coordinator.id, 2);
    sendMock.mockRejectedValue(new Error("waiter expired"));

    const result = await caller.task.exportAgentSession({
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
    });
    const cmd = lastExportCommand();
    const fallbackId = result.url.split("/")[3] ?? "";
    const fallbackBytes = await exportBytes(fallbackId);

    // The tardy runtime, arriving with its still-valid capability.
    const up = parseCapabilityUrl(cmd.uploadUrl);
    const late = await UPLOAD_POST(
      new Request(up.url, { method: "POST", body: new Uint8Array(Buffer.from("late zip bytes")) }),
      { params: Promise.resolve({ exportId: up.exportId }) },
    );
    expect(late.status).toBe(204);

    // The served file is byte-identical, and the orphan lands under its own
    // name for the sweeper to reclaim.
    expect(await exportBytes(fallbackId)).toEqual(fallbackBytes);
    expect((await getExport(db, cmd.exportId))?.state).toBe("failed");
    expect(await getExport(db, fallbackId)).not.toBeNull();
  });
});

describe("task.exportAgentSession — tenancy and scoping", () => {
  it("rejects a provisional provider session", async () => {
    const { caller, s } = await setup("provisional");
    await db
      .update(agents)
      .set({ sessionId: "candidate-session", sessionProvisional: true })
      .where(eq(agents.id, s.coordinator.id));

    await expect(
      caller.task.exportAgentSession({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
      }),
    ).rejects.toThrow(/not resumable yet/);
    expect(sendMock).not.toHaveBeenCalled();
  }, 120_000);

  it("refuses a task that is not in the given project", async () => {
    const { caller, s, organizationId } = await setup("scope");
    const other = await scaffoldTask(db, {
      accountId: organizationId,
      userId: s.userId,
      taskNumber: 2,
      taskSlug: `scope-other-${ulid().slice(0, 8)}`,
    });

    await expect(
      caller.task.exportAgentSession({
        projectId: s.projectId,
        taskId: other.taskId,
        agentId: other.coordinator.id,
      }),
    ).rejects.toThrow(/Task not found/);
  });

  it("refuses an agent that is not on the given task", async () => {
    const { caller, s, organizationId } = await setup("agent");
    const other = await scaffoldTask(db, {
      accountId: organizationId,
      userId: s.userId,
      taskNumber: 3,
      taskSlug: `agent-other-${ulid().slice(0, 8)}`,
    });

    await expect(
      caller.task.exportAgentSession({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: other.coordinator.id,
      }),
    ).rejects.toThrow(/Agent not found on this task/);
  });

  it("refuses a project the caller is not a member of", async () => {
    const { s } = await setup("owner2");
    const unique = ulid().slice(0, 10).toLowerCase();
    const { headers: outsider } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `out-${unique}@example.com`,
      password: "password12345",
      handle: `out${unique}`,
      organizationHandle: `out-org-${unique}`,
    });
    const ctx = await createTRPCContext(outsider);
    ctx.db = db;

    await expect(
      appRouter.createCaller(ctx).task.exportAgentSession({
        projectId: s.projectId,
        taskId: s.taskId,
        agentId: s.coordinator.id,
      }),
    ).rejects.toThrow();
    // And nothing was written on their behalf.
    expect(await db.select().from(sessionExports)).toEqual([]);
  });

  it("rejects a non-positive agentId at the input schema", async () => {
    const { caller, s } = await setup("input");
    await expect(
      caller.task.exportAgentSession({ projectId: s.projectId, taskId: s.taskId, agentId: 0 }),
    ).rejects.toThrow();
    await expect(
      caller.task.exportAgentSession({ projectId: s.projectId, taskId: s.taskId, agentId: -1 }),
    ).rejects.toThrow();
  });
});

describe("task.exportAgentSession — relayed through a peer replica", () => {
  it.each(["Redis outage", "removal before the relayed frame"] as const)(
    "handles a peer's export fence: %s",
    async (mode) => {
      const fixture = await setup("relay", { relay: true });
      const { caller, s, runtimeId } = fixture;
      assert(runtimeId);
      await seedEvents(s.taskId, s.coordinator.id, 2);
      const presence = {
        runtimeId,
        connectionId: ulid(),
        activeConnectionSeq: 1,
        capabilities: [],
        ready: true,
      };
      // B holds the runtime socket and its fresh durable session throughout.
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: presence.connectionId,
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(),
        })
        .where(eq(runtimes.id, runtimeId));
      const network = replicaTestNetwork();
      const endpointA = network.endpoint(),
        endpointB = network.endpoint();
      let scans = 0;
      const keys = endpointA.io.keys.bind(endpointA.io);
      endpointA.io.keys = (prefix) => {
        scans++;
        return keys(prefix);
      };
      const a = new ReplicaTransport(endpointA.io),
        b = new ReplicaTransport(endpointB.io);
      const refuse = () => Promise.reject(new Error("the runtime relay is mocked here"));
      let renewal: Promise<void> = Promise.resolve();
      let validating: () => void = () => undefined;
      const callerRouter = new RuntimeReplicaRouter(db, a, {
        sessions: () => [],
        validate: () => Promise.resolve(false),
        send: refuse,
      });
      let command: ExportCommand | undefined;
      const owner = new RuntimeReplicaRouter(db, b, {
        sessions: () => [presence],
        validate: async () => {
          validating();
          await renewal;
          return true;
        },
        send: async (request) => {
          assert(request.dispatchFence);
          if (mode === "removal before the relayed frame") await markRemoval(fixture);
          await request.dispatchFence(() => {
            command = asExportCommand(request.message.command);
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: request.message.commandId,
            accepted: true,
          };
        },
      });
      let releaseRenewal: () => void = () => undefined;
      try {
        await a.start();
        await b.start();
        await owner.start();
        await callerRouter.start();
        installRuntimeReplicaPort(callerRouter);
        expect(callerRouter.remote(runtimeId)).toBeDefined();
        // Each call is one export poll that found the runtime missing from A's view.
        const firstPoll = Promise.withResolvers<null>();
        const presenceComplete = callerRouter.presenceComplete.bind(callerRouter);
        const polls = vi.spyOn(callerRouter, "presenceComplete").mockImplementation(() => {
          firstPoll.resolve(null);
          return presenceComplete();
        });
        sendMock.mockImplementation(async (rt, body, timeout, authority, _id, before, fence) => {
          assert(fence?.policy?.kind === "session-export");
          const ack = await sendCommandWithAck(
            rt,
            { v: RUNTIME_PROTOCOL_VERSION, kind: "command", commandId: ulid(), command: body },
            timeout ?? 30_000,
            undefined,
            authority,
            before,
            fence,
          );
          // The runtime ACKs; then the shared Redis restarts without its keys.
          await endpointA.disconnect();
          network.flush();
          return ack;
        });
        const exporting = caller.task.exportAgentSession({
          projectId: s.projectId,
          taskId: s.taskId,
          agentId: s.coordinator.id,
        });

        if (mode === "removal before the relayed frame") {
          await expect(exporting).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
          expect(command).toBeUndefined();
          expect(await db.select().from(sessionExports)).toEqual([]);
          return;
        }

        // 1. A pending poll while A's link is down.
        await Promise.race([
          firstPoll.promise,
          exporting.then(() => {
            throw new Error("Export settled before polling through the outage");
          }),
        ]);
        expect(a.isReady).toBe(false);

        // 2. B's re-advertisement is held; A reconnects and scans nothing.
        renewal = new Promise<void>((resolve) => (releaseRenewal = resolve));
        const entered = new Promise<void>((resolve) => (validating = resolve));
        owner.changed();
        await entered;
        const scansBefore = scans;
        endpointA.reconnect();
        await vi.waitFor(() => {
          expect(scans).toBeGreaterThan(scansBefore);
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(callerRouter.remoteIds()).toEqual([]);
        const pollsBefore = polls.mock.calls.length;
        await vi.waitFor(
          () => {
            expect(polls.mock.calls.length).toBeGreaterThan(pollsBefore);
          },
          { timeout: 5000 },
        );
        expect((await getExport(db, command?.exportId ?? ""))?.state).toBe("pending");

        // 3. Only now does the runtime's upload land; the original export wins.
        assert(command);
        await actAsRuntime(command);
        const result = await exporting;
        expect(result.url).toBe(`/api/session-export/${command.exportId}/download`);
        expect(Object.keys((await readZip(command.exportId)).files)).toContain("transcript.jsonl");
      } finally {
        releaseRenewal();
        installRuntimeReplicaPort(undefined);
        await callerRouter.close();
        await owner.close();
        await a.close();
        await b.close();
      }
    },
  );
});
