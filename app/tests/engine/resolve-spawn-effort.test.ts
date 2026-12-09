/**
 * `resolveSpawnEffort` — resolves
 * the effort to actually spawn with: the stored `agentConfig.effort` if it's
 * still listed in the matched model's `efforts`, else `undefined`. Critically
 * this must NOT throw on an out-of-range effort — an invalid effort degrades
 * (dropped) rather than blocking the spawn; only adapter/model availability
 * is a hard failure, checked separately by callers.
 */
import { describe, expect, it } from "vitest";
import { resolveSpawnEffort } from "@/server/engine/lifecycle";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";

const availableAdapters: readonly RuntimeAdapterEntry[] = [
  {
    id: "claude",
    name: "Claude",
    models: [
      { id: "opus", efforts: ["low", "medium", "high"] },
      { id: "haiku", efforts: [] },
    ],
  },
];

describe("resolveSpawnEffort", () => {
  it("returns the effort when it's listed in the matched model's efforts", () => {
    expect(
      resolveSpawnEffort({ type: "claude", model: "opus", effort: "high" }, availableAdapters),
    ).toBe("high");
  });

  it("returns undefined when agentConfig has no effort at all", () => {
    expect(
      resolveSpawnEffort({ type: "claude", model: "opus" }, availableAdapters),
    ).toBeUndefined();
  });

  it("returns undefined (does not throw) when the effort is not in the model's efforts", () => {
    expect(() =>
      resolveSpawnEffort({ type: "claude", model: "opus", effort: "ultra" }, availableAdapters),
    ).not.toThrow();
    expect(
      resolveSpawnEffort({ type: "claude", model: "opus", effort: "ultra" }, availableAdapters),
    ).toBeUndefined();
  });

  it("returns undefined (does not throw) when the model has no effort setting (efforts: [])", () => {
    expect(
      resolveSpawnEffort({ type: "claude", model: "haiku", effort: "high" }, availableAdapters),
    ).toBeUndefined();
  });

  it("returns undefined (does not throw) when the adapter/model isn't present on this runtime at all", () => {
    expect(() =>
      resolveSpawnEffort(
        { type: "codex", model: "gpt-5-codex", effort: "high" },
        availableAdapters,
      ),
    ).not.toThrow();
    expect(
      resolveSpawnEffort(
        { type: "codex", model: "gpt-5-codex", effort: "high" },
        availableAdapters,
      ),
    ).toBeUndefined();
  });

  it("returns undefined against an empty availableAdapters list", () => {
    expect(
      resolveSpawnEffort({ type: "claude", model: "opus", effort: "high" }, []),
    ).toBeUndefined();
  });
});
