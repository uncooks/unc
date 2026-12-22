import * as connection from "@/server/runtime/connection";
import { checkedSpyOn, acceptCommandWithAck } from "../helpers/runtime-command-mocks";
import { slackCoordinatesSchema } from "@/server/integrations/slack/routing-types";
import { createSlackCanvasImportSource, SLACK_CORE } from "../helpers/slack-core";
import {
  runCanvasBindingWorkLane,
  runCanvasSyncDrainLane,
  runCanvasImportLane,
  runCanvasPullLane,
} from "../helpers/canvas-due-work";
/**
 * Canvas import races on real PostgreSQL. Each race parks one side on a test-only
 * trigger that waits for an advisory lock a control session holds, or on the
 * fake Slack client's `files.info` gate, then proves the other side really
 * blocks or really runs before releasing it.
 */
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import { resetServerEnvCache } from "@/env/server";
import {
  canvasImportRequests,
  integrationInbox,
  integrationInboxDeliveries,
  taskAttachments,
  taskStates,
  workflows,
} from "@/server/db/schema";
import { mcpCreateDocument } from "@/server/engine/documents";
import { drainDueJob, drainRetentionJobs } from "../helpers/drain-due-job";
import { ownedBindingId } from "@/server/integrations/provider-sync-storage";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import {
  claimCanvasImportRequests,
  runClaimedCanvasImport,
  armCanvasImportsInTransaction,
} from "@/server/integrations/slack/canvas-import";
import { requestCanvasPulls } from "@/server/integrations/slack/canvas-pull-demand";

import { readSlackCanvasWithClient } from "@/server/integrations/slack/canvas-provider-adapter";

import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { buildMcpSession, scaffoldTaskView, updateTaskPolicy } from "../helpers/fixtures";
import {
  createFakeSlackClient,
  fakeCanvasFileInfo,
  fakeCanvasPermalink,
  type FakeSlackCanvasFileInfo,
  type FakeSlackClient,
} from "../helpers/fake-slack";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedProviderDocumentBinding } from "../helpers/provider";

vi.mock("@/server/runtime/connection", { spy: true });

/** The bot's `files.info` relation on a human-made Canvas shared can-edit (live sample). */
const HUMAN_CANVAS_BOT_WRITE_ACCESS = "write";

const TEAM = SLACK_CORE.workspaceId;
const BOT = SLACK_CORE.botUserId;
const HUMAN = SLACK_CORE.humanUserId;
const CANVAS_OWNER = "U08OWNPG01";
const CANVAS_A = "F0PGCANVA1";
const CANVAS_B = "F0PGCANVB1";

function expectNoDeadlock(result: { status: "fulfilled" } | PromiseRejectedResult): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
  throw error;
}

function canvasHtml(title: string, paragraphs: readonly string[]): string {
  return `<html><body><h1 id="S_TITLE">${title}</h1>${paragraphs
    .map((text, index) => `<p id="S_P${String(index + 1)}">${text}</p>`)
    .join("")}</body></html>`;
}

beforeEach(() => {
  const timeoutExport: { readonly DEFAULT_COMMAND_TIMEOUT_MS: number } = connection;
  vi.spyOn(timeoutExport, "DEFAULT_COMMAND_TIMEOUT_MS", "get").mockReturnValue(5000);
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(false);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  checkedSpyOn(connection, "sendCommandWithAck").mockImplementation(acceptCommandWithAck);
});

