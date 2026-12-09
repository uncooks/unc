import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { accounts, tasks, telemetryHeartbeat, users } from "@/server/db/schema";
import type { publicFetch } from "@/server/network/public-fetch";
import { collectHeartbeat } from "@/server/telemetry/collect";
import { runTelemetryHeartbeat } from "@/server/telemetry/schedule";
import { instanceAdminRouter } from "@/server/trpc/routers/instance-admin";
import { ensureTelemetrySettings } from "@/server/telemetry/settings";
import { heartbeatSchemaV1 } from "@/lib/telemetry/schema";
import { scaffoldTask } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { retainArchivedTask, seedArchivedRetentionTask } from "../helpers/task-retention-due-work";

const now = new Date("2026-11-18T12:00:00Z");
const env = { NODE_ENV: "production" };
const row = { claimToken: "test-claim", attemptDay: null };

describePostgres("telemetry heartbeat snapshot and admission", () => {
  let pg: PostgresTestEnv;

  beforeEach(async () => {
    pg = await createPostgresTestEnv({ label: "telemetry-heartbeat", schema: { kind: "app" } });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await pg.destroy();
  });

  async function startHeartbeat() {
    const collector = await pg.session("collector");
    const writer = await pg.session("writer");
    const identity = await ensureTelemetrySettings(writer.db);
    await writer.db.insert(telemetryHeartbeat).values({
      ...row,
      dueAt: now,
      claimUntil: new Date(+now + 60_000),
    });
    const fetch = vi
      .fn<typeof publicFetch>()
      .mockResolvedValue(new Response(null, { status: 204 }));
    return { collector, writer, identity, fetch };
  }

  async function whileCollecting(
    { collector, fetch }: Pick<Awaited<ReturnType<typeof startHeartbeat>>, "collector" | "fetch">,
    write: () => Promise<void>,
  ) {
    const snapshot = barrier();
    const written = barrier();
    const run = runTelemetryHeartbeat(collector.db, row, {
      env,
      now,
      fetch,
      afterSnapshot: async () => {
        snapshot.release();
        await written.wait;
      },
    });
    try {
      await Promise.race([
        snapshot.wait,
        run.then(() => {
          throw new Error("Heartbeat settled without reaching the snapshot barrier");
        }),
      ]);
      await write();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      written.release();
      await run;
    }
  }

  it("suppresses the POST when the administrator opts out during collection", async () => {
    const fixture = await startHeartbeat();
    const admin = await scaffoldTask(fixture.writer.db);
    const [user] = await fixture.writer.db.select().from(users).where(eq(users.id, admin.userId));
    if (!user) throw new Error("Missing admin");
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", user.email);
    const caller = instanceAdminRouter.createCaller({
      db: fixture.writer.db,
      session: {
        user,
        session: {
          id: "admin-session",
          userId: user.id,
          token: "test",
          expiresAt: new Date(+now + 60_000),
          createdAt: now,
          updatedAt: now,
        },
      },
    });
    await whileCollecting(fixture, async () => {
      await expect(caller.telemetry.setEnabled({ enabled: false })).resolves.toEqual({
        enabled: false,
      });
      expect(
        await pg.readCommitted(
          "SELECT value->>'enabled' AS enabled FROM instance_settings WHERE key='telemetry'",
        ),
      ).toEqual([{ enabled: "false" }]);
    });

    expect(fixture.fetch).not.toHaveBeenCalled();
    expect(await pg.readCommitted("SELECT attempt_day FROM telemetry_heartbeat")).toEqual([
      { attempt_day: null },
    ]);
  });

  it("sends one coherent snapshot while account deletion and task retention commit on another session", async () => {
    const fixture = await startHeartbeat();
    const deleting = await scaffoldTask(fixture.writer.db);
    const retaining = await seedArchivedRetentionTask(fixture.writer.db);
    await fixture.writer.db.update(tasks).set({ createdAt: now, source: "webhook" });
    const expected = await collectHeartbeat(fixture.writer.db, fixture.identity, { env, now });
    expect(expected.accounts_count).toBe(2);

    await whileCollecting(fixture, async () => {
      await fixture.writer.db
        .update(accounts)
        .set({ deletionStartedAt: now })
        .where(eq(accounts.id, deleting.accountId));
      await retainArchivedTask(fixture.writer.db, retaining.taskId);
      expect(
        await pg.readCommitted("SELECT id FROM tasks WHERE id = $1", [retaining.taskId]),
      ).toEqual([]);
    });

    expect(fixture.fetch).toHaveBeenCalledOnce();
    const body = fixture.fetch.mock.calls[0]?.[1]?.body;
    if (typeof body !== "string") throw new Error("Missing heartbeat body");
    const payload = heartbeatSchemaV1.parse(JSON.parse(body));
    expect(payload).toEqual(expected);
    expect(payload.accounts).toHaveLength(payload.accounts_count);
    for (const a of payload.accounts) {
      expect(a.tasks_created_7d).toBe(1);
      expect(a.tasks_created_7d).toBe(
        Object.values(a.tasks_by_kind_7d).reduce((sum, n) => sum + n, 0),
      );
      expect(a.tasks_created_7d).toBe(
        Object.values(a.tasks_by_source_7d).reduce((sum, n) => sum + n, 0),
      );
      expect(a.tasks_created_7d).toBe(a.tasks_with_worker_7d + a.tasks_without_worker_7d);
    }
    expect(await collectHeartbeat(fixture.writer.db, fixture.identity, { env, now })).toMatchObject(
      {
        accounts_count: 1,
        accounts: [{ tasks_created_7d: 1 }],
      },
    );
  });
});
