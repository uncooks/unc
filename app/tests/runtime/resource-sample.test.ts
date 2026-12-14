import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { decodeRuntimeResourceSample } from "@/server/runtime/resource-sample";
import { refreshRuntimeConnectionLease } from "@/server/runtime/connection-lease";
import { withRuntimeReadiness } from "../helpers/runtime-readiness";

const UNAVAILABLE = BigInt("18446744073709551615");
const SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const OLD = new Date("2020-01-01T00:00:00Z");
const OLD_SAMPLE = new Date("2019-01-01T00:00:00Z");
const STORED = {
  memUsedBytes: 11,
  memAvailableBytes: 22,
  diskUsedBytes: 33,
  diskAvailableBytes: 44,
};

function payload(values: readonly (number | bigint)[] = [101, 202, 303, 404]): Buffer {
  const bytes = Buffer.alloc(42);
  bytes[0] = 2;
  bytes.writeUInt32BE(7, 33);
  bytes.writeUInt32BE(100, 37);
  values.forEach((value, i) => bytes.writeBigUInt64BE(BigInt(value), 1 + i * 8));
  return bytes;
}
const unknown = payload();
unknown[0] = 3;
const invalid = [
  { name: "empty", bytes: Buffer.alloc(0) },
  { name: "garbage", bytes: Buffer.from("garbage") },
  { name: "unknown version", bytes: unknown },
  { name: "short", bytes: payload().subarray(0, 32) },
  { name: "long", bytes: Buffer.concat([payload(), Buffer.alloc(1)]) },
  ...[0, 1, 2, 3].map((index) => ({
    name: `unsafe field ${String(index)}`,
    bytes: payload([0, 0, 0, 0].map((n, i) => (i === index ? SAFE + BigInt(1) : BigInt(n)))),
  })),
];

describe("resource ping decoding", () => {
  it("decodes BE fields including zero, max safe integer and unavailable", () => {
    expect(decodeRuntimeResourceSample(payload([0, SAFE, UNAVAILABLE, 700]))).toEqual({
      redactionNeedleCount: 7,
      redactionNeedleBytes: 100,
      redactionFull: false,
      memUsedBytes: 0,
      memAvailableBytes: Number.MAX_SAFE_INTEGER,
      diskUsedBytes: null,
      diskAvailableBytes: 700,
    });
  });
  it.each(invalid)("rejects $name without a partial sample", ({ bytes }) => {
    expect(decodeRuntimeResourceSample(bytes)).toBeUndefined();
  });
});

describe("resource ping lease persistence over the runtime socket", () => {
  it.each([
    {
      name: "complete",
      bytes: payload(),
      expected: {
        memUsedBytes: 101,
        memAvailableBytes: 202,
        diskUsedBytes: 303,
        diskAvailableBytes: 404,
      },
    },
    {
      name: "mixed unavailable",
      bytes: payload([UNAVAILABLE, 0, 303, UNAVAILABLE]),
      expected: {
        memUsedBytes: null,
        memAvailableBytes: 0,
        diskUsedBytes: 303,
        diskAvailableBytes: null,
      },
    },
    {
      name: "all unavailable",
      bytes: payload([UNAVAILABLE, UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]),
      expected: {
        memUsedBytes: null,
        memAvailableBytes: null,
        diskUsedBytes: null,
        diskAvailableBytes: null,
      },
    },
  ])("stores $name fields and the DB sample time with the lease", async ({ bytes, expected }) => {
    await withRuntimeReadiness(async ({ db, queries, runtimeId, ping }) => {
      await db
        .update(runtimes)
        .set({ ...STORED, resourcesSampledAt: OLD_SAMPLE, connectionLeaseAt: OLD })
        .where(eq(runtimes.id, runtimeId));
      queries.length = 0;
      await ping(bytes);
      const updates = queries.filter((query) => /^update "runtimes" /i.test(query.sql));
      expect(updates).toHaveLength(1);
      expect(updates[0]?.sql).toContain('"active_connection_id"');
      expect(updates[0]?.sql).toContain('"active_connection_seq"');
      const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(row).toMatchObject(expected);
      expect(row?.connectionLeaseAt?.getTime()).toBeGreaterThan(OLD.getTime());
      expect(row?.resourcesSampledAt).toEqual(row?.connectionLeaseAt);
    });
  });

  it.each(invalid)(
    "refreshes the lease for $name while retaining the sample",
    async ({ bytes }) => {
      await withRuntimeReadiness(async ({ db, queries, runtimeId, ping }) => {
        await db
          .update(runtimes)
          .set({ ...STORED, resourcesSampledAt: OLD_SAMPLE, connectionLeaseAt: OLD })
          .where(eq(runtimes.id, runtimeId));
        queries.length = 0;
        await ping(bytes);
        const updates = queries.filter((query) => /^update "runtimes" /i.test(query.sql));
        expect(updates).toHaveLength(1);
        expect(updates[0]?.sql).toContain('"active_connection_id"');
        expect(updates[0]?.sql).toContain('"active_connection_seq"');
        const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
        expect(row).toMatchObject({ ...STORED, resourcesSampledAt: OLD_SAMPLE });
        expect(row?.connectionLeaseAt?.getTime()).toBeGreaterThan(OLD.getTime());
      });
    },
  );

  it.each(["connection id", "connection sequence"])(
    "fences a superseded %s before lease or resources change",
    async (field) => {
      await withRuntimeReadiness(
        async ({ db, runtimeId, activeConnectionSeq, connectionId, ping }) => {
          await db
            .update(runtimes)
            .set({
              ...STORED,
              resourcesSampledAt: OLD_SAMPLE,
              connectionLeaseAt: OLD,
              ...(field === "connection id"
                ? { activeConnectionId: crypto.randomUUID() }
                : { activeConnectionSeq: activeConnectionSeq + 1 }),
            })
            .where(eq(runtimes.id, runtimeId));
          await ping(payload());
          expect(
            await refreshRuntimeConnectionLease(
              db,
              runtimeId,
              connectionId,
              activeConnectionSeq,
              decodeRuntimeResourceSample(payload()),
            ),
          ).toBe(false);
          const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
          expect(row).toMatchObject({
            ...STORED,
            resourcesSampledAt: OLD_SAMPLE,
            connectionLeaseAt: OLD,
          });
        },
      );
    },
  );
});
