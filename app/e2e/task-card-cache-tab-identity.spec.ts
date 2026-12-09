import { expect, test } from "@playwright/test";
import { z } from "zod";
import superjson from "superjson";
import { seedCacheFixture, waitForDurableTask, holdCacheNetwork } from "./helpers/cache-first";
import { gotoResolved } from "./helpers/nav";
import { readCheckpointRows } from "./helpers/client-db";
import { captureTrpcProcedureCalls } from "./helpers/trpc-request-capture";
import { clientCheckpointSchema } from "../src/lib/client-cache/schema";
const CACHE_INSTANCE_KEY = "unc-task-card-cache-instance";
function afterCursor(url: string) {
  const parsed = new URL(url);
  const paths = (parsed.pathname.split("/api/trpc/")[1] ?? "").split(",");
  const index = paths.indexOf("task.listCardChanges");
  const inputs = z
    .record(z.string(), z.object({ json: z.json().optional() }))
    .parse(JSON.parse(parsed.searchParams.get("input") ?? "{}"));
  return z.object({ afterCursor: z.number() }).parse(inputs[String(index)]?.json).afterCursor;
}

test("an opener tab gets a fresh identity and inherits only checkpoint coverage paired with its list baseline", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(90_000);
  if (!baseURL) throw new Error("baseURL missing");
  const fixture = await seedCacheFixture(page, request, baseURL);
  await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
  await waitForDurableTask(page, fixture.task.id);
  const original = await page.evaluate((key) => sessionStorage.getItem(key), CACHE_INSTANCE_KEY);
  expect(original).not.toBeNull();
  const checkpointRow = (await readCheckpointRows(page)).find((row) => row.key === "entity-store");
  if (!checkpointRow) throw new Error("checkpoint missing");
  const checkpoint = clientCheckpointSchema.parse(superjson.parse(checkpointRow.value));
  const cursors = checkpoint.envelopes
    .filter(
      (envelope) => envelope.kind === "list" && envelope.input.projectId === fixture.project.id,
    )
    .map((envelope) => envelope.coveredCursor ?? 0);
  expect(cursors.length).toBeGreaterThan(0);
  const cursor = Math.min(...cursors);
  expect(cursor).toBeGreaterThan(0);
  const popupPromise = page.waitForEvent("popup");
  await page.evaluate(() => window.open("about:blank", "_blank"));
  const popup = await popupPromise;
  const hold = await holdCacheNetwork(popup);
  const changes = captureTrpcProcedureCalls(popup, "task.listCardChanges", "afterCursor");
  const lists = captureTrpcProcedureCalls(popup, "task.list", "projectId");
  try {
    await popup.goto(page.url(), { waitUntil: "domcontentloaded" });
    await expect(popup.getByTestId(`sidebar-task-link-${fixture.task.id}`)).toContainText(
      fixture.title,
    );
    const opened = await popup.evaluate((key) => sessionStorage.getItem(key), CACHE_INSTANCE_KEY);
    expect(opened).not.toBeNull();
    expect(opened).not.toBe(original);
    hold.release();
    await expect.poll(() => changes.calls.length).toBeGreaterThan(0);
    expect(afterCursor(changes.calls[0]?.url ?? "")).toBe(cursor);
    expect(lists.calls).toHaveLength(0);
  } finally {
    await hold.dispose();
    changes.dispose();
    lists.dispose();
    await popup.close();
  }

  // An orphan cursor from another document carries no membership baseline.
  await page.goto(`${baseURL}/api/health`);
  await page.evaluate(
    (cursorKey) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("unc-client-cache");
        open.onerror = () => {
          reject(open.error ?? new Error("IndexedDB open failed"));
        };
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(["checkpoint", "kv"], "readwrite");
          tx.objectStore("checkpoint").clear();
          tx.objectStore("kv").put({
            key: cursorKey,
            value: JSON.stringify({ cursor: 999999, touchedAt: Date.now() }),
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            reject(tx.error ?? new Error("IndexedDB write failed"));
          };
        };
      }),
    `task-card-cursor-v2:${original}:${fixture.project.id}`,
  );
  const coldChanges = captureTrpcProcedureCalls(page, "task.listCardChanges", "afterCursor");
  const coldLists = captureTrpcProcedureCalls(page, "task.list", "projectId");
  try {
    await gotoResolved(page, `${baseURL}/api/go/task/${fixture.task.id}`);
    await expect.poll(() => coldChanges.calls.length).toBeGreaterThan(0);
    expect(afterCursor(coldChanges.calls[0]?.url ?? "")).toBe(0);
    expect(coldLists.calls.length).toBeGreaterThan(0);
  } finally {
    coldChanges.dispose();
    coldLists.dispose();
  }
});
