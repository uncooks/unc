import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";

interface Workflow {
  jobs?: Record<
    string,
    {
      needs?: string | string[];
      if?: string;
      container?: string | { image?: string };
      strategy?: {
        "fail-fast"?: boolean;
        matrix?: { shard?: number[]; image?: string[]; arch?: string[] };
      };
      env?: Record<string, string>;
      services?: Record<string, { image?: string; options?: string; ports?: string[] }>;
      steps?: { run?: string; uses?: string; with?: Record<string, string> }[];
    }
  >;
}

async function loadWorkflow(): Promise<Workflow> {
  const raw = await readFile(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  return parseYaml(raw) as Workflow;
}

/** Every job a tagged release image must be gated behind. */
const REQUIRED_TEST_JOBS = [
  "check-app",
  "test-app-unit",
  "test-app-postgres-concurrency",
  "test-app-s3",
  "test-runtime",
];

describe("Playwright CI gate", () => {
  it("installs Chromium and runs the complete browser suite across every shard", async () => {
    const workflow = await loadWorkflow();
    const e2e = workflow.jobs?.["test-app-e2e"];
    expect(e2e, "test-app-e2e job must exist").toBeDefined();
    const commands = e2e?.steps?.flatMap((step) => (step.run == null ? [] : [step.run])) ?? [];
    expect(commands).toContain("pnpm exec playwright install chromium --with-deps");
    // Every shard index runs, and one failing shard does not cancel the others.
    expect(e2e?.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(e2e?.strategy?.["fail-fast"]).toBe(false);
    expect(commands).toContain("pnpm test:e2e --shard=${{ matrix.shard }}/4");
  });

  // Both browser lanes run on a real pgvector server, on a database the harness
  // recreates and migrates per server start. The containerized job reaches the
  // service by its hostname; the runner job reaches it through the published port.
  it.each([
    ["test-app-e2e", "postgres://unc:unc@postgres:5432/unc_test"],
    ["test-app-e2e-runtime", "postgres://unc:unc@127.0.0.1:5432/unc_test"],
  ])("runs %s on a pinned real-Postgres service with several workers", async (jobName, url) => {
    const workflow = await loadWorkflow();
    const job = workflow.jobs?.[jobName];
    const service = job?.services?.postgres;
    expect(service?.image).toBe("pgvector/pgvector:pg18");
    expect(service?.options ?? "").toContain("--health-cmd");
    expect(service?.ports ?? []).toContain("5432:5432");
    expect(job?.env?.E2E_DB).toBe("postgres");
    expect(job?.env?.E2E_POSTGRES_URL).toBe(url);
    expect(Number(job?.env?.E2E_WORKERS)).toBeGreaterThan(1);
  });

  // The visual baselines are recorded on Debian bookworm (agent hosts and
  // Dockerfile.runtime); Ubuntu's fonts and FreeType render other pixels.
  it("renders the screenshot specs in Debian bookworm with the image's Node", async () => {
    const workflow = await loadWorkflow();
    const e2e = workflow.jobs?.["test-app-e2e"];
    expect(e2e?.container).toBe("node:26-bookworm");
    const uses = e2e?.steps?.flatMap((step) => (step.uses == null ? [] : [step.uses])) ?? [];
    expect(uses.some((action) => action.startsWith("actions/setup-node@"))).toBe(false);
    // The container has no docker CLI: the service is tuned over the network and
    // the settings apply on a configuration reload.
    const tune = e2e?.steps?.find((step) => step.run?.includes("ALTER SYSTEM") === true)?.run;
    expect(tune).toContain("apt-get install -y --no-install-recommends postgresql-client");
    for (const setting of ["fsync", "synchronous_commit", "full_page_writes"]) {
      expect(tune).toContain(
        `psql "$E2E_POSTGRES_URL" -v ON_ERROR_STOP=1 -c "ALTER SYSTEM SET ${setting} = off"`,
      );
    }
    expect(tune).toContain(
      'psql "$E2E_POSTGRES_URL" -v ON_ERROR_STOP=1 -c "SELECT pg_reload_conf()"',
    );
    expect(tune).not.toContain("docker");

    // The runtime lane runs the debug binary built on the Ubuntu runner.
    expect(workflow.jobs?.["test-app-e2e-runtime"]?.container).toBeUndefined();
  });

  it("builds both release images for both architectures behind every test gate", async () => {
    const workflow = await loadWorkflow();
    const build = workflow.jobs?.["build-image"];
    expect(build, "build-image must exist").toBeDefined();
    expect(build?.needs).toEqual(REQUIRED_TEST_JOBS);
    expect(build?.strategy?.matrix?.image).toEqual(["app", "runtime"]);
    expect(build?.strategy?.matrix?.arch).toEqual(["amd64", "arm64"]);
    // Only a tag publishes. Skipped test jobs are allowed, but a failed or
    // cancelled dependency must block the manifest.
    const manifest = workflow.jobs?.["build-manifest"];
    expect(manifest?.needs).toEqual(["build-image"]);
    expect(manifest?.if).toBe(
      "${{ !cancelled() && !failure() && startsWith(github.ref, 'refs/tags/v') }}",
    );
  });
});

/**
 * The real-Postgres lane is the ONLY place a concurrency claim can be proven —
 * PGlite is one backend behind one connection, so `FOR UPDATE` never blocks and
 * `SKIP LOCKED` never skips there. Pin the job's shape so
 * the lane cannot be quietly weakened into a no-op: an unpinned image could lose
 * pgvector, a missing health check would race the first connection, and a
 * missing `UNC_TEST_POSTGRES_URL` would make every spec's `describePostgres`
 * throw (by design) rather than silently skip.
 */
describe("real-Postgres concurrency CI gate", () => {
  it("runs the lane against a pinned pgvector service with a health check", async () => {
    const workflow = await loadWorkflow();
    const job = workflow.jobs?.["test-app-postgres-concurrency"];
    expect(job, "test-app-postgres-concurrency job must exist").toBeDefined();

    const service = job?.services?.postgres;
    expect(service, "the job must run a postgres service container").toBeDefined();
    // Pinned, and pgvector — the app schema declares vector columns/HNSW indexes.
    expect(service?.image).toBe("pgvector/pgvector:pg18");
    expect(service?.image).not.toContain(":latest");
    expect(service?.options ?? "").toContain("--health-cmd");
    expect(service?.options ?? "").toContain("--health-interval");
    expect(service?.ports ?? []).toContain("5432:5432");

    expect(job?.env?.UNC_TEST_POSTGRES_URL).toBe("postgres://unc:unc@127.0.0.1:5432/unc_test");

    const commands = job?.steps?.flatMap((step) => (step.run == null ? [] : [step.run])) ?? [];
    expect(commands).toContain("pnpm test:postgres-concurrency");
  });

  it("tunes the service for four workers and throwaway durability before the lane", async () => {
    const workflow = await loadWorkflow();
    const steps = workflow.jobs?.["test-app-postgres-concurrency"]?.steps ?? [];
    const tuneIndex = steps.findIndex((step) => step.run?.includes("ALTER SYSTEM") === true);
    const laneIndex = steps.findIndex((step) => step.run === "pnpm test:postgres-concurrency");
    expect(tuneIndex, "the job must tune the service with ALTER SYSTEM").toBeGreaterThan(-1);
    expect(tuneIndex).toBeLessThan(laneIndex);

    const tune = steps[tuneIndex]?.run ?? "";
    // The lane sizes itself to one worker per 100 connections, up to four.
    expect(tune).toContain("ALTER SYSTEM SET max_connections = 400");
    expect(tune).toContain("ALTER SYSTEM SET fsync = off");
    expect(tune).toContain("ALTER SYSTEM SET synchronous_commit = off");
    expect(tune).toContain("ALTER SYSTEM SET full_page_writes = off");
    // max_connections only takes effect after a restart.
    expect(tune).toContain('docker restart "${{ job.services.postgres.id }}"');
  });

  it("runs the specs through the split isolated/shared Vitest config", async () => {
    const runner = await readFile(
      new URL("../../scripts/postgres-concurrency.mjs", import.meta.url),
      "utf8",
    );
    expect(runner).toContain('const VITEST_CONFIG = "vitest.postgres.config.mts"');
    expect(runner).toContain("`--config=${VITEST_CONFIG}`");

    // The lane orders specs by their last recorded duration; CI keeps it warm.
    const workflow = await loadWorkflow();
    const steps = workflow.jobs?.["test-app-postgres-concurrency"]?.steps ?? [];
    const cacheIndex = steps.findIndex(
      (step) =>
        step.uses?.startsWith("actions/cache@") === true &&
        step.with?.path === "app/node_modules/.vite/vitest",
    );
    const laneIndex = steps.findIndex((step) => step.run === "pnpm test:postgres-concurrency");
    expect(cacheIndex, "the job must restore Vitest's results cache").toBeGreaterThan(-1);
    expect(cacheIndex).toBeLessThan(laneIndex);
  });

  it("runs the large due-work planner corpus after the parallel PostgreSQL projects", async () => {
    const config = await readFile(
      new URL("../../vitest.postgres.config.mts", import.meta.url),
      "utf8",
    );
    // A second file could run concurrently under the runner's worker policy.
    const serialSpecs = /const serialSpecs = (\[[^\]]*\]);/.exec(config)?.[1];
    expect(serialSpecs).toBe('["tests/concurrency/due-work-performance.postgres.test.ts"]');
    expect(/const exclusiveSpecs = (\[[^\]]*\]);/.exec(config)?.[1]).toBe(
      "[...runtimeScaleSpecs, ...serialSpecs, ...pauseScaleSpecs]",
    );
    expect(config).toContain("!exclusiveSpecs.includes(spec)");
    const serialProject = /name: "postgres-serial",([\s\S]*?)\n        },/.exec(config)?.[1];
    expect(serialProject).toBeDefined();
    expect(serialProject).toContain("include: serialSpecs");
    expect(serialProject).toContain("setupFiles");
    expect(serialProject).toContain("isolate: true");
    expect(serialProject).toContain("sequence: { groupOrder: 2 }");
    expect(/const runtimeScaleSpecs = (\[[^\]]*\]);/.exec(config)?.[1]).toBe(
      '["tests/concurrency/runtime-hot-paths.postgres.test.ts"]',
    );
    const scaleProject = /name: "postgres-runtime-scale",([\s\S]*?)\n        },/.exec(config)?.[1];
    expect(scaleProject).toContain("include: runtimeScaleSpecs");
    expect(scaleProject).toContain("isolate: true");
    expect(scaleProject).toContain("sequence: { groupOrder: 1 }");
    expect(/const pauseScaleSpecs = (\[[^\]]*\]);/.exec(config)?.[1]).toBe(
      '["tests/concurrency/task-pause.postgres.test.ts"]',
    );
    const pauseProject = /name: "postgres-pause-scale",([\s\S]*?)\n        },/.exec(config)?.[1];
    expect(pauseProject).toContain("include: pauseScaleSpecs");
    expect(pauseProject).toContain("isolate: true");
    expect(pauseProject).toContain("sequence: { groupOrder: 3 }");
    // Keep duration-cache and shuffle ordering in the common sequencer.
    expect(config).toMatch(/spec.project.name === "postgres-serial"\s*\? 3/);
    expect(config).toMatch(/spec.project.name === "postgres-pause-scale"\s*\? 4/);
    expect(config).toContain("orderLaneSpecs(entries, seed)");
  });

  it("migrates the service database before starting the specs", async () => {
    const runner = await readFile(
      new URL("../../scripts/postgres-concurrency.mjs", import.meta.url),
      "utf8",
    );
    const migration = runner.indexOf('["db:migrate"]');
    const specs = runner.indexOf('["vitest", "run", ...specs]');

    expect(migration, "the checked-in lane must invoke pnpm db:migrate").toBeGreaterThan(-1);
    expect(runner).toContain("DATABASE_URL: url");
    expect(specs, "the checked-in lane must invoke Vitest").toBeGreaterThan(migration);
  });

  it("is one of the gates a tagged release image waits on", () => {
    expect(REQUIRED_TEST_JOBS).toContain("test-app-postgres-concurrency");
  });
});

describe("real-S3 CI gate", () => {
  it("runs the S3 lane and gates both release images", async () => {
    const workflow = await loadWorkflow();
    const job = workflow.jobs?.["test-app-s3"];
    expect(job, "test-app-s3 job must exist").toBeDefined();

    const commands = job?.steps?.flatMap((step) => (step.run == null ? [] : [step.run])) ?? [];
    expect(commands).toContain("pnpm test:s3");
    expect(workflow.jobs?.["build-image"]?.needs, "build-image must wait for S3 tests").toContain(
      "test-app-s3",
    );
  });
});
