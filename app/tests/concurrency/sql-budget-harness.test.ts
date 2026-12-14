import { afterEach, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { must } from "../helpers/assert";
import * as postgres from "../helpers/postgres";
import * as runtimeServer from "../helpers/runtime-ws-server";
import * as dueJobs from "@/server/scheduler/due-work-jobs";
import { createSqlBudgetHarness } from "../helpers/sql-budget-harness";

// Exercise the actual registered hooks without making an intentionally failed
// beforeAll abort the regression spec itself.
const hooks = vi.hoisted(() => ({
  setup: [] as (() => Promise<void>)[],
  teardown: [] as (() => Promise<void>)[],
}));
vi.mock("vitest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vitest")>()),
  beforeAll: (run: () => Promise<void>) => hooks.setup.push(run),
  afterAll: (run: () => Promise<void>) => hooks.teardown.push(run),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  hooks.setup.length = 0;
  hooks.teardown.length = 0;
});

function lifecycle() {
  createSqlBudgetHarness({ label: "setup-failure", reportPrefix: "setup-failure" });
  return {
    setup: must(hooks.setup.at(-1), "registered setup hook"),
    teardown: must(hooks.teardown.at(-1), "registered teardown hook"),
  };
}

function partialEnvironment(
  resources: Pick<postgres.PostgresTestEnv, "pool" | "destroy">,
): postgres.PostgresTestEnv {
  const unexpected = (): never => {
    throw new Error("unexpected environment operation during partial setup");
  };
  return {
    url: "",
    database: "",
    schema: "public",
    session: unexpected,
    readCommitted: unexpected,
    waitUntilBlocked: unexpected,
    waitUntilBlockedBy: unexpected,
    assertNotBlocked: unexpected,
    retireBackends: unexpected,
    ...resources,
  };
}

it("preserves a PostgreSQL setup failure and closes its allocated administration pool", async () => {
  vi.stubEnv("UNC_TEST_POSTGRES_URL", "postgres://unc:unc@127.0.0.1:1/unc_test");
  const failure = new Error("injected PostgreSQL connection failure");
  let allocated: Pool[] = [];
  const connect = vi.spyOn(Pool.prototype, "connect").mockRejectedValue(failure);
  const create = vi.spyOn(postgres, "createPostgresTestEnv");
  const { setup, teardown } = lifecycle();
  try {
    await expect(setup()).rejects.toBe(failure);
    expect(create).toHaveBeenCalledOnce();
    allocated = connect.mock.contexts.filter((value): value is Pool => value instanceof Pool);
    expect(allocated).toHaveLength(1);
    await expect(teardown()).resolves.toBeUndefined();
  } finally {
    // Rejected creation has no env handle: the production file owner drains it.
    await postgres.closePostgresFilePools();
  }
  for (const pool of allocated) expect(pool.ended).toBe(true);
});

it("destroys an initialized environment when setup fails before the server exists", async () => {
  const pools: [Pool, Pool] = [new Pool(), new Pool()];
  const failure = new Error("injected pool setup failure");
  const destroy = vi.fn(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
  });
  const pool = vi.fn<() => Pool>(() => {
    throw failure;
  });
  pool.mockImplementationOnce(() => pools[0]);
  vi.spyOn(postgres, "createPostgresTestEnv").mockResolvedValue(
    partialEnvironment({ pool, destroy }),
  );
  const { setup, teardown } = lifecycle();
  try {
    await expect(setup()).rejects.toBe(failure);
    await expect(teardown()).resolves.toBeUndefined();
    expect(destroy).toHaveBeenCalledOnce();
    for (const allocated of pools) expect(allocated.ended).toBe(true);
  } finally {
    if (!pools[0].ended) await destroy();
  }
});

it("destroys the environment even when an initialized server fails to close", async () => {
  const pools: [Pool, Pool] = [new Pool(), new Pool()];
  const destroy = vi.fn(async () => {
    await Promise.all(pools.map((pool) => pool.end()));
  });
  let nextPool = 0;
  vi.spyOn(postgres, "createPostgresTestEnv").mockResolvedValue(
    partialEnvironment({
      pool: () => must(pools[nextPool++], "allocated pool"),
      destroy,
    }),
  );
  const setupFailure = new Error("injected job registration failure");
  const closeFailure = new Error("injected server close failure");
  const close = vi.fn(() => Promise.reject(closeFailure));
  vi.spyOn(runtimeServer, "startRuntimeWsTestServer").mockResolvedValue({
    port: 0,
    idle: () => Promise.resolve(),
    settle: () => Promise.resolve(),
    close,
  });
  vi.spyOn(dueJobs, "registerSchedulerDueWorkJobs").mockImplementation(() => {
    throw setupFailure;
  });
  const { setup, teardown } = lifecycle();
  try {
    await expect(setup()).rejects.toBe(setupFailure);
    await expect(teardown()).rejects.toBe(closeFailure);
    expect(close).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    for (const pool of pools) expect(pool.ended).toBe(true);
  } finally {
    if (!pools[0].ended) await destroy();
  }
});
