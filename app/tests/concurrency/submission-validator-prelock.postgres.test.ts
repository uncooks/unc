/**
 * Real PostgreSQL proof that a submission's validator prelock never takes
 * runtime capacity after the task row. A validator that moves to another
 * runtime while the submission waits for the task makes the attempt release
 * its locks and retake them runtime first.
 */
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";

import { agents, runtimes } from "@/server/db/schema";
import { prelockSubmissionValidators } from "@/server/engine/validator-selection";
import { createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("submission validator prelock", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "submission_validator_prelock",
      schema: { kind: "app" },
    });
    seeder = await env.session("submission prelock seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("retakes a runtime the task lock revealed before it holds the task again", async () => {
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber: 97_700,
      taskSlug: "submission-prelock-regrowth",
      taskStatus: "planning",
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, { count: 1 });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const [first, moved] = [`runtime-${ulid()}`, `runtime-${ulid()}`];
    await seeder.db.insert(runtimes).values(
      [first, moved].map((id) => ({
        id,
        accountId: scaffold.accountId,
        name: id,
        apiKeyHash: "7".repeat(64),
        status: "connected" as const,
      })),
    );
    await seeder.db
      .update(agents)
      .set({ runtimeId: first })
      .where(eq(agents.id, validator.agent.id));

    const taskHolder = await env.session("task holder");
    const runtimeHolder = await env.session("moved runtime holder");
    const submitter = await env.session("submitter");
    const probe = await env.session("task probe");
    let taskHolderOpen = true;
    let runtimeHolderOpen = false;
    await taskHolder.query("BEGIN");
    await taskHolder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [scaffold.taskId]);
    const submission = submitter.db.transaction((tx) =>
      prelockSubmissionValidators(tx, scaffold.taskId),
    );
    try {
      // The submission holds the first runtime and waits for the task.
      expect(await env.waitUntilBlocked(submitter)).toContain(taskHolder.pid);
      await taskHolder.query("UPDATE agents SET runtime_id = $1 WHERE id = $2", [
        moved,
        validator.agent.id,
      ]);
      await runtimeHolder.query("BEGIN");
      runtimeHolderOpen = true;
      // NO KEY UPDATE coexists with the foreign-key share lock the move holds
      // until commit, and still blocks the submission's capacity lock.
      await runtimeHolder.query("SELECT id FROM runtimes WHERE id = $1 FOR NO KEY UPDATE", [moved]);
      await taskHolder.query("COMMIT");
      taskHolderOpen = false;

      // The task lock revealed the moved runtime, so the attempt rolled back
      // and now waits for that runtime without holding the task.
      expect(await env.waitUntilBlocked(submitter)).toContain(runtimeHolder.pid);
      await probe.query("BEGIN");
      await expect(
        probe.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE NOWAIT", [scaffold.taskId]),
      ).resolves.toBeDefined();
      await probe.query("ROLLBACK");

      await runtimeHolder.query("COMMIT");
      runtimeHolderOpen = false;
      await expect(submission).resolves.toBeUndefined();
    } finally {
      if (taskHolderOpen) await taskHolder.query("ROLLBACK");
      if (runtimeHolderOpen) await runtimeHolder.query("ROLLBACK");
      await Promise.allSettled([submission]);
    }
  });
});
