import type { Pool, PoolClient } from "pg";

const expectationKey = Symbol.for("unc.postgres.expected-evictions.v1");
type ExpectationPool = Pool & { [expectationKey]?: (code: string, count: number) => void };

/** Declare an exact, local SQL-error eviction budget before an intentional error probe. */
export function expectPostgresPoolEvictions(pool: Pool, code: string, count: number): void {
  const declare = (pool as ExpectationPool)[expectationKey];
  if (!declare) throw new Error("PostgreSQL pool ownership must be tracked before expectations");
  declare(code, count);
}

/** Physical startup accounting; query/check-out instrumentation is independent. */
export function trackOwnedPostgresPool(pool: Pool, category: string) {
  let opens = 0;
  let live = 0;
  let peak = 0;
  let active = 0;
  let closingExpected = 0;
  const retiring = new WeakSet<PoolClient>();
  let evictions = 0;
  let unexplained = 0;
  const errors = new WeakSet<PoolClient>();
  const unexpected = new WeakSet<PoolClient>();
  const expectedRemaining: Record<string, number> = {};
  let unexpectedErrors = 0;
  (pool as ExpectationPool)[expectationKey] = (code, count) => {
    if (!/^[0-9A-Z]{5}$/.test(code) || !Number.isSafeInteger(count) || count < 1)
      throw new Error("Expected eviction requires a SQLSTATE and a positive finite count");
    const total = (expectedRemaining[code] ?? 0) + count;
    if (!Number.isSafeInteger(total))
      throw new Error("Expected eviction budget exceeds finite count limit");
    expectedRemaining[code] = total;
  };
  const reasons: Record<string, number> = {};
  pool.on("release", (error: Error | boolean | undefined, client: PoolClient) => {
    if (!error) return;
    // pg-pool retires an errored client immediately, but emits remove after socket end.
    active--;
    retiring.add(client);
    const code =
      typeof error === "object" ? (Reflect.get(error, "code") as string | undefined) : undefined;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      reasons[code] = (reasons[code] ?? 0) + 1;
      const remaining = expectedRemaining[code] ?? 0;
      if (remaining > 0) {
        expectedRemaining[code] = remaining - 1;
        errors.add(client);
        closingExpected++;
        return;
      }
    }
    unexpectedErrors++;
    unexpected.add(client);
  });
  pool.on("connect", () => {
    opens++;
    live++;
    peak = Math.max(peak, ++active);
  });
  pool.on("remove", (client: PoolClient) => {
    live--;
    if (!retiring.has(client)) active--;
    if (errors.has(client)) {
      evictions++;
      closingExpected--;
    } else if (unexpected.has(client) || !pool.ending) unexplained++;
    retiring.delete(client);
    errors.delete(client);
    unexpected.delete(client);
  });
  const snapshot = () => ({
    category,
    opens,
    live,
    active,
    peak,
    closingExpected,
    evictions,
    unexplained,
    reasons,
    expectedRemaining,
    unexpectedErrors,
  });
  return {
    snapshot,
    assert: () => {
      const max = pool.options.max;
      if (
        unexpectedErrors ||
        Object.values(expectedRemaining).some((count) => count > 0) ||
        unexplained ||
        peak > max ||
        opens > max + evictions + closingExpected
      )
        throw new Error(`PostgreSQL owned pool invariant: ${JSON.stringify(snapshot())}`);
    },
  };
}

/** Admission precedes pg-pool checkout; slow operations cannot exhaust its checkout deadline. */
export class PostgresAdminQueue {
  private tail: Promise<void> = Promise.resolve();
  private closing = false;
  private pending = 0;
  private waitMs = 0;
  private retries = 0;

  constructor(
    readonly pool: { connect(): Promise<PoolClient> },
    private readonly closePool: () => Promise<void>,
  ) {}

  snapshot() {
    return { pending: this.pending, waitMs: this.waitMs, retries: this.retries };
  }

  retry() {
    this.retries++;
  }

  async run<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.closing) throw new Error("PostgreSQL administration is closing");
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending++;
    const start = performance.now();
    await previous;
    this.waitMs += performance.now() - start;
    try {
      const client = await this.pool.connect();
      try {
        return await operation(client);
      } finally {
        client.release();
      }
    } finally {
      this.pending--;
      release();
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.tail;
    await this.closePool();
  }
}

// The registry survives vi.resetModules; each entry retains its owning module graph.
const cleanupKey = Symbol.for("unc.postgres.file-pools.v2");
type FileCleanup = (file: string) => Promise<void>;
const cleanupGlobals = globalThis as typeof globalThis & {
  [cleanupKey]?: Map<string, Set<FileCleanup>>;
};
function fileCleanups(): Map<string, Set<FileCleanup>> {
  return (cleanupGlobals[cleanupKey] ??= new Map<string, Set<FileCleanup>>());
}
export function registerPostgresFileCleanup(cleanup: FileCleanup, file: string): void {
  const entries = fileCleanups().get(file) ?? new Set<FileCleanup>();
  entries.add(cleanup);
  fileCleanups().set(file, entries);
}
export async function closeAllPostgresFilePools(file = "direct-postgres-harness"): Promise<void> {
  const errors: Error[] = [];
  while (fileCleanups().has(file)) {
    const entries = [...(fileCleanups().get(file) ?? [])];
    fileCleanups().delete(file);
    const results = await Promise.allSettled(entries.map((close) => close(file)));
    for (const result of results)
      if (result.status === "rejected")
        errors.push(
          result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
        );
  }
  if (errors.length) throw new AggregateError(errors, "PostgreSQL file cleanup failed");
}
