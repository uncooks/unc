/**
 * `documentChanged` from an agent document write waits for the runtime MCP
 * fence to commit. The fence runs each `withDbRetry` attempt as
 * `withDeferredSpawnDispatch(db, () => db.transaction(body))`; these tests
 * drive that same shape around `mcpCreateDocument` on PGlite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import type { AppDb } from "@/server/db/client";
import { withDbRetry } from "@/server/db/retry";
import { documents } from "@/server/db/schema";
import { mcpCreateDocument } from "@/server/engine/documents";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { publishUserSignal } from "@/server/ui/user-hub";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

vi.mock("@/server/ui/user-hub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/ui/user-hub")>()),
  hasAnyUserSubscribers: () => true,
  publishUserSignal: vi.fn(() => Promise.resolve()),
}));

class RolledBack extends Error {}

/** A Postgres deadlock as `withDbRetry` classifies it. */
function deadlock(): Error {
  return Object.assign(new Error("deadlock detected"), { code: "40P01" });
}

describe("documentChanged inside the MCP mutation fence", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let session: ResolvedMcpSession;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 502, taskSlug: "document-changed" });
    session = buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  beforeEach(() => {
    vi.mocked(publishUserSignal).mockClear();
  });

  const create = (handle: AppDb, title: string) =>
    mcpCreateDocument(handle, session, {
      title,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "Body.",
      rationale: "Exercise documentChanged deferral.",
    });

  const documentChangedCalls = () =>
    vi
      .mocked(publishUserSignal)
      .mock.calls.filter(([, , signal]) => signal.type === "documentChanged");

  const documentCount = async (title: string) =>
    (await db.select({ id: documents.id }).from(documents).where(eq(documents.title, title)))
      .length;

  it("sends nothing while the fence body runs and once after it commits", async () => {
    await withDeferredSpawnDispatch(db, () =>
      db.transaction(async (tx) => {
        await create(tx as never, "Committed");
        expect(documentChangedCalls()).toHaveLength(0);
      }),
    );
    expect(await documentCount("Committed")).toBe(1);
    expect(documentChangedCalls()).toHaveLength(1);
    expect(documentChangedCalls()[0]?.[2]).toEqual({
      type: "documentChanged",
      projectId: s.projectId,
    });
  });

  it("sends nothing when the fence transaction rolls back", async () => {
    await expect(
      withDeferredSpawnDispatch(db, () =>
        db.transaction(async (tx) => {
          await create(tx as never, "Rolled back");
          throw new RolledBack();
        }),
      ),
    ).rejects.toBeInstanceOf(RolledBack);
    expect(await documentCount("Rolled back")).toBe(0);
    expect(documentChangedCalls()).toHaveLength(0);
  });

  it("sends once when a deadlock retry commits on the second attempt", async () => {
    let attempts = 0;
    await withDbRetry(
      () =>
        withDeferredSpawnDispatch(db, () =>
          db.transaction(async (tx) => {
            attempts += 1;
            await create(tx as never, "Retried");
            if (attempts === 1) throw deadlock();
          }),
        ),
      { sleep: () => Promise.resolve() },
    );
    expect(attempts).toBe(2);
    expect(await documentCount("Retried")).toBe(1);
    expect(documentChangedCalls()).toHaveLength(1);
  });

  it("publishes at once outside a fence", async () => {
    await create(db, "Unfenced");
    expect(documentChangedCalls()).toHaveLength(1);
  });
});
