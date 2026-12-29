import { describe, expect, it, vi } from "vitest";
import { RuntimeUsageStore, mergeRuntimeUsage } from "@/lib/runtime-usage-store";
import { latestUsageCapturedAt } from "@/components/runtime-usage-indicator";
import { parseUserSignalJson } from "./helpers/user-signals";
import type { RuntimeUsageSnapshot } from "@/server/db/json-types";

function snapshot(hour: number, pct = hour): RuntimeUsageSnapshot {
  return {
    capturedAt: `2026-09-14T${String(hour)}:00:00Z`,
    fiveHour: { utilizationPct: pct, resetsAt: null },
    sevenDay: null,
    sevenDaySonnet: null,
  };
}

describe("runtime usage high-water", () => {
  for (const adapter of ["claude", "codex"] as const) {
    it(`${adapter} retains a newer task A seed when task B mounts with an older seed`, () => {
      const store = new RuntimeUsageStore();
      store.apply("runtime", { [adapter]: snapshot(12) });
      const unmountA = store.subscribe("runtime", vi.fn());
      // Sidebar seed ingestion runs even with task A's tooltip closed.
      store.apply("runtime", { [adapter]: snapshot(13) });
      unmountA();
      const unmountB = store.subscribe("runtime", vi.fn());
      store.apply("runtime", { [adapter]: snapshot(11) });
      expect(store.get("runtime")?.[adapter]).toEqual(snapshot(13));
      expect(
        mergeRuntimeUsage(store.get("runtime"), { [adapter]: snapshot(11) })?.[adapter],
      ).toEqual(snapshot(13));
      store.apply("runtime", { [adapter]: snapshot(12) });
      expect(store.get("runtime")?.[adapter]).toEqual(snapshot(13));
      unmountB();
    });
  }

  it("isolates runtimes and adapters, suppresses obsolete notifications, and accepts null windows", () => {
    const store = new RuntimeUsageStore();
    const listener = vi.fn();
    store.subscribe("A", listener);
    store.apply("A", { claude: snapshot(12) });
    const first = store.get("A");
    store.apply("A", { claude: snapshot(11) });
    store.apply("A", { claude: snapshot(12, 99) });
    store.apply("A", null);
    store.apply("A", undefined);
    expect(store.get("A")).toBe(first);
    store.apply("B", { claude: snapshot(13) });
    expect(listener).toHaveBeenCalledTimes(1);
    store.apply("A", { codex: snapshot(11) });
    expect(store.get("A")).toEqual({ claude: snapshot(12), codex: snapshot(11) });
    const cleared = { ...snapshot(13), fiveHour: null };
    store.apply("A", { claude: cleared });
    expect(store.get("A")).toEqual({ claude: cleared, codex: snapshot(11) });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("starts from HTTP data without mutating it or writing during a pure read", () => {
    const store = new RuntimeUsageStore();
    const seed = { claude: snapshot(12) };
    expect(mergeRuntimeUsage(store.get("A"), seed)).toEqual(seed);
    expect(store.get("A")).toBeUndefined();
    store.apply("A", seed);
    expect(seed).toEqual({ claude: snapshot(12) });
    expect(new RuntimeUsageStore().get("A")).toBeUndefined();
  });

  it("parses usage frames and rejects malformed adapter or snapshot data", () => {
    const frame = {
      type: "runtimeUsageChanged",
      runtimeId: "A",
      adapter: "codex",
      snapshot: snapshot(12),
    };
    expect(parseUserSignalJson(JSON.stringify(frame))).toEqual(frame);
    expect(parseUserSignalJson(JSON.stringify({ ...frame, adapter: "unknown" }))).toBeNull();
    expect(
      parseUserSignalJson(JSON.stringify({ ...frame, snapshot: { capturedAt: "bad" } })),
    ).toBeNull();
  });
});

describe("runtime usage last check", () => {
  it("dates the shown rows by the latest capture among adapters that drew one", () => {
    expect(latestUsageCapturedAt({ claude: snapshot(10), codex: snapshot(12) })).toEqual(
      new Date("2026-09-14T12:00:00Z"),
    );
    expect(latestUsageCapturedAt({ claude: snapshot(13), codex: snapshot(12) })).toEqual(
      new Date("2026-09-14T13:00:00Z"),
    );
  });

  it("ignores an adapter whose snapshot draws no row", () => {
    const empty: RuntimeUsageSnapshot = { ...snapshot(15), fiveHour: null };
    expect(latestUsageCapturedAt({ claude: snapshot(10), codex: empty })).toEqual(
      new Date("2026-09-14T10:00:00Z"),
    );
    expect(latestUsageCapturedAt({ codex: empty })).toBeNull();
    expect(latestUsageCapturedAt(null)).toBeNull();
  });

  it("counts Claude's Sonnet-only week as a row", () => {
    const sonnet: RuntimeUsageSnapshot = {
      ...snapshot(14),
      fiveHour: null,
      sevenDaySonnet: { utilizationPct: 3, resetsAt: null },
    };
    expect(latestUsageCapturedAt({ claude: sonnet })).toEqual(new Date("2026-09-14T14:00:00Z"));
  });
});