describePostgres("Canvas import races", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let taskNumber = 12_000;
  const cleanups: (() => Promise<void>)[] = [];

  beforeEach(async () => {
    process.env.VITEST = "true";
    process.env.UNC_PUBLIC_URL = "https://unc.test";
    resetServerEnvCache();
    clearSlackSelfIdentityCache();
    env = await createPostgresTestEnv({ label: "canvas_import", schema: { kind: "app" } });
    seeder = await env.session("import seeder");
    first = await env.session("import first");
    second = await env.session("import second");
    setTestDb(seeder.db);
  }, 180_000);

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    setTestDb(null);
    await env.destroy();
  });

  /**
   * Wait until `promise` settles or `session` is blocked on a lock, whichever
   * comes first. Returns the blocking pids, or "settled".
   */
  async function settledOrBlocked<T>(
    session: PostgresSession,
    promise: Promise<T>,
  ): Promise<number[] | "settled"> {
    const settled = promise.then(
      () => "settled" as const,
      () => "settled" as const,
    );
    const blocked = env.waitUntilBlocked(session, { timeoutMs: 15_000 }).then(
      (pids) => pids,
      () => settled,
    );
    return Promise.race([settled, blocked]);
  }

  /**
   * Wait until the import running on `session` blocks on a lock. An import
   * that settles first, or never blocks, fails with every request row, so the
   * branch it took (claim miss, retry, failure code) is in the failure itself.
   */
  async function importBlocked(
    session: PostgresSession,
    importing: Promise<object>,
  ): Promise<number[]> {
    type Outcome =
      | { kind: "blocked"; pids: number[] }
      | { kind: "settled" }
      | { kind: "threw"; error: Error }
      | { kind: "never_blocked"; error: Error };
    const outcome = await Promise.race<Outcome>([
      importing.then(
        () => ({ kind: "settled" }),
        (error: Error) => ({ kind: "threw", error }),
      ),
      env.waitUntilBlocked(session).then(
        (pids) => ({ kind: "blocked", pids }),
        (error: Error) => ({ kind: "never_blocked", error }),
      ),
    ]);
    if (outcome.kind === "blocked") return outcome.pids;
    const reason =
      outcome.kind === "settled"
        ? "the import settled before it reached the gate"
        : outcome.kind === "threw"
          ? `the import threw before it reached the gate: ${outcome.error.message}`
          : `the import never blocked: ${outcome.error.message}`;
    throw new Error(`${reason}; requests: ${JSON.stringify(await committedRequests())}`);
  }

  /** A test-only trigger that parks matching rows on an advisory lock `control` holds. */
  async function gate(input: {
    table: string;
    timing: "BEFORE INSERT" | "BEFORE UPDATE" | "BEFORE DELETE";
    condition: string;
  }) {
    const suffix = ulid().toLowerCase();
    const fn = `canvas_import_gate_fn_${suffix}`;
    const trigger = `canvas_import_gate_${suffix}`;
    const key = `canvas-import-gate-${suffix}`;
    const row = input.timing === "BEFORE DELETE" ? "OLD" : "NEW";
    await seeder.query(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF ${input.condition} THEN
          PERFORM pg_advisory_xact_lock(hashtext('${key}'));
        END IF;
        RETURN ${row};
      END $$;
      CREATE TRIGGER ${trigger} ${input.timing} ON ${input.table}
        FOR EACH ROW EXECUTE FUNCTION ${fn}();
    `);
    const control = await env.session(`gate control ${suffix}`);
    await control.query("BEGIN");
    await control.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
    let open = true;
    const release = async () => {
      if (!open) return;
      open = false;
      await control.query("COMMIT");
    };
    cleanups.push(async () => {
      if (open) {
        open = false;
        await control.query("ROLLBACK");
      }
      await seeder.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${input.table}`);
      await seeder.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    });
    return { control, release };
  }

  async function seedHost(options: { collab?: boolean } = {}) {
    taskNumber += 1;
    const channel = `CIMP${String(taskNumber)}`;
    const core = await createSlackCanvasImportSource(seeder.db, {
      event: { channel, ts: "1700000000.000001" },
      fake: { members: { [channel]: [BOT, HUMAN] } },
    });
    cleanups.push(() => {
      core.dispose();
      return Promise.resolve();
    });
    await core.startTask(core.task.id);
    const host = await scaffoldTaskView(seeder.db, core.scaffold, core.task.id);
    if (options.collab) {
      await seeder.db
        .update(workflows)
        .set({ isCollabWorkflow: true })
        .where(eq(workflows.id, host.workflowId));
    }
    const context = await loadSlackBindingContext(seeder.db, {
      bindingId: core.sourceAuthority.installation.projectIntegrationId,
      projectId: host.projectId,
    });
    if (!context) throw new Error("canonical Canvas source binding missing");
    const slack = { integration: context.integration, binding: context.binding };
    await updateTaskPolicy(seeder.db, host.taskId, { kind: options.collab ? "collab" : "regular" });
    const ref = core.channel;
    return { host, slack, ref, channel, context, core };
  }

  type Host = Awaited<ReturnType<typeof seedHost>>;

  async function createPeerTask(fixture: Host, label: string): Promise<string> {
    return (await fixture.core.createPeer(label)).id;
  }

  async function arm(fixture: Host, hostTaskId: string, canvasId: string, messageTs: string) {
    const sourceAuthority = await fixture.core.messageSource(
      hostTaskId,
      messageTs,
      `import <${fakeCanvasPermalink(canvasId, TEAM)}|the canvas>`,
    );
    const coordinates = slackCoordinatesSchema.parse(sourceAuthority.channel.coordinates);
    await seeder.db.transaction((tx) =>
      armCanvasImportsInTransaction(tx, {
        context: fixture.context,
        sourceAuthority,
        hostTaskId,
        requestedByUserId: fixture.host.userId,
        requesterExternalUserId: HUMAN,
        sourceRefId: null,
        channelId: coordinates.channel,
        messageTs,
        threadTs: coordinates.thread_ts ?? messageTs,
        refs: [{ canvasId, teamProven: true }],
      }),
    );
  }

  function humanCanvas(fixture: Host, canvasId: string): FakeSlackCanvasFileInfo {
    return fakeCanvasFileInfo(canvasId, {
      ownerUserId: CANVAS_OWNER,
      teamId: TEAM,
      botAccess: HUMAN_CANVAS_BOT_WRITE_ACCESS,
      channels: [fixture.channel],
      shareConversationIds: [fixture.channel],
    });
  }

  function botCanvas(fixture: Host, canvasId: string): FakeSlackCanvasFileInfo {
    return fakeCanvasFileInfo(canvasId, {
      ownerUserId: BOT,
      teamId: TEAM,
      botAccess: "owner",
      channels: [fixture.channel],
      shareConversationIds: [fixture.channel],
    });
  }

  function importClient(
    files: Record<string, FakeSlackCanvasFileInfo | string>,
    onCanvasFilesInfo?: (file: string) => Promise<void>,
  ): FakeSlackClient {
    const client = createFakeSlackClient({
      authTest: { user_id: BOT, bot_id: "B_BOT", team_id: TEAM },
      users: { [HUMAN]: { id: HUMAN, team_id: TEAM } },
      canvasFiles: files,
      ...(onCanvasFilesInfo ? { onCanvasFilesInfo } : {}),
    });
    for (const canvasId of Object.keys(files)) {
      client.setCanvasContent(canvasId, {
        title: `Canvas ${canvasId}`,
        html: canvasHtml(`Canvas ${canvasId}`, [`Body of ${canvasId}.`]),
      });
    }
    return client;
  }

  function runImports(db: AppDb, client: FakeSlackClient, limit?: number) {
    return runCanvasImportLane(db, { clientFactory: () => client }, limit);
  }

  async function committedRequests() {
    return env.readCommitted<{
      id: string;
      host_task_id: string;
      state: string;
      outcome: string | null;
      failure_code: string | null;
      attempts: number;
      document_id: string | null;
      binding_id: string | null;
      lease_token: string | null;
    }>(
      `SELECT id, host_task_id, state, outcome, failure_code, attempts, document_id, binding_id, lease_token
         FROM canvas_import_requests ORDER BY created_at, id`,
    );
  }

  async function committedBindings() {
    return env.readCommitted<{
      id: string;
      document_id: string | null;
      origin: string;
      state: string;
    }>("SELECT id, document_id, origin, state FROM document_bindings ORDER BY created_at, id");
  }

  async function committedCanvasDocuments(projectId: string) {
    return env.readCommitted<{ id: string; task_id: string | null; state: string }>(
      "SELECT id, task_id, state FROM documents WHERE project_id = $1 AND kind = 'canvas' ORDER BY created_at",
      [projectId],
    );
  }

  async function committedImportNotices() {
    return env.readCommitted<{ purpose: string; message_ts: string }>(
      `SELECT o.payload->'notice'->'data'->>'reason' AS purpose,
              i.envelope->'subject'->>'ts' AS message_ts
       FROM integration_outbox o
       JOIN integration_inbox i ON i.id::text=o.payload->'notice'->'data'->>'inboxId'
       WHERE o.payload->'notice'->>'kind'='slack.canvas_import'`,
    );
  }

  async function makeDue(): Promise<void> {
    await seeder.db
      .update(canvasImportRequests)
      .set({ nextAttemptAt: sql`date_trunc('milliseconds', now()) - interval '1 second'` })
      .where(eq(canvasImportRequests.state, "pending"));
  }

  function linkEvent(fixture: Host, ts: string, canvasId: string): JsonObject {
    const url = fakeCanvasPermalink(canvasId, TEAM);
    const blocks: JsonValue[] = [
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: "import " },
              { type: "link", url, text: "the canvas" },
            ],
          },
        ],
      },
    ];
    return {
      type: "message",
      channel_type: "channel",
      channel: fixture.channel,
      user: HUMAN,
      ts,
      thread_ts: "1700000000.000001",
      text: `import <${url}|the canvas>`,
      blocks,
    };
  }

  it("two ingress deliveries of one link race to one request, one document and one binding", async () => {
    const fixture = await seedHost({ collab: true });

    const client = importClient({ [CANVAS_A]: humanCanvas(fixture, CANVAS_A) });
    const deliveries = new Map<string, string>();
    for (const ts of ["1700000100.000001", "1700000100.000002"]) {
      const occurrenceId = `Ev-${ts}`;
      expect(
        (await fixture.core.receive(linkEvent(fixture, ts, CANVAS_A), occurrenceId)).status,
      ).toBe(200);
      const [delivery] = await seeder.db
        .select({ id: integrationInboxDeliveries.id })
        .from(integrationInboxDeliveries)
        .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
        .where(eq(integrationInbox.occurrenceId, occurrenceId));
      if (!delivery) throw new Error("signed import delivery missing");
      deliveries.set(ts, delivery.id);
    }
    const deliver = (db: AppDb, ts: string) => {
      const id = deliveries.get(ts);
      if (!id) throw new Error("import delivery missing");
      return processIntegrationDelivery(db, id);
    };
    const insertGate = await gate({
      table: "canvas_import_requests",
      timing: "BEFORE INSERT",
      condition: "NEW.message_ts = '1700000100.000001'",
    });
    const firstDelivery = deliver(first.db, "1700000100.000001");
    expect(await env.waitUntilBlocked(first)).toEqual([insertGate.control.pid]);
    const secondDelivery = deliver(second.db, "1700000100.000002");
    // The second delivery either blocks behind the parked first one, or
    // commits its own insert; never both requests.
    const secondWait = await settledOrBlocked(second, secondDelivery);
    if (secondWait !== "settled") expect(secondWait).toContain(first.pid);
    await insertGate.release();
    const results = await Promise.allSettled([firstDelivery, secondDelivery]);
    results.forEach(expectNoDeadlock);
    expect(await committedRequests()).toHaveLength(1);

    const workers = await Promise.allSettled([
      runImports(first.db, client),
      runImports(second.db, client),
    ]);
    workers.forEach(expectNoDeadlock);
    expect(await committedRequests()).toEqual([
      expect.objectContaining({ state: "done", outcome: "imported" }),
    ]);
    expect(await committedCanvasDocuments(fixture.host.projectId)).toHaveLength(1);
    expect(await committedBindings()).toEqual([
      expect.objectContaining({ origin: "imported", state: "live" }),
    ]);
    expect(client.callsTo("files.info")).toHaveLength(1);
  });

  it("two tasks importing one Canvas concurrently end with one binding plus one attachment", async () => {
    const fixture = await seedHost();
    const peer = await createPeerTask(fixture, "peer");
    await arm(fixture, fixture.host.taskId, CANVAS_A, "1700000200.000001");
    await arm(fixture, peer, CANVAS_A, "1700000200.000002");
    const client = importClient({ [CANVAS_A]: humanCanvas(fixture, CANVAS_A) });
    const bindingGate = await gate({
      table: "document_bindings",
      timing: "BEFORE INSERT",
      condition: "NEW.origin = 'imported'",
    });
    // Worker A claims the host's (older) request and parks inside its import tx.
    const workerA = runImports(first.db, client, 1);
    expect(await importBlocked(first, workerA)).toEqual([bindingGate.control.pid]);
    const workerB = runImports(second.db, client, 1);
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    await bindingGate.release();
    const results = await Promise.allSettled([workerA, workerB]);
    results.forEach(expectNoDeadlock);

    const bindings = await committedBindings();
    expect(bindings).toEqual([expect.objectContaining({ origin: "imported", state: "live" })]);
    const docs = await committedCanvasDocuments(fixture.host.projectId);
    expect(docs).toHaveLength(1);
    const requests = await committedRequests();
    expect(requests.map((row) => [row.host_task_id, row.state, row.outcome]).sort()).toEqual(
      [
        [fixture.host.taskId, "done", "imported"],
        [peer, "done", "attached"],
      ].sort(),
    );
    expect(new Set(requests.map((row) => row.document_id))).toEqual(new Set([docs[0]?.id]));
    expect(
      await seeder.db.select().from(taskAttachments).where(eq(taskAttachments.taskId, peer)),
    ).toEqual([expect.objectContaining({ documentId: docs[0]?.id })]);
  });

  async function archiveForRetention(taskId: string): Promise<void> {
    await seeder.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "success",
        closureCause: "user",
        planGate: "none",
        assessMode: "none",
        finishedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1_000),
      })
      .where(eq(taskStates.taskId, taskId));
  }

  it("retention skips an importing host and detaches its committed document on the next claim", async () => {
    const fixture = await seedHost();
    await arm(fixture, fixture.host.taskId, CANVAS_A, "1700000300.000001");
    vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
    await archiveForRetention(fixture.host.taskId);
    const client = importClient({ [CANVAS_A]: humanCanvas(fixture, CANVAS_A) });
    const bindingGate = await gate({
      table: "document_bindings",
      timing: "BEFORE INSERT",
      condition: "NEW.origin = 'imported'",
    });
    const importing = runImports(first.db, client);
    expect(await importBlocked(first, importing)).toEqual([bindingGate.control.pid]);
    // The import's provider/owner prefix keeps the mature retention demand retryable.
    const blockedRetention = await drainDueJob(second.db, "task-data-retention");
    expect(blockedRetention).toMatchObject({ failed: 0, errors: [] });
    expect(
      await env.readCommitted(
        "SELECT task_data_retention_due_at IS NOT NULL AS pending FROM tasks WHERE id = $1",
        [fixture.host.taskId],
      ),
    ).toEqual([{ pending: true }]);
    await bindingGate.release();
    await importing;
    // Only completed physical calls have elapsed; no in-flight send is shortened.
    await seeder.query(
      "UPDATE canvas_import_requests SET provider_dispatch_lease_until = clock_timestamp() - interval '1 second' WHERE state = 'done'",
    );
    expect((await drainRetentionJobs(second.db, new Date(Date.now() + 60_000))).tasksDeleted).toBe(
      1,
    );

    expect(
      await env.readCommitted("SELECT id FROM tasks WHERE id = $1", [fixture.host.taskId]),
    ).toEqual([]);
    const docs = await committedCanvasDocuments(fixture.host.projectId);
    expect(docs).toEqual([expect.objectContaining({ task_id: null, state: "live" })]);
    expect(await committedBindings()).toEqual([
      expect.objectContaining({ document_id: docs[0]?.id, origin: "imported", state: "live" }),
    ]);
    expect(await committedRequests()).toEqual([]);
    expect(await committedImportNotices()).toEqual([]);
  });

  it("retention that wins against a claimed import leaves no request, document, binding or notice", async () => {
    const fixture = await seedHost();
    await arm(fixture, fixture.host.taskId, CANVAS_A, "1700000310.000001");
    vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
    await archiveForRetention(fixture.host.taskId);
    const client = importClient({ [CANVAS_A]: humanCanvas(fixture, CANVAS_A) });
    const [claim] = await claimCanvasImportRequests(first.db, { limit: 1 });
    if (!claim?.leaseToken) throw new Error("import work lease missing");
    const taskDeleteGate = await gate({
      table: "tasks",
      timing: "BEFORE DELETE",
      condition: `OLD.id = '${fixture.host.taskId}'`,
    });
    const retention = drainRetentionJobs(second.db);
    const observedRetention = Promise.allSettled([retention]);
    let importing: Promise<void> | undefined;
    try {
      expect(await env.waitUntilBlocked(second, { operation: retention })).toEqual([
        taskDeleteGate.control.pid,
      ]);
      importing = runClaimedCanvasImport(first.db, claim, { clientFactory: () => client });
      const observedImport = Promise.allSettled([importing]);
      expect(await env.waitUntilBlocked(first, { operation: importing })).toContain(second.pid);
      await taskDeleteGate.release();
      const results = await Promise.allSettled([importing, retention]);
      results.forEach(expectNoDeadlock);
      await observedImport;
    } finally {
      await taskDeleteGate.release();
      await Promise.allSettled([importing]);
      await observedRetention;
    }
    expect(client.callsTo("files.info")).toEqual([]);
    expect(await committedRequests()).toEqual([]);
    expect(await committedCanvasDocuments(fixture.host.projectId)).toEqual([]);
    expect(await committedBindings()).toEqual([]);
    expect(await committedImportNotices()).toEqual([]);
  });

  it("an import racing an editable pull on another bound doc of the host finishes both", async () => {
    const fixture = await seedHost();
    const client = importClient({
      [CANVAS_A]: humanCanvas(fixture, CANVAS_A),
      [CANVAS_B]: humanCanvas(fixture, CANVAS_B),
    });
    await arm(fixture, fixture.host.taskId, CANVAS_B, "1700000400.000001");
    await runImports(seeder.db, client);
    const [existing] = await committedRequests();
    if (existing?.outcome !== "imported" || !existing.document_id) {
      throw new Error("the pre-existing import did not complete");
    }
    client.setCanvasContent(CANVAS_B, {
      title: `Canvas ${CANVAS_B}`,
      html: canvasHtml(`Canvas ${CANVAS_B}`, ["Changed in Slack."]),
    });
    // Pulls run on demand only: a mention of the imported document makes it due.
    await requestCanvasPulls(seeder.db, { documentIds: [existing.document_id] });
    await arm(fixture, fixture.host.taskId, CANVAS_A, "1700000400.000002");

    const bindingGate = await gate({
      table: "document_bindings",
      timing: "BEFORE INSERT",
      condition: "NEW.origin = 'imported'",
    });
    const importing = runImports(first.db, client);
    expect(await importBlocked(first, importing)).toEqual([bindingGate.control.pid]);
    const pull = (db: AppDb) =>
      runCanvasPullLane(db, new Date(Date.now() + 60_000), {
        readDocument: (input) => readSlackCanvasWithClient(client, BOT, input.scope, input.entity),
      });
    const pulling = pull(second.db);
    // The pull either waits on the parked import or skips the installation
    // row the import holds; it never deadlocks and never waits forever.
    const pullWait = await settledOrBlocked(second, pulling);
    if (pullWait !== "settled") expect(pullWait).toContain(first.pid);
    await bindingGate.release();
    const results = await Promise.allSettled([importing, pulling]);
    results.forEach(expectNoDeadlock);

    expect(await committedBindings()).toHaveLength(2);
    const readBody = async () =>
      (
        await env.readCommitted<{ body: string }>("SELECT body FROM documents WHERE id = $1", [
          existing.document_id,
        ])
      )[0]?.body ?? "";
    if (!(await readBody()).includes("Changed in Slack.")) {
      // Skipped while the import held the installation row: the next sweep pulls it.
      await pull(second.db);
    }
    expect(await readBody()).toContain("Changed in Slack.");
    expect((await committedRequests()).map((row) => [row.state, row.outcome])).toEqual([
      ["done", "imported"],
      ["done", "imported"],
    ]);
  });

  it("an owned mirror mid-attach and an import of its bot-created Canvas end with one owned binding and an attach", async () => {
    const fixture = await seedHost();
    const session = buildMcpSession(fixture.host, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const document = await mcpCreateDocument(seeder.db, session, {
      title: "Owned mirror",
      kind: "canvas",
      body: "Mirrored body.",
      rationale: "Seed an owned Canvas mirror.",
    });
    await runCanvasSyncDrainLane(seeder.db);
    const mirrorBindingId = ownedBindingId(document.id, 1);
    const peer = await createPeerTask(fixture, "mirror-peer");

    await arm(fixture, peer, CANVAS_A, "1700000500.000001");
    const mirrorClient = createFakeSlackClient({
      authTest: { user_id: BOT, bot_id: "B_BOT", team_id: TEAM },
      canvasId: CANVAS_A,
    });
    const attachGate = await gate({
      table: "document_bindings",
      timing: "BEFORE UPDATE",
      condition: `OLD.id = '${mirrorBindingId}' AND OLD.integration_entity_id IS NULL AND NEW.integration_entity_id IS NOT NULL`,
    });
    const mirroring = runCanvasBindingWorkLane(first.db, {
      now: () => new Date(Date.now() + 120_000),
      clientFactory: () => mirrorClient,
    });
    expect(await env.waitUntilBlocked(first)).toEqual([attachGate.control.pid]);
    expect(mirrorClient.callsTo("canvases.create")).toHaveLength(1);

    // Import joins the provider prefix while the committed create is attaching its identity.
    const importClientA = importClient({ [CANVAS_A]: botCanvas(fixture, CANVAS_A) });
    const importing = runImports(second.db, importClientA);
    const observed = Promise.allSettled([mirroring, importing]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: importing })).toContain(first.pid);
      expect(await committedRequests()).toEqual([expect.objectContaining({ state: "pending" })]);
      expect(importClientA.callsTo("canvases.download")).toEqual([]);
    } finally {
      await attachGate.release();
    }
    const results = await observed;
    results.forEach(expectNoDeadlock);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    await makeDue();
    await runImports(second.db, importClientA);

    expect(await committedBindings()).toEqual([
      expect.objectContaining({ id: mirrorBindingId, origin: "owned", document_id: document.id }),
    ]);
    expect(await committedRequests()).toEqual([
      expect.objectContaining({
        state: "done",
        outcome: "attached",
        document_id: document.id,
        binding_id: mirrorBindingId,
      }),
    ]);
    expect(await committedImportNotices()).toEqual([]);
  });

  it("an expired lease re-claimed by worker B makes worker A's settle a no-op with no notice", async () => {
    const fixture = await seedHost();
    const peer = await createPeerTask(fixture, "lease-peer");
    const mirror = await mcpCreateDocument(
      seeder.db,
      buildMcpSession(fixture.host, "coordinator", { taskDeliveryCode: "not_required" }),
      {
        title: "Lease mirror",
        kind: "canvas",
        body: "Mirrored.",
        rationale: "Seed a live owned binding for the lease race.",
      },
    );
    const owned = await seedProviderDocumentBinding(seeder.db, {
      integration: {
        id: fixture.slack.integration.id,
        accountId: fixture.slack.integration.accountId,
        provider: "slack",
        externalWorkspaceId: TEAM,
        externalWorkspaceName: fixture.slack.integration.externalWorkspaceName,
      },
      projectId: fixture.host.projectId,
      projectIntegrationId: fixture.slack.binding.id,
      documentId: mirror.id,
      externalId: CANVAS_A,
      binding: { state: "live", origin: "owned" },
    });
    await arm(fixture, peer, CANVAS_A, "1700000600.000001");

    const inSlack = barrier();
    const leaveSlack = barrier();
    // Worker A would fail the row with a notice if its settle were not fenced.
    const clientA = importClient({ [CANVAS_A]: "file_deleted" }, async () => {
      inSlack.release();
      await leaveSlack.wait;
    });
    const clientB = importClient({ [CANVAS_A]: botCanvas(fixture, CANVAS_A) });
    const workerA = runImports(first.db, clientA);
    await inSlack.wait;
    const [claimedByA] = await committedRequests();
    expect(claimedByA?.lease_token).not.toBeNull();

    await seeder.db
      .update(canvasImportRequests)
      .set({ leaseExpiresAt: sql`date_trunc('milliseconds', now()) - interval '1 second'` })
      .where(eq(canvasImportRequests.id, claimedByA?.id ?? ""));
    await runImports(second.db, clientB);
    expect(await committedRequests()).toEqual([
      expect.objectContaining({ state: "done", outcome: "attached", binding_id: owned.binding.id }),
    ]);

    leaveSlack.release();
    (await Promise.allSettled([workerA])).forEach(expectNoDeadlock);
    expect(await committedRequests()).toEqual([
      expect.objectContaining({
        state: "done",
        outcome: "attached",
        failure_code: null,
        lease_token: null,
      }),
    ]);
    expect(await committedImportNotices()).toEqual([]);
    expect(
      await seeder.db
        .select()
        .from(taskAttachments)
        .where(and(eq(taskAttachments.taskId, peer), eq(taskAttachments.documentId, mirror.id))),
    ).toHaveLength(1);
  });
});
