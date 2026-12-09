import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { PgTable } from "drizzle-orm/pg-core";
import { expect } from "vitest";
import { claimDueRows, type DueRowColumns } from "@/server/scheduler/due-work";
import { loadSlackBindingContext } from "@/server/integrations/slack/access";
import { flattenSlackBindingContext } from "@/server/integrations/slack/client";
import { scaffoldTask } from "./fixtures";
import { seedSlackIntegration } from "./slack";
import { must } from "./assert";
import type { TestDb } from "./db";

export const RETENTION_NOW = new Date("2030-01-01T12:00:00.000Z");
export const DAY_MS = 86_400_000;
export const shifted = (offset: number) => new Date(RETENTION_NOW.getTime() + offset);
export type RetentionTx = Parameters<Parameters<TestDb["transaction"]>[0]>[0];
export async function seedRetentionFixture(db: AppDb) {
  const scaffold = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  const seeded = await seedSlackIntegration(db, scaffold);
  const context = must(
    await loadSlackBindingContext(db, {
      bindingId: seeded.binding.id,
      projectId: scaffold.projectId,
    }),
    "Slack context",
  );

  return { ...scaffold, ...seeded, context, integration: flattenSlackBindingContext(context) };
}
export type RetentionFixture = Awaited<ReturnType<typeof seedRetentionFixture>>;
export async function armForTest(
  db: AppDb,
  columns: DueRowColumns,
  id: string,
  now = RETENTION_NOW,
) {
  await db.execute(
    sql`UPDATE ${columns.table} SET ${sql.identifier(columns.dueColumn.name)} = ${now}::timestamptz WHERE ${columns.idColumn} = ${id}`,
  );
}
export async function claimRetention<T extends PgTable>(
  db: AppDb,
  columns: DueRowColumns<T>,
  id: string,
  now = RETENTION_NOW,
) {
  const row = must(
    (
      await claimDueRows(db, {
        ...columns,
        now,
        limit: 1,
        extraPredicate: sql`${columns.idColumn} = ${id}`,
      })
    )[0],
    "claim",
  );
  return row;
}
export function retentionContext(db: TestDb, f: Pick<RetentionFixture, "userId" | "accountId">) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "retention-session",
        userId: f.userId,
        token: "test",
        expiresAt: new Date(now.getTime() + DAY_MS),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: f.accountId,
      },
      user: {
        id: f.userId,
        name: "testuser",
        email: "retention@test.local",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}
/** Fail only after a real producer writes its demand, inside the transaction it owns. */
export function failRetentionProducerCommit(
  db: TestDb,
  changed: (tx: RetentionTx) => Promise<boolean>,
) {
  const wrapper = Object.create(db) as TestDb;
  wrapper.transaction = ((callback: Parameters<TestDb["transaction"]>[0]) =>
    db.transaction(async (tx) => {
      const result = await callback(tx);
      if (await changed(tx)) throw new Error("retention producer rollback");
      return result;
    })) as TestDb["transaction"];
  return wrapper;
}
export async function expectRetentionRollback<T>(
  db: TestDb,
  produce: (tx: RetentionTx) => Promise<T>,
) {
  await expect(
    db.transaction(async (tx) => {
      await produce(tx);
      throw new Error("retention producer rollback");
    }),
  ).rejects.toThrow("retention producer rollback");
}
