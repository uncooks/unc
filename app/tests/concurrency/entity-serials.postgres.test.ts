import { afterAll, beforeAll, expect, it } from "vitest";

import { projectSerials } from "@/server/db/schema";
import { createDocumentAsHuman, mcpCreateDocument } from "@/server/engine/documents";
import {
  allocateProjectOwnedSerial,
  allocateTaskOwnedProjectSerial,
  lockProjectInsertFence,
} from "@/server/engine/serials";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("canonical entity serials under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let fixture: ScaffoldResult;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "entity_serials", schema: { kind: "app" } });
    seeder = await env.session("serial-seeder");
    fixture = await scaffoldTask(seeder.db, { withWorker: false, requirePlanApproval: false });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it.each([
    ["task", "project"],
    ["document", "project"],
    ["observation", "project"],
    ["plan", "task"],
    ["result", "task"],
    ["validation", "task"],
  ] as const)("allocates unique %s numbers while the counter is contended", async (kind, owner) => {
    const first = await env.session(`${kind}-serial-first`);
    const second = await env.session(`${kind}-serial-second`);
    const allocated = barrier();
    const release = barrier();

    const allocate = (session: PostgresSession): Promise<number> =>
      session.db.transaction(async (tx) => {
        const number =
          owner === "project"
            ? await (async () => {
                await lockProjectInsertFence(tx, fixture.projectId);
                return allocateProjectOwnedSerial(tx, fixture.projectId, kind);
              })()
            : (await allocateTaskOwnedProjectSerial(tx, fixture.taskId, kind)).number;
        if (session === first) {
          allocated.release();
          await release.wait;
        }
        return number;
      });

    const firstRun = allocate(first);
    await allocated.wait;
    const secondRun = allocate(second);
    expect(await settleState(secondRun)).toBe("pending");
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    release.release();

    const numbers = await Promise.all([firstRun, secondRun]);
    expect(new Set(numbers).size).toBe(2);
    expect(numbers[1]).toBe(numbers[0] + 1);
  });

  it("waits at the project fence before touching the task counter", async () => {
    const holder = await env.session("task-project-holder");
    const writer = await env.session("task-project-writer");
    const probe = await env.session("task-counter-probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [fixture.projectId]);

    const writeRun = writer.db.transaction(async (tx) => {
      await lockProjectInsertFence(tx, fixture.projectId);
      return allocateProjectOwnedSerial(tx, fixture.projectId, "task");
    });
    expect(await settleState(writeRun)).toBe("pending");
    expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);

    await probe.query("BEGIN");
    await expect(
      probe.query(
        `SELECT value FROM project_serials
         WHERE project_id = $1 AND kind = 'task'
         FOR UPDATE NOWAIT`,
        [fixture.projectId],
      ),
    ).resolves.toHaveLength(1);
    await probe.query("ROLLBACK");
    await holder.query("COMMIT");
    await expect(writeRun).resolves.toBeGreaterThan(fixture.taskNumber);
  });

  it("takes a task document's owner row before its document counter", async () => {
    const holder = await env.session("task-document-holder");
    const writer = await env.session("task-document-writer");
    const probe = await env.session("task-document-counter-probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.taskId]);

    const writeRun = mcpCreateDocument(writer.db, buildMcpSession(fixture, "coordinator"), {
      title: "Task document",
      body: "body",
      rationale: "Lock-order coverage",
    });
    expect(await settleState(writeRun)).toBe("pending");
    expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);

    await probe.query("BEGIN");
    await expect(
      probe.query(
        `SELECT value FROM project_serials
         WHERE project_id = $1 AND kind = 'document'
         FOR UPDATE NOWAIT`,
        [fixture.projectId],
      ),
    ).resolves.toHaveLength(1);
    await probe.query("ROLLBACK");
    await holder.query("COMMIT");
    await expect(writeRun).resolves.toMatchObject({ placement: "task" });
  });

  it("takes a library document's project fence before its document counter", async () => {
    const holder = await env.session("library-document-holder");
    const writer = await env.session("library-document-writer");
    const probe = await env.session("library-document-counter-probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM projects WHERE id = $1 FOR UPDATE", [fixture.projectId]);

    const writeRun = createDocumentAsHuman(
      writer.db,
      { projectId: fixture.projectId, userId: fixture.userId },
      {
        placement: "library",
        title: "Library document",
        kind: "general",
        body: "body",
        rationale: "Lock-order coverage",
      },
    );
    expect(await settleState(writeRun)).toBe("pending");
    expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);

    await probe.query("BEGIN");
    await expect(
      probe.query(
        `SELECT value FROM project_serials
         WHERE project_id = $1 AND kind = 'document'
         FOR UPDATE NOWAIT`,
        [fixture.projectId],
      ),
    ).resolves.toHaveLength(1);
    await probe.query("ROLLBACK");
    await holder.query("COMMIT");
    await expect(writeRun).resolves.toMatchObject({ placement: "library" });
  });

  it("keeps one durable counter row for every canonical serial kind", async () => {
    const rows = await seeder.db.select().from(projectSerials);
    expect(
      rows
        .filter((row) => row.projectId === fixture.projectId)
        .map((row) => row.kind)
        .sort(),
    ).toEqual(["document", "observation", "plan", "result", "task", "validation"]);
  });
});
