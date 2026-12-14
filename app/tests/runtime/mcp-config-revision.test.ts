import { expect, it } from "vitest";
import {
  nextMcpConfigRevision,
  nextMcpConfigRevisions,
} from "@/server/runtime/mcp-config-revision";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";

it("allocates increasing MCP configuration revisions across transactions and rollbacks", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const first = await nextMcpConfigRevision(db);
    const second = await db.transaction((tx) => nextMcpConfigRevision(tx));
    expect(second).toBeGreaterThan(first);
    let discarded = 0;
    await expect(
      db.transaction(async (tx) => {
        discarded = await nextMcpConfigRevision(tx);
        throw new Error("synthetic rollback");
      }),
    ).rejects.toThrow("synthetic rollback");
    expect(discarded).toBeGreaterThan(second);
    expect(await nextMcpConfigRevision(db)).toBeGreaterThan(discarded);
    expect(await nextMcpConfigRevisions(db, 0)).toEqual([]);
    const batch = await nextMcpConfigRevisions(db, 3);
    expect(batch).toHaveLength(3);
    expect(new Set(batch).size).toBe(3);
    expect(batch[0]).toBeGreaterThan(discarded);
    expect(batch[1]).toBeGreaterThan(batch[0] ?? 0);
    expect(batch[2]).toBeGreaterThan(batch[1] ?? 0);
    expect(await nextMcpConfigRevision(db)).toBeGreaterThan(batch[2] ?? 0);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
