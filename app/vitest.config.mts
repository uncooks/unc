import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// `forks` pool is required so that each test file runs in its own Node
// process and the module-local `vitestTestDb` slot in
// `src/server/db/client.ts` actually isolates files (see the comment there).
// `testTimeout` is generous so PGlite bootstrap + the heaviest tRPC tests
// don't trip the per-test timeout on slow CI runners — basic CRUD passes in
// well under a second locally; the budget is for the long tail.
const ci = Boolean(process.env.CI);

// Fork count. A lane on a smaller machine sets UNC_TEST_WORKERS (see maxWorkers).
const DEFAULT_WORKERS = 8;
function testWorkers(): number {
  const raw = process.env.UNC_TEST_WORKERS;
  // Source-map coverage adds memory per fork. Keep the same shard and output,
  // but leave headroom for the coverage worker and report aggregation.
  if (raw === undefined || raw === "")
    return process.env.TEST_MAP_COVERAGE_OUT ? 4 : DEFAULT_WORKERS;
  const workers = Number(raw);
  if (!Number.isInteger(workers) || workers <= 0) {
    throw new Error(`UNC_TEST_WORKERS must be a positive integer, got "${raw}".`);
  }
  return workers;
}

export default defineConfig({
  test: {
    environment: "node",
    // On CI, results also go to a junit file for the GitLab pipeline test
    // report, where the CI failure notice reads failed tests from.
    reporters: ci ? ["default", ["junit", { outputFile: "test-results/junit.xml" }]] : ["default"],
    // CI keeps the job log short: a passing test's console output is noise
    // there, and a failing test's still prints next to its failure.
    silent: ci ? "passed-only" : false,
    include: ["tests/**/*.test.ts"],
    // The real-Postgres and S3 specs run only in their own lanes, which set
    // these flags. Elsewhere each would load and skip, which is pure cost.
    exclude: [
      ...(process.env.UNC_REQUIRE_S3 === "1" ? [] : ["tests/**/*.s3.test.ts"]),
      ...(process.env.UNC_REQUIRE_POSTGRES === "1" ? [] : ["tests/**/*.postgres.test.ts"]),
    ],
    fileParallelism: true,
    // Force module-level isolation between test files so the module-local
    // `vitestTestDb` slot in `src/server/db/client.ts` stays per-file and
    // doesn't get cleared by a sibling file's `destroyTestDatabase` mid-run.
    isolate: true,
    globals: false,
    setupFiles: [
      ...(process.env.UNC_SQL_PROFILE === "1" ? ["./tests/sql-profile-setup.ts"] : []),
      "./tests/setup.ts",
    ],
    // Runs once before any worker forks. Pre-warms the bge-small model cache so
    // parallel embedding suites read a fully-written model.onnx instead of
    // racing concurrent downloads to the shared cache dir.
    globalSetup: [
      "./tests/test-run-dir-setup.ts",
      ...(process.env.UNC_SQL_PROFILE === "1" ? ["./tests/sql-profile-global-setup.ts"] : []),
      "./tests/global-setup.ts",
      "./tests/pglite-template-setup.ts",
    ],
    // CI runners are slower / more contended than dev machines: a single
    // test that builds a PGlite, pushes schema, signs up, opens WS sockets
    // and exchanges handshakes can brush against the previous 30 s ceiling
    // and time out. 60 s gives the same tests headroom without masking
    // genuinely-hung work (the suite still completes well under this).
    testTimeout: 60000,
    // Match testTimeout: createTestDatabase() (PGlite bootstrap + schema push,
    // incl. the pgvector HNSW index) runs inside beforeAll/beforeEach hooks and
    // can exceed the default 10s hook budget on contended CI runners — timing
    // out the hook and crashing the worker fork. 60s gives setup the same
    // headroom as tests without masking genuinely-hung work.
    hookTimeout: 60000,
    // Pin the pool so a future Vitest version bump can't silently shift the
    // default off `forks` and undo the per-file isolation above.
    pool: "forks",
    // Each fork boots a PGlite WASM Postgres plus the bge-small embedding
    // model, so it costs ~1 GB resident. Vitest would otherwise size the pool
    // from `availableParallelism()`, which on a hosted runtime reports the CPU
    // limit (32) and lets one `pnpm test` claim ~32 GB of a 40 GB VM — starving
    // every other agent on the box until the kernel OOM-kills something.
    // 8 forks ≈ 8 GB per run, which leaves room for concurrent agents. Vitest 4+
    // takes this as a top-level `maxWorkers`; the v3 `poolOptions.forks` shape
    // is gone from the config type and would be ignored at runtime.
    // UNC_TEST_WORKERS lowers it for a smaller machine: on a 2-vCPU, 7.7 GB
    // GitHub runner 8 forks oversubscribe the CPU fourfold and swap, and
    // tests then trip their timeouts and timing budgets.
    maxWorkers: testWorkers(),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
