import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import base from "./vitest.config.mjs";
import {
  collectSpecs,
  orderLaneSpecs,
  partitionSpecs,
} from "./scripts/postgres-concurrency-select.mjs";

// The real-PostgreSQL lane (`pnpm test:postgres-concurrency`) runs through
// this config. Re-importing the server module graph for every spec file is
// most of the lane's cost, so specs that need no module mock share one graph
// per worker (`isolate: false`) for as long as that worker keeps taking
// shared files. A `vi.mock`/`vi.doMock` only holds in a fresh
// graph, so those specs keep `isolate: true`. The module split is read from
// each spec's source; resource-heavy fixtures have drained exclusive phases.
//
// Shared specs run one after another in the same worker process. The extra
// setup file restores what a spec commonly leaves behind (env, stubs, spies,
// the `setTestDb` slot); any other module state a spec mutates it must reset in
// its own hooks. `UNC_TEST_POSTGRES_SHUFFLE_SEED` shuffles the file order to
// flush out leaks.

const root = path.dirname(fileURLToPath(import.meta.url));
const specs = collectSpecs(path.join(root, "tests"), root);
// Scale fixtures get separate single-file phases; no parallel database writers.
// This planner corpus inserts 1.3M fully constrained events. Sharing the PG
// service with graph/scale writers can exhaust its setup bound. Module
// isolation alone is not a resource boundary: drain parallel projects first.
const runtimeScaleSpecs = ["tests/concurrency/runtime-hot-paths.postgres.test.ts"];
const serialSpecs = ["tests/concurrency/due-work-performance.postgres.test.ts"];
// Its planner case seeds 50k fully indexed task/event/state history rows; next to
// parallel writers that seed is CPU-starved past the case timeout.
const pauseScaleSpecs = ["tests/concurrency/task-pause.postgres.test.ts"];
const exclusiveSpecs = [...runtimeScaleSpecs, ...serialSpecs, ...pauseScaleSpecs];
const { isolated, shared } = partitionSpecs(
  specs.filter((spec) => !exclusiveSpecs.includes(spec)),
  (spec) => fs.readFileSync(path.join(root, spec), "utf8"),
);
const shuffleSeed = process.env.UNC_TEST_POSTGRES_SHUFFLE_SEED;

/**
 * Shared files, isolated files, runtime scale, due-work scale, then pause scale;
 * each group longest recorded duration first (see `orderLaneSpecs`). Shared
 * files go first because a worker drops its shared module graph as soon as the
 * next queued file is isolated, and the lane's slowest specs are shared.
 * Durations come from Vitest's results cache, keyed by project and path.
 */
class LaneSequencer extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const cache = this.ctx.cache;
    const entries = files.map((spec) => {
      const key = `${spec.project.name}:${path.relative(this.ctx.config.root, spec.moduleId)}`;
      return {
        spec,
        group:
          spec.project.name === "postgres-pause-scale"
            ? 4
            : spec.project.name === "postgres-serial"
              ? 3
              : spec.project.name === "postgres-runtime-scale"
                ? 2
                : spec.project.config.isolate
                  ? 1
                  : 0,
        size: cache.getFileStats(key)?.size ?? fs.statSync(spec.moduleId).size,
        durationMs: cache.getFileTestResults(key)?.duration,
      };
    });
    const seed = shuffleSeed === undefined ? undefined : Number(shuffleSeed);
    return Promise.resolve(orderLaneSpecs(entries, seed).map((entry) => entry.spec));
  }
}

// Each project overrides `include` with its own files: inheriting the base glob
// would pull every PGlite spec into the lane.
const { setupFiles: baseSetupFiles = [], ...common } = base.test ?? {};
const setupFiles = [
  ...(typeof baseSetupFiles === "string" ? [baseSetupFiles] : baseSetupFiles),
  "./tests/helpers/postgres-file-setup.ts",
];

export default defineConfig({
  resolve: base.resolve,
  test: {
    ...common,
    // The root runs no files itself. Left at the base glob, Vitest also runs
    // every selected spec as a root-level file, a second time.
    include: [],
    sequence: { sequencer: LaneSequencer },
    projects: [
      {
        resolve: base.resolve,
        test: {
          ...common,
          name: "postgres-runtime-scale",
          include: runtimeScaleSpecs,
          setupFiles,
          isolate: true,
          // One file per drained phase keeps scale writers exclusive even
          // when the runner supplies a multi-worker CLI override.
          sequence: { groupOrder: 1 },
        },
      },
      {
        resolve: base.resolve,
        test: {
          ...common,
          name: "postgres-serial",
          include: serialSpecs,
          setupFiles,
          isolate: true,
          // The CLI controls worker sizing. Exclusivity comes from draining
          // earlier groups first and assigning exactly one file to this final phase.
          sequence: { groupOrder: 2 },
        },
      },
      {
        resolve: base.resolve,
        test: {
          ...common,
          name: "postgres-pause-scale",
          include: pauseScaleSpecs,
          setupFiles,
          isolate: true,
          sequence: { groupOrder: 3 },
        },
      },
      {
        resolve: base.resolve,
        test: {
          ...common,
          name: "postgres-isolated",
          include: isolated,
          setupFiles,
          isolate: true,
        },
      },
      {
        resolve: base.resolve,
        test: {
          ...common,
          name: "postgres-shared",
          include: shared,
          setupFiles: [...setupFiles, "./tests/helpers/postgres-shared-setup.ts"],
          // Test-map coverage keys calls by test file, and a shared graph runs
          // each module's load-time calls for the first file that imports it
          // only. The coverage run (TEST_MAP_COVERAGE_OUT, see
          // scripts/postgres-concurrency.mjs) isolates these files too.
          isolate: Boolean(process.env.TEST_MAP_COVERAGE_OUT),
        },
      },
    ],
  },
});
