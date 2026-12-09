import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { accountIntegrations, accounts, documentSyncDrains } from "@/server/db/schema";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import {
  armCanvasSyncDrain,
  cancelCanvasSyncDrain,
  replaceCanvasSyncDrain,
  flushDocumentSyncDrains,
  armRosterScan,
  cancelRosterScan,
  replaceRosterScan,
  rosterScanDueValues,
} from "@/server/integrations/slack/due-work/arm";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
  type LoggedQuery,
} from "../helpers/db";
import { NOW, at } from "../helpers/scheduler-foundation";
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let queries: LoggedQuery[];
beforeEach(async () => {
  ({ pglite } = await createTestDatabase());
  ({ db, queries } = observeTestDatabase(pglite));
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});
const rows = () => db.select().from(documentSyncDrains).orderBy(documentSyncDrains.documentId);

it("merges ordinary owner due values and preserves the independent claim pair", async () => {
  await db.insert(accounts).values({ id: "account", slug: "account", createdAt: NOW });
  await db.insert(accountIntegrations).values({
    id: "installation",
    accountId: "account",
    provider: "slack",
    displayName: "Slack",
    rosterClaimToken: "held",
    rosterClaimUntil: at(60_000),
  });
  await armRosterScan(db, ["installation"], at(500));
  await armRosterScan(db, ["installation"], at(1000));
  await db
    .update(accountIntegrations)
    .set({ displayName: "Workspace", ...rosterScanDueValues(NOW) })
    .where(eq(accountIntegrations.id, "installation"));
  const [row] = await db.select().from(accountIntegrations);
  expect(row).toMatchObject({
    rosterScanDueAt: NOW,
    rosterClaimToken: "held",
    rosterClaimUntil: at(60_000),
  });
  await replaceRosterScan(db, ["installation"], at(2000));
  expect((await db.select().from(accountIntegrations))[0]?.rosterScanDueAt).toEqual(at(2000));
  await cancelRosterScan(db, ["installation"]);
  expect((await db.select().from(accountIntegrations))[0]).toMatchObject({
    rosterScanDueAt: null,
    rosterClaimToken: "held",
  });
});

it("flushes reverse-order demand in one ascending batch and supports root writes", async () => {
  await db.transaction(async (tx) => {
    await armCanvasSyncDrain(tx, ["z"], at(1000));
    await armCanvasSyncDrain(tx, ["a", "z"], NOW);
    expect(await tx.select().from(documentSyncDrains)).toEqual([]);
  });
  expect((await rows()).map((r) => [r.documentId, r.dueAt])).toEqual([
    ["a", NOW],
    ["z", NOW],
  ]);
  const writes = queries.filter((q) => q.sql.includes("INSERT INTO document_sync_drains"));
  expect(writes).toHaveLength(1);
  expect(writes[0]?.params.filter((v) => v === "a" || v === "z")).toEqual(["a", "z"]);
  await armCanvasSyncDrain(db, ["root"], at(500));
  expect((await rows()).find((r) => r.documentId === "root")?.dueAt).toEqual(at(500));
});

it("restores savepoint demand, cancels and replaces without stealing a claim", async () => {
  await armCanvasSyncDrain(db, ["held"], NOW);
  await db
    .update(documentSyncDrains)
    .set({ claimToken: "held", claimUntil: at(60_000) })
    .where(eq(documentSyncDrains.documentId, "held"));
  await db.transaction(async (tx) => {
    await armCanvasSyncDrain(tx, ["a"], at(1000));
    await expect(
      tx.transaction(async (nested) => {
        await armCanvasSyncDrain(nested, ["rolled-back"], NOW);
        throw new Error("savepoint");
      }),
    ).rejects.toThrow("savepoint");
    await tx.transaction(async (nested) => {
      await armCanvasSyncDrain(nested, ["b"], NOW);
    });
    await cancelCanvasSyncDrain(tx, ["held"]);
    await replaceCanvasSyncDrain(tx, ["a"], at(2000));
    await armCanvasSyncDrain(tx, ["a"], at(1500));
  });
  expect((await rows()).map((r) => [r.documentId, r.dueAt])).toEqual([
    ["a", at(1500)],
    ["b", NOW],
    ["held", null],
  ]);
  expect((await rows()).find((r) => r.documentId === "held")).toMatchObject({
    claimToken: "held",
    claimUntil: at(60_000),
  });
});

it("seals final lease locking, restores a rolled-back seal, and rolls back a root flush", async () => {
  await expect(
    db.transaction(async (tx) => {
      await armCanvasSyncDrain(tx, ["gone"], NOW);
      await flushDocumentSyncDrains(tx, ["owner"]);
      await expect(armCanvasSyncDrain(tx, ["late"], NOW)).rejects.toThrow("final drain lock");
      throw new Error("root");
    }),
  ).rejects.toThrow("root");
  expect(await rows()).toEqual([]);
  await db.transaction(async (tx) => {
    await expect(
      tx.transaction(async (nested) => {
        await flushDocumentSyncDrains(nested, ["discarded"]);
        throw new Error("savepoint");
      }),
    ).rejects.toThrow("savepoint");
    await armCanvasSyncDrain(tx, ["retained"], NOW);
  });
  expect((await rows()).map((r) => r.documentId)).toEqual(["retained"]);
});

it("shares the collector across transparent wrappers and module reloads", async () => {
  const proxy = new Proxy(db, {});
  withDispatchCollection(proxy);
  vi.resetModules();
  const reloaded = await import("@/server/integrations/slack/due-work/arm");
  await proxy.transaction(async (tx) => {
    await armCanvasSyncDrain(tx, ["b"], NOW);
    await reloaded.armCanvasSyncDrain(tx, ["a"], NOW);
    expect((await tx.execute(sql`SELECT * FROM document_sync_drains`)).rows).toEqual([]);
  });
  expect((await rows()).map((r) => r.documentId)).toEqual(["a", "b"]);
});
