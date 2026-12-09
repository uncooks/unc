import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decryptPushAuth } from "@/server/app-secrets";
import { pushSubscriptionsRouter } from "@/server/trpc/routers/push-subscriptions";
import type { TRPCContext } from "@/server/trpc/init";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const ENDPOINT = "https://push.example.test/concurrent-first-subscribe";
const FIRST_ID = "00000000-0000-4000-8000-000000000001";
const SECOND_ID = "00000000-0000-4000-8000-000000000002";
function context(actor: PostgresSession, userId: string): TRPCContext {
  const now = new Date();
  return {
    db: actor.db,
    session: {
      session: {
        id: `session-${userId}`,
        userId,
        token: "synthetic-session",
        expiresAt: new Date(now.getTime() + 60_000),
        createdAt: now,
        updatedAt: now,
      },
      user: {
        id: userId,
        name: userId,
        email: `${userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describePostgres("encrypted push subscription first-insert conflict", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "push_encryption", schema: { kind: "app" } });
    first = await env.session("first subscriber");
    second = await env.session("conflicting subscriber");
    holder = await env.session("first insert commit barrier");
    await holder.query(`INSERT INTO users (id,name,email) VALUES ('first','First','first@example.test'),('second','Second','second@example.test');
      CREATE FUNCTION park_first_push_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.p256dh = 'first-public-key' THEN PERFORM pg_advisory_xact_lock(125521); END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER park_first_push_insert AFTER INSERT ON user_push_subscriptions FOR EACH ROW EXECUTE FUNCTION park_first_push_insert();`);
  }, 180_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await env.destroy();
  });

  it("keeps the first row id and decrypts a concurrent same-user refresh", async () => {
    const random = vi
      .spyOn(globalThis.crypto, "randomUUID")
      .mockReturnValueOnce(FIRST_ID)
      .mockReturnValueOnce(SECOND_ID);
    await holder.query("SELECT pg_advisory_lock(125521)");
    const a = pushSubscriptionsRouter
      .createCaller(context(first, "first"))
      .subscribe({ endpoint: ENDPOINT, keys: { p256dh: "first-public-key", auth: "first-auth" } });
    let b: Promise<{ ok: true }> | undefined;
    try {
      expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
      b = pushSubscriptionsRouter.createCaller(context(second, "first")).subscribe({
        endpoint: ENDPOINT,
        keys: { p256dh: "second-public-key", auth: "second-auth" },
      });
      expect(await env.waitUntilBlocked(second)).toContain(first.pid);
      expect(await env.readCommitted("SELECT id FROM user_push_subscriptions")).toEqual([]);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(125521)");
      await a;
      if (b) await b;
    }
    expect(random).toHaveBeenCalledTimes(2);
    const rows = await env.readCommitted<{
      id: string;
      user_id: string;
      endpoint: string;
      p256dh: string;
      auth_ciphertext: string;
    }>("SELECT id,user_id,endpoint,p256dh,auth_ciphertext FROM user_push_subscriptions");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: FIRST_ID,
      user_id: "first",
      endpoint: ENDPOINT,
      p256dh: "second-public-key",
    });
    expect(rows[0]?.auth_ciphertext).toMatch(/^as1\.test\./);
    const stored = rows[0];
    if (!stored) throw new Error("Expected committed subscription");
    expect(decryptPushAuth(stored.endpoint, stored.auth_ciphertext)).toBe("second-auth");
    expect(() => decryptPushAuth(`${stored.endpoint}/different`, stored.auth_ciphertext)).toThrow();
    expect(
      await env.readCommitted(
        "SELECT column_name FROM information_schema.columns WHERE table_name='user_push_subscriptions' AND column_name='auth'",
      ),
    ).toEqual([]);
  }, 60_000);

  it("preserves both categories when overlapping preference patches update the same user", async () => {
    await holder.query(`
      CREATE FUNCTION park_mention_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.notification_prefs->>'mentioned' = 'false' AND OLD.notification_prefs->>'mentioned' = 'true'
          THEN PERFORM pg_advisory_xact_lock(125522);
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER park_mention_update AFTER UPDATE OF notification_prefs ON users
        FOR EACH ROW EXECUTE FUNCTION park_mention_update();
    `);
    const callerA = pushSubscriptionsRouter.createCaller(context(first, "first"));
    const callerB = pushSubscriptionsRouter.createCaller(context(second, "first"));
    await holder.query("SELECT pg_advisory_lock(125522)");
    const a = callerA.updatePrefs({ mentioned: false });
    const operations = [a];
    void Promise.allSettled(operations);
    try {
      expect(await env.waitUntilBlocked(first, { operation: a })).toContain(holder.pid);
      const b = callerB.updatePrefs({ question: false });
      operations.push(b);
      void Promise.allSettled([b]);
      expect(await env.waitUntilBlocked(second, { operation: b })).toContain(first.pid);
    } finally {
      await holder.query("SELECT pg_advisory_unlock(125522)");
      await Promise.allSettled(operations);
    }
    expect(await a).toMatchObject({ mentioned: false, question: true });
    expect(await operations[1]).toMatchObject({ mentioned: false, question: false });
    await expect(callerA.getPrefs()).resolves.toMatchObject({ mentioned: false, question: false });
  }, 60_000);
});
