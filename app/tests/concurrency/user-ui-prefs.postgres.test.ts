import { afterAll, beforeAll, expect, it } from "vitest";
import { applyUiPrefsPatch } from "@/server/ui/ui-prefs";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { seedProjectFixture } from "../helpers/postgres-task-state";

describePostgres("user.updateUiPrefs partial patches under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "uiprefs", schema: { kind: "app" } });
    seeder = await env.session("seeder");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  it("keeps both keys when two patches to different keys overlap", async () => {
    const fixture = await seedProjectFixture(seeder);
    await seeder.query(
      `UPDATE users SET ui_prefs = '{"theme":"gradient","darkMode":"dark"}'::jsonb WHERE id = $1`,
      [fixture.userId],
    );
    const first = await env.session("prefs-a");
    const second = await env.session("prefs-b");
    const firstPatched = barrier();
    const mayCommit = barrier();

    const firstRun = first.db.transaction(async (tx) => {
      await applyUiPrefsPatch(tx, fixture.userId, { taskChatMode: "team" });
      firstPatched.release();
      await mayCommit.wait;
    });
    await firstPatched.wait;

    const secondRun = applyUiPrefsPatch(second.db, fixture.userId, { validationEffort: "full" });
    await env.waitUntilBlocked(second);
    expect(await settleState(secondRun)).toBe("pending");

    mayCommit.release();
    await firstRun;
    await secondRun;

    const [row] = await env.readCommitted<{ ui_prefs: Record<string, string> }>(
      `SELECT ui_prefs FROM users WHERE id = $1`,
      [fixture.userId],
    );
    expect(row?.ui_prefs).toMatchObject({
      theme: "gradient",
      darkMode: "dark",
      taskChatMode: "team",
      validationEffort: "full",
    });
  });
});
