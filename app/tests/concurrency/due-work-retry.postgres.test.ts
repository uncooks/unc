import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { documentSyncDrains } from "@/server/db/schema";
import { claimDueRows, completeDueRow } from "@/server/scheduler/due-work";
import { canvasSyncDrainColumns } from "@/server/integrations/slack/due-work/canvas";
import { writeDocumentSyncDemand } from "@/server/integrations/slack/due-work/document-sync-collection";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const start = new Date("2030-01-01T00:00:00Z");
const at = (offset: number) => new Date(start.getTime() + offset);

describePostgres("due-work retry fences across replicas", () => {
  let env: PostgresTestEnv, seed: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "due_retry", schema: { kind: "app" } });
    seed = await env.session("retry seed");
  }, 180_000);
  beforeEach(async () => {
    await seed.db.delete(documentSyncDrains);
    await seed.db.insert(documentSyncDrains).values({ documentId: "retry-doc", dueAt: start });
  });
  afterAll(async () => env.destroy());
  const claim = (session: PostgresSession, now: Date) =>
    claimDueRows(session.db, { ...canvasSyncDrainColumns, limit: 1, now });
  const read = () =>
    env.readCommitted("SELECT * FROM document_sync_drains WHERE document_id = 'retry-doc'");

  it.each(["producer-first", "failure-first"] as const)(
    "serializes %s demand behind the failure gate",
    async (order) => {
      const owner = await env.session(`owner-${order}`),
        producer = await env.session(`producer-${order}`),
        holder = await env.session(`holder-${order}`),
        replica = await env.session(`replica-${order}`);
      const [row] = await claim(owner, start);
      if (!row?.claimToken) throw new Error("missing initial token");
      await holder.query("BEGIN");
      await holder.query(
        "SELECT document_id FROM document_sync_drains WHERE document_id = $1 FOR UPDATE",
        [row.documentId],
      );
      const token = row.claimToken;
      const demand = () =>
        producer.db
          .transaction((tx) =>
            writeDocumentSyncDemand(tx, [row.documentId], sql`${at(1)}::timestamptz`),
          )
          .then(() => true);
      const failure = () =>
        completeDueRow(owner.db, {
          ...canvasSyncDrainColumns,
          id: row.documentId,
          token,
          now: start,
          outcome: { retryable: "provider_offline" },
        });
      let first: Promise<boolean> | undefined, second: Promise<boolean> | undefined;
      try {
        first = order === "producer-first" ? demand() : failure();
        expect(await env.waitUntilBlocked(order === "producer-first" ? producer : owner)).toContain(
          holder.pid,
        );
        second = order === "producer-first" ? failure() : demand();
        await env.waitUntilBlocked(order === "producer-first" ? owner : producer);
        expect(await claim(replica, start)).toEqual([]);
        await env.assertNotBlocked(replica);
      } finally {
        await holder.query("COMMIT");
        await Promise.allSettled([first, second]);
      }
      await Promise.all([first, second]);
      expect((await read())[0]).toMatchObject({
        due_at: at(1000),
        retry_attempts: 1,
        retry_first_failed_at: start,
        retry_not_before: at(1000),
        retry_gave_up_at: null,
        claim_token: null,
        claim_until: null,
      });
      expect(await claim(replica, at(999))).toEqual([]);
      const [next] = await claim(replica, at(1000));
      if (!next?.claimToken) throw new Error("missing second token");
      await completeDueRow(replica.db, {
        ...canvasSyncDrainColumns,
        id: row.documentId,
        token: next.claimToken,
        now: at(1000),
        outcome: { retryable: "still_offline" },
      });
      expect((await read())[0]).toMatchObject({
        due_at: at(3000),
        retry_attempts: 2,
        retry_first_failed_at: start,
        retry_not_before: at(3000),
      });
    },
  );

  it("records an expired lease once and rejects stale failure and success behind replacement ownership", async () => {
    const old = await env.session("expired owner"),
      replacement = await env.session("replacement"),
      contender = await env.session("contender"),
      producer = await env.session("replacement producer");
    const [initial] = await claim(old, start);
    if (!initial?.claimToken) throw new Error("missing initial token");
    expect(
      await Promise.all([claim(replacement, at(60_001)), claim(contender, at(60_001))]),
    ).toEqual([[], []]);
    expect((await read())[0]).toMatchObject({
      retry_attempts: 1,
      retry_not_before: at(61_001),
      claim_token: null,
    });
    const [row] = await claim(replacement, at(61_001));
    if (!row?.claimToken) throw new Error("missing replacement token");
    await replacement.query("BEGIN");
    await replacement.query(
      "SELECT document_id FROM document_sync_drains WHERE document_id = 'retry-doc' FOR UPDATE",
    );
    const stale = completeDueRow(old.db, {
      ...canvasSyncDrainColumns,
      id: row.documentId,
      token: initial.claimToken,
      now: at(61_001),
      outcome: { retryable: "stale_failure" },
    });
    const demand = producer.db.transaction((tx) =>
      writeDocumentSyncDemand(tx, [row.documentId], sql`${at(61_002)}::timestamptz`),
    );
    try {
      expect(await stale).toBe(false);
      await env.assertNotBlocked(old);
      expect(await env.waitUntilBlocked(producer)).toContain(replacement.pid);
      expect(await claim(contender, at(61_002))).toEqual([]);
    } finally {
      await replacement.query("COMMIT");
      await Promise.allSettled([stale, demand]);
    }
    expect(await stale).toBe(false);
    await demand;
    const before = await read();
    expect(
      await completeDueRow(old.db, {
        ...canvasSyncDrainColumns,
        id: row.documentId,
        token: initial.claimToken,
        now: at(61_002),
        outcome: { next: null },
      }),
    ).toBe(false);
    expect(await read()).toEqual(before);
    expect(before[0]).toMatchObject({
      claim_token: row.claimToken,
      retry_attempts: 1,
      due_at: at(61_002),
    });
    await completeDueRow(replacement.db, {
      ...canvasSyncDrainColumns,
      id: row.documentId,
      token: row.claimToken,
      now: at(61_002),
      outcome: { retryable: "replacement_failure" },
    });
    expect((await read())[0]).toMatchObject({
      retry_attempts: 2,
      due_at: at(63_002),
      retry_not_before: at(63_002),
    });
    expect(await claim(contender, at(63_001))).toEqual([]);
  });

  it("competing replicas settle the 24h deadline once and producer demand cannot revive it", async () => {
    const first = await env.session("exhaustion first"),
      second = await env.session("exhaustion second");
    await seed.db
      .update(documentSyncDrains)
      .set({
        retryAttempts: 20,
        retryFirstFailedAt: start,
        retryNotBefore: at(RETRY_GIVE_UP_MS),
        dueAt: at(RETRY_GIVE_UP_MS),
      })
      .where(eq(documentSyncDrains.documentId, "retry-doc"));
    expect(
      await Promise.all([claim(first, at(RETRY_GIVE_UP_MS)), claim(second, at(RETRY_GIVE_UP_MS))]),
    ).toEqual([[], []]);
    const before = await read();
    expect(before[0]).toMatchObject({
      retry_attempts: 21,
      retry_gave_up_at: at(RETRY_GIVE_UP_MS),
      retry_not_before: null,
      due_at: null,
      claim_token: null,
      claim_until: null,
    });
    await second.db.transaction((tx) =>
      writeDocumentSyncDemand(tx, ["retry-doc"], sql`${at(RETRY_GIVE_UP_MS + 1)}::timestamptz`),
    );
    expect(await read()).toEqual(before);
    expect(
      await Promise.all([
        claim(first, at(RETRY_GIVE_UP_MS + 1000)),
        claim(second, at(RETRY_GIVE_UP_MS + 1000)),
      ]),
    ).toEqual([[], []]);
  });
  it.each(["failure", "success"] as const)(
    "rechecks stale %s after waiting behind an uncommitted replacement episode",
    async (kind) => {
      const old = await env.session(`stale-${kind}`),
        replacement = await env.session(`replacement-${kind}`),
        producer = await env.session(`stale-producer-${kind}`);
      const [row] = await claim(old, start);
      if (!row?.claimToken) throw new Error("missing initial claim");
      await replacement.query("BEGIN");
      // Park the replacement episode before commit so the old token is visible
      // to the completion statement's snapshot when it queues on the row lock.
      await replacement.query(
        `UPDATE document_sync_drains SET claim_token = 'replacement-token',
      retry_attempts = 2, retry_first_failed_at = $1, retry_not_before = $2,
      retry_last_error = 'replacement_failure', due_at = $2 WHERE document_id = 'retry-doc'`,
        [start, at(3000)],
      );
      const stale = completeDueRow(old.db, {
        ...canvasSyncDrainColumns,
        id: row.documentId,
        token: row.claimToken,
        now: at(1),
        outcome: kind === "failure" ? { retryable: "old_failure" } : { next: null },
      });
      const demand = producer.db.transaction((tx) =>
        writeDocumentSyncDemand(tx, [row.documentId], sql`${at(1)}::timestamptz`),
      );
      try {
        expect(await env.waitUntilBlocked(old)).toContain(replacement.pid);
        await env.waitUntilBlocked(producer);
      } finally {
        await replacement.query("COMMIT");
        await Promise.allSettled([stale, demand]);
      }
      expect(await stale).toBe(false);
      await demand;
      expect((await read())[0]).toMatchObject({
        claim_token: "replacement-token",
        retry_attempts: 2,
        retry_first_failed_at: start,
        retry_not_before: at(3000),
        retry_last_error: "replacement_failure",
        due_at: at(3000),
      });
    },
  );
});
