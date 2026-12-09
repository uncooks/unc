import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  collectSpecs,
  laneWorkers,
  orderLaneSpecs,
  parseWorkersSetting,
  partitionSpecs,
  selectSpecs,
} from "../../scripts/postgres-concurrency-select.mjs";

describe("postgres-concurrency spec selection", () => {
  let root: string;
  let all: string[];

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pg-lane-select-"));
    for (const file of [
      "tests/concurrency/harness.postgres.test.ts",
      "tests/concurrency/lease.postgres.test.ts",
      "tests/runtime/session.postgres.test.ts",
      "tests/runtime/plain.test.ts",
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "");
    }
    all = collectSpecs(path.join(root, "tests"), root);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("discovers only *.postgres.test.ts files, sorted and cwd-relative", () => {
    expect(all).toEqual([
      path.join("tests", "concurrency", "harness.postgres.test.ts"),
      path.join("tests", "concurrency", "lease.postgres.test.ts"),
      path.join("tests", "runtime", "session.postgres.test.ts"),
    ]);
  });

  it("selects every spec without arguments, or with only --", () => {
    expect(selectSpecs(all, [], root)).toEqual(all);
    expect(selectSpecs(all, ["--"], root)).toEqual(all);
  });

  it("narrows to one file argument", () => {
    expect(selectSpecs(all, ["--", "tests/runtime/session.postgres.test.ts"], root)).toEqual([
      path.join("tests", "runtime", "session.postgres.test.ts"),
    ]);
  });

  it("narrows to a directory argument's subtree", () => {
    expect(selectSpecs(all, ["tests/concurrency/"], root)).toEqual([
      path.join("tests", "concurrency", "harness.postgres.test.ts"),
      path.join("tests", "concurrency", "lease.postgres.test.ts"),
    ]);
  });

  it("accepts absolute paths", () => {
    const abs = path.join(root, "tests", "concurrency", "lease.postgres.test.ts");
    expect(selectSpecs(all, [abs], root)).toEqual([
      path.join("tests", "concurrency", "lease.postgres.test.ts"),
    ]);
  });

  it("keeps discovery order and drops duplicates across overlapping arguments", () => {
    expect(
      selectSpecs(
        all,
        [
          "tests/runtime/session.postgres.test.ts",
          "tests/concurrency/lease.postgres.test.ts",
          "tests/concurrency",
          "tests/runtime/session.postgres.test.ts",
        ],
        root,
      ),
    ).toEqual(all);
  });

  it("does not treat a path prefix as a directory match", () => {
    expect(() => selectSpecs(all, ["tests/concurr"], root)).toThrow(
      '"tests/concurr" matches no spec',
    );
  });

  it.each([
    ["a missing path", "tests/nope.postgres.test.ts"],
    ["a non-postgres spec", "tests/runtime/plain.test.ts"],
  ])("fails on %s", (_label, arg) => {
    expect(() => selectSpecs(all, ["tests/concurrency", arg], root)).toThrow(
      `"${arg}" matches no spec`,
    );
  });

  it("fails on a flag instead of ignoring it", () => {
    expect(() => selectSpecs(all, ["-t", "lease"], root)).toThrow('unsupported argument "-t"');
  });

  it("fails on an empty discovery", () => {
    expect(() => selectSpecs([], [], root)).toThrow("empty selection");
  });
});

describe("postgres-concurrency project split", () => {
  it("isolates specs with vi.mock or vi.doMock and shares the rest, keeping order", () => {
    const sources: Record<string, string> = {
      "a.postgres.test.ts": 'vi.mock("@/server/runtime/connection", () => ({}));',
      "b.postgres.test.ts": "vi.spyOn(console, 'warn'); vi.stubEnv('X', '1');",
      "c.postgres.test.ts": "vi.doMock ('@/server/engine/background');",
      "d.postgres.test.ts": "const vim = 1; // no module mock: vi.mocked(fn)",
    };
    expect(partitionSpecs(Object.keys(sources), (spec) => sources[spec] ?? "")).toEqual({
      isolated: ["a.postgres.test.ts", "c.postgres.test.ts"],
      shared: ["b.postgres.test.ts", "d.postgres.test.ts"],
    });
  });
});

describe("postgres-concurrency worker sizing", () => {
  it("parses an explicit positive integer and treats unset as automatic", () => {
    expect(parseWorkersSetting(undefined)).toBeUndefined();
    expect(parseWorkersSetting("")).toBeUndefined();
    expect(parseWorkersSetting("3")).toBe(3);
    expect(() => parseWorkersSetting("0")).toThrow("positive integer");
    expect(() => parseWorkersSetting("two")).toThrow("positive integer");
  });

  it("lets an explicit setting win over the server and CPU limits", () => {
    expect(laneWorkers({ requested: 6, maxConnections: 100, cpus: 2 })).toBe(6);
  });

  it("sizes one worker per 100 server connections, capped by CPUs and four", () => {
    expect(laneWorkers({ requested: undefined, maxConnections: 100, cpus: 32 })).toBe(1);
    expect(laneWorkers({ requested: undefined, maxConnections: 250, cpus: 32 })).toBe(2);
    expect(laneWorkers({ requested: undefined, maxConnections: 400, cpus: 32 })).toBe(4);
    expect(laneWorkers({ requested: undefined, maxConnections: 1000, cpus: 32 })).toBe(4);
    expect(laneWorkers({ requested: undefined, maxConnections: 400, cpus: 2 })).toBe(2);
  });

  it("never drops below one worker", () => {
    expect(laneWorkers({ requested: undefined, maxConnections: 20, cpus: 1 })).toBe(1);
  });
});

describe("postgres-concurrency run order", () => {
  const specs = [
    { id: "small-fast", group: 0, size: 100, durationMs: 200 },
    { id: "isolated-slow", group: 1, size: 100, durationMs: 120_000 },
    { id: "big-new", group: 0, size: 9000, durationMs: undefined },
    { id: "isolated-new", group: 1, size: 50, durationMs: undefined },
    { id: "small-slow-scale", group: 0, size: 150, durationMs: 90_000 },
    { id: "small-new", group: 0, size: 50, durationMs: undefined },
    { id: "big-medium", group: 0, size: 8000, durationMs: 20_000 },
  ];
  const groupOf = new Map(specs.map((spec) => [spec.id, spec.group]));

  it("keeps groups contiguous, lowest first; unknown specs by size, then longest first", () => {
    expect(orderLaneSpecs(specs, undefined).map((spec) => spec.id)).toEqual([
      "big-new",
      "small-new",
      "small-slow-scale",
      "big-medium",
      "small-fast",
      "isolated-new",
      "isolated-slow",
    ]);
  });

  it("shuffles deterministically per seed within each group and keeps every spec", () => {
    const first = orderLaneSpecs(specs, 7).map((spec) => spec.id);
    expect(orderLaneSpecs(specs, 7).map((spec) => spec.id)).toEqual(first);
    expect([...first].sort()).toEqual(specs.map((spec) => spec.id).sort());
    const orders = [1, 2, 3, 4, 5].map((seed) =>
      orderLaneSpecs(specs, seed).map((spec) => spec.id),
    );
    for (const order of orders) {
      expect(order.map((id) => groupOf.get(id))).toEqual([0, 0, 0, 0, 0, 1, 1]);
    }
    expect(new Set(orders.map((order) => order.join(","))).size).toBeGreaterThan(1);
  });
});
