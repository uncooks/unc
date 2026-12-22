import { abandonBlob, reserveBlob } from "@/server/storage/blobs";
import { LOCK_TIMEOUT_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { Readable } from "node:stream";

const mocks = vi.hoisted(() => ({
  complete: vi.fn(),
  flush: vi.fn(),
  publish: vi.fn(),
  wake: vi.fn(),
  gate: vi.fn(),
  put: vi.fn(),
  abandon: vi.fn(),
}));
vi.mock("@/server/runtime/authority-gate", () => ({ lockRuntimeAuthorityGates: mocks.gate }));
vi.mock("@/server/engine/presented-artifact", () => ({
  completePresentedArtifact: mocks.complete,
}));
vi.mock("@/server/engine/artifacts", () => ({
  findPresentedArtifact: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/server/engine/events", () => ({ publishInsertedTaskEvent: mocks.publish }));
vi.mock("@/server/engine/results/invalidation", () => ({
  flushFrozenResultInvalidationPostcommit: mocks.flush,
}));
vi.mock("@/server/storage", () => ({
  getFileStorage: () => ({ backend: "local", put: mocks.put }),
}));
vi.mock("@/server/storage/blobs", { spy: true });
vi.mock("@/server/mcp/auth", () => ({
  getMcpJwtSecret: () => "test-secret-test-secret-test-secret",
}));
vi.mock("@/server/db/e2e-pglite", () => ({ ensureE2ePgliteBeforeDb: vi.fn() }));
vi.mock("@/server/engine/diff-snapshots/archive", () => ({
  indexArchive: vi.fn().mockResolvedValue({ manifest: {} }),
  InvalidSnapshotError: class extends Error {},
}));
vi.mock("@/server/runtime/api-key-hash", () => ({ verifyApiKey: vi.fn().mockResolvedValue(true) }));

import { uploadArtifact, signArtifactUploadToken } from "@/server/engine/artifact-upload";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { setTestDb } from "@/server/db/client";
import { POST } from "@/app/api/runtime/diff-snapshots/route";

function fakeDb(db: AppDb, rows: object[][]) {
  let index = 0;
  const query = {
    from: () => query,
    innerJoin: () => query,
    where: () => query,
    limit: () => Promise.resolve(rows[index++]),
  };
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === "select") return () => query;
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- transparent test proxy preserves each real Drizzle member
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

beforeEach(() => {
  vi.mocked(reserveBlob).mockResolvedValue({ id: "blob", objectKey: "key" } as Awaited<
    ReturnType<typeof reserveBlob>
  >);
  vi.mocked(abandonBlob).mockImplementation(mocks.abandon);
  vi.clearAllMocks();
  mocks.put.mockImplementation(async (_key: string, stream: Readable) => {
    for await (const chunk of stream) void chunk;
    return { size: 24, sha256: "hash" };
  });
});

describe("runtime upload contention", () => {
  it("discards failed artifact-attempt effects and streams the body only once", async () => {
    const { db: realDb, pglite } = await createTestDatabase();
    try {
      const db = fakeDb(realDb, [[{ runtimeId: "runtime", projectId: "project" }]]);
      mocks.gate.mockResolvedValue(["runtime"]);
      const collectors: object[] = [];
      mocks.complete.mockImplementation(
        (_tx: object, _input: object, options: { resultInvalidationPostcommit: object[] }) => {
          collectors.push(options.resultInvalidationPostcommit);
          if (collectors.length === 1) {
            options.resultInvalidationPostcommit.push({ rolledBack: true });
            return Promise.reject(Object.assign(new Error("busy"), { code: "55P03" }));
          }
          return Promise.resolve({
            artifact: { id: "artifact", seq: 1 },
            inserted: true,
            event: { id: 1 },
            wake: mocks.wake,
          });
        },
      );
      const token = await signArtifactUploadToken("present", {
        agentId: 1,
        taskId: "task",
        title: "file",
        executionGeneration: 0,
        spawnIncarnationId: crypto.randomUUID(),
        maxBytes: 100,
      });
      const result = await uploadArtifact(
        db,
        new Request(`http://localhost/?token=${token}`, {
          method: "POST",
          body: "hello",
          headers: { "content-length": "5", "x-unc-filename": "file.txt" },
        }),
        "present",
      );
      expect(result.status).toBe(201);
      expect(collectors).toHaveLength(2);
      expect(collectors[0]).not.toBe(collectors[1]);
      expect(mocks.flush).toHaveBeenCalledExactlyOnceWith(db, []);
      expect(mocks.put).toHaveBeenCalledTimes(1);
      expect(mocks.publish).toHaveBeenCalledTimes(1);
      expect(mocks.wake).toHaveBeenCalledTimes(1);
      expect(mocks.abandon).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps exhausted snapshot lock contention a retryable HTTP 5xx", async () => {
    const { db: realDb, pglite } = await createTestDatabase();
    const db = fakeDb(realDb, [[{ apiKeyHash: "hash" }], [{ taskId: "task" }]]);
    setTestDb(db);
    mocks.gate.mockRejectedValue(Object.assign(new Error("busy"), { code: "55P03" }));
    const clock = useFakeContentionClock();
    try {
      const response = await POST(
        new Request("http://localhost/api/runtime/diff-snapshots", {
          method: "POST",
          body: "x".repeat(24),
          headers: {
            "x-unc-runtime-id": "runtime",
            "x-unc-spawn-incarnation-id": crypto.randomUUID(),
            authorization: "Bearer key",
            "x-unc-agent-id": "1",
            "x-unc-execution-generation": "0",
            "x-unc-snapshot-seq": "1",
            "content-type": "application/zip",
            "content-length": "24",
          },
        }),
      );
      // 503, not 409: the runtime permanently drops a snapshot on 409.
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        error: { code: "busy", message: "busy, try again" },
      });
      expect(mocks.gate).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      expect(mocks.put).toHaveBeenCalledTimes(1);
      expect(mocks.abandon).toHaveBeenCalledTimes(1);
    } finally {
      clock.restore();
      await destroyTestDatabase(pglite);
    }
  });
});
