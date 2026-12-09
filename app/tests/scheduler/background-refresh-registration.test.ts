import { afterEach, describe, expect, it, vi } from "vitest";
import { backgroundRefreshDueWorkEnabled } from "@/server/scheduler/due-work-jobs";

afterEach(() => vi.unstubAllEnvs());

describe.each([
  { lane: "provider merge repair", disableEnvVar: undefined },
  { lane: "CI reconcile", disableEnvVar: "CI_RECONCILE_DISABLED" },
  { lane: "memory graph refresh", disableEnvVar: "MEMORY_GRAPH_SWEEPER_DISABLED" },
])("$lane registration gate", ({ disableEnvVar }) => {
  it("defaults to gated and does not treat retention opt-in as background opt-in", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("CI_RECONCILE_DISABLED", undefined);
    vi.stubEnv("MEMORY_GRAPH_SWEEPER_DISABLED", undefined);
    expect(backgroundRefreshDueWorkEnabled(undefined, disableEnvVar)).toBe(false);
    expect(backgroundRefreshDueWorkEnabled({ includeRetention: true }, disableEnvVar)).toBe(false);
  });

  it.each([
    { name: "production", nodeEnv: "production", e2eDb: undefined, optIn: false, enabled: true },
    { name: "test", nodeEnv: "test", e2eDb: undefined, optIn: false, enabled: false },
    { name: "Postgres", nodeEnv: "production", e2eDb: "postgres", optIn: false, enabled: false },
    {
      name: "Postgres opt-in",
      nodeEnv: "production",
      e2eDb: "postgres",
      optIn: true,
      enabled: true,
    },
    { name: "PGlite", nodeEnv: "production", e2eDb: "pglite", optIn: false, enabled: false },
    { name: "test opt-in", nodeEnv: "test", e2eDb: undefined, optIn: true, enabled: true },
    { name: "PGlite opt-in", nodeEnv: "production", e2eDb: "pglite", optIn: true, enabled: true },
    { name: "both gates", nodeEnv: "test", e2eDb: "pglite", optIn: false, enabled: false },
    { name: "both gates opt-in", nodeEnv: "test", e2eDb: "pglite", optIn: true, enabled: true },
  ])("$name", ({ nodeEnv, e2eDb, optIn, enabled }) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("E2E_DB", e2eDb);
    vi.stubEnv("CI_RECONCILE_DISABLED", undefined);
    vi.stubEnv("MEMORY_GRAPH_SWEEPER_DISABLED", undefined);
    expect(
      backgroundRefreshDueWorkEnabled({ includeBackgroundRefresh: optIn }, disableEnvVar),
    ).toBe(enabled);
  });

  it("keeps the other lane's kill switch independent", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("E2E_DB", undefined);
    vi.stubEnv(
      "CI_RECONCILE_DISABLED",
      disableEnvVar === "CI_RECONCILE_DISABLED" ? "false" : "true",
    );
    vi.stubEnv(
      "MEMORY_GRAPH_SWEEPER_DISABLED",
      disableEnvVar === "MEMORY_GRAPH_SWEEPER_DISABLED" ? "false" : "true",
    );
    expect(backgroundRefreshDueWorkEnabled({}, disableEnvVar)).toBe(true);
  });

  if (disableEnvVar) {
    it.each([false, true])("kill switch wins with opt-in %s", (optIn) => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("E2E_DB", "pglite");
      vi.stubEnv(disableEnvVar, "true");
      expect(
        backgroundRefreshDueWorkEnabled({ includeBackgroundRefresh: optIn }, disableEnvVar),
      ).toBe(false);
    });

    it.each(["false", "1", "TRUE", undefined])("kill switch value %s allows opt-in", (value) => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("E2E_DB", "pglite");
      vi.stubEnv(disableEnvVar, value);
      expect(
        backgroundRefreshDueWorkEnabled({ includeBackgroundRefresh: true }, disableEnvVar),
      ).toBe(true);
    });

    it("kill switch disables production without opt-in", () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("E2E_DB", undefined);
      vi.stubEnv(disableEnvVar, "true");
      expect(backgroundRefreshDueWorkEnabled({}, disableEnvVar)).toBe(false);
    });
  }
});
