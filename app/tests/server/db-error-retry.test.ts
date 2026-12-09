import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { ExternalCauseBusyError } from "@/server/external-failure/mutation-busy";
import { describe, expect, it, vi } from "vitest";
import {
  dbCauseSuffix,
  dbErrorSummary,
  describeDbError,
  dbErrorAttributes,
  formatDbErrorCause,
  isRetryableDbError,
} from "@/server/db/error";
import {
  LOCK_TIMEOUT_CONTENTION_RETRY,
  LONG_CONTENTION_RETRY,
  LONG_LOCK_TIMEOUT_CONTENTION_RETRY,
  retryWhileBusy,
  SHARED_CONTENTION_RETRY,
  startContentionRetry,
  withDbRetry,
  withTaskTerminalLeaseRetry,
} from "@/server/db/retry";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { browserCommandContext } from "@/server/task-state/browser-command-context";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { acquireRowLocks, RowLockBusyError } from "@/server/db/row-lock-busy";
import type { AppDb } from "@/server/db/client";
import {
  classifyUnsentContention,
  isLockContention,
} from "@/server/task-state/effects/lock-contention";
import { migrationFailureMessage } from "../../scripts/db-migrate";

/** A pg `DatabaseError`-shaped object. */
function pgError(fields: Record<string, string>): Record<string, string> {
  return { name: "error", severity: "ERROR", ...fields };
}

/** A drizzle-style wrapper: `Failed query:` message, real pg error on `.cause`. */
function drizzleError(cause: object): Error {
  const e = new Error('Failed query: delete from "memory_chunks" where memory_id = $1');
  (e as Error & { cause?: object }).cause = cause;
  return e;
}

/** A monotonic test clock that the injected sleep advances. */
function fakeClock(overrunMs = 0) {
  let now = 0;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleep: vi.fn((ms: number) => {
      now += ms + overrunMs;
      return Promise.resolve();
    }),
  };
}

/** The shared policy's waits with no jitter: doubling to the cap, then clamped to the deadline. */
const SHARED_SLEEPS = [[25], [50], [100], [200], [250], [250], [250], [250], [250], [250], [125]];

describe("describeDbError", () => {
  it("extracts pg fields from a drizzle-wrapped cause", () => {
    const err = drizzleError(
      pgError({
        message: "deadlock detected",
        code: "40P01",
        detail: "Process 123 waits for ShareLock...",
        constraint: "memory_chunk_neighbors_chunk_id_fkey",
        table: "memory_chunk_neighbors",
        schema: "public",
        routine: "DeadLockReport",
      }),
    );
    expect(describeDbError(err)).toEqual({
      message: "deadlock detected",
      code: "40P01",
      detail: "Process 123 waits for ShareLock...",
      constraint: "memory_chunk_neighbors_chunk_id_fkey",
      table: "memory_chunk_neighbors",
      schema: "public",
      routine: "DeadLockReport",
    });
  });

  it("finds a pg error thrown directly (no wrapper)", () => {
    const err = pgError({ message: "fk violation", code: "23503" });
    expect(describeDbError(err)?.code).toBe("23503");
  });

  it("returns null for a plain application error", () => {
    expect(describeDbError(new Error("just business logic"))).toBeNull();
    expect(describeDbError("string error")).toBeNull();
    expect(describeDbError(null)).toBeNull();
  });

  it("recognizes a connection-style error by its code", () => {
    const err = drizzleError(pgError({ message: "connection terminated", code: "57P01" }));
    expect(describeDbError(err)?.code).toBe("57P01");
  });
});

describe("dbErrorAttributes / formatDbErrorCause", () => {
  it("emits only defined db.error.* attributes", () => {
    const attrs = dbErrorAttributes({ code: "40P01", message: "deadlock detected" });
    expect(attrs).toEqual({
      "db.error.code": "40P01",
      "db.error.message": "deadlock detected",
    });
  });

  it("returns an empty object for a null cause (safe to spread)", () => {
    expect(dbErrorAttributes(null)).toEqual({});
  });

  it("formats a one-line summary", () => {
    expect(formatDbErrorCause({ code: "23503", constraint: "fk_x", table: "t" })).toBe(
      "pg cause: code=23503; constraint=fk_x; table=t",
    );
    expect(formatDbErrorCause(null)).toBeNull();
  });
});

describe("dbCauseSuffix", () => {
  it("splices the pg cause into a console line", () => {
    const err = drizzleError(pgError({ message: "deadlock detected", code: "40P01" }));
    expect(dbCauseSuffix(err)).toBe(" — pg cause: code=40P01; message=deadlock detected");
  });

  it("stays empty for an error with no driver cause", () => {
    expect(dbCauseSuffix(new Error("task not found"))).toBe("");
    expect(dbCauseSuffix("not an error at all")).toBe("");
  });
});

describe("dbErrorSummary", () => {
  it("reports the driver message and SQLSTATE for digit and digit-letter classes", () => {
    expect(
      dbErrorSummary(drizzleError(pgError({ message: "deadlock detected", code: "40P01" }))),
    ).toBe("deadlock detected (SQLSTATE 40P01)");
    expect(
      dbErrorSummary(drizzleError(pgError({ message: "feature not supported", code: "0A000" }))),
    ).toBe("feature not supported (SQLSTATE 0A000)");
    expect(
      dbErrorSummary(drizzleError(pgError({ message: "raise exception", code: "P0001" }))),
    ).toBe("raise exception (SQLSTATE P0001)");
  });

  it("returns undefined for Node error codes and plain errors", () => {
    expect(dbErrorSummary(drizzleError(pgError({ message: "write EPIPE", code: "EPIPE" })))).toBe(
      undefined,
    );
    expect(dbErrorSummary(new Error("task not found"))).toBeUndefined();
  });

  it("appends the server hint and never reads detail or the wrapper text", () => {
    const summary = dbErrorSummary(
      drizzleError(
        pgError({
          message: 'permission denied to create extension "vector"',
          code: "42501",
          hint: "Must be superuser to create this extension.",
          detail: "Failing row contains (synthetic-secret).",
        }),
      ),
    );
    expect(summary).toBe(
      'permission denied to create extension "vector" (SQLSTATE 42501). Hint: Must be superuser to create this extension.',
    );
    expect(summary).not.toContain("synthetic-secret");
    expect(summary).not.toContain("Failed query");
  });

  it("withholds class 22 messages, which quote the offending input", () => {
    expect(
      dbErrorSummary(
        drizzleError(
          pgError({
            message: 'invalid input syntax for type integer: "synthetic-secret"',
            code: "22P02",
          }),
        ),
      ),
    ).toBe("data exception (SQLSTATE 22P02)");
  });

  it("skips a coded wrapper that carries the failed-query text", () => {
    const wrapper = Object.assign(new Error("Failed query: select $1\nparams: synthetic-secret"), {
      code: "INTERNAL_SERVER_ERROR",
      cause: drizzleError(pgError({ message: "deadlock detected", code: "40P01" })),
    });
    expect(dbErrorSummary(wrapper)).toBe("deadlock detected (SQLSTATE 40P01)");
  });
});

describe("migrationFailureMessage", () => {
  it("prints the redacted PostgreSQL summary", () => {
    expect(
      migrationFailureMessage(
        drizzleError(
          pgError({
            message: 'permission denied to create extension "vector"',
            code: "42501",
            hint: "Must be superuser to create this extension.",
          }),
        ),
      ),
    ).toBe(
      'Database migration failed: permission denied to create extension "vector" (SQLSTATE 42501). Hint: Must be superuser to create this extension.',
    );
  });

  it("prints the runner's own backfill errors verbatim", () => {
    const error = Object.assign(new Error("Secret backfill failed: projects row p column c"), {
      name: "SecretBackfillError",
    });
    expect(migrationFailureMessage(error)).toBe("Secret backfill failed: projects row p column c");
  });

  it("withholds the message of any other error, keeping name and symbolic code", () => {
    expect(migrationFailureMessage(new SyntaxError('"synthetic-secret" is not valid JSON'))).toBe(
      "Database migration failed: SyntaxError; its message is withheld because it can contain credential values.",
    );
    expect(
      migrationFailureMessage(
        Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
      ),
    ).toBe(
      "Database migration failed: Error ECONNREFUSED; its message is withheld because it can contain credential values.",
    );
    expect(
      migrationFailureMessage(Object.assign(new Error("x"), { code: "synthetic-secret" })),
    ).not.toContain("synthetic-secret");
  });

  it("describes non-Error rejections by type, never by value", () => {
    const withheld = "; its message is withheld because it can contain credential values.";
    expect(migrationFailureMessage("synthetic-secret")).toBe(
      `Database migration failed: string${withheld}`,
    );
    expect(migrationFailureMessage(null)).toBe(`Database migration failed: null${withheld}`);
    expect(migrationFailureMessage(undefined)).toBe(
      `Database migration failed: undefined${withheld}`,
    );
    expect(migrationFailureMessage({ code: "ECONNRESET", message: "synthetic-secret" })).toBe(
      `Database migration failed: object ECONNRESET${withheld}`,
    );
  });
});

describe("isRetryableDbError", () => {
  it("is true for deadlock / serialization / FK conflicts", () => {
    for (const code of ["40001", "40P01", "23503"]) {
      expect(isRetryableDbError(drizzleError(pgError({ code })))).toBe(true);
    }
  });

  it("is false for non-transient DB errors and non-DB errors", () => {
    expect(isRetryableDbError(drizzleError(pgError({ code: "23505" })))).toBe(false); // unique
    expect(isRetryableDbError(new Error("app error"))).toBe(false);
  });

  it("leaves 55P03 non-retryable unless the caller asks for it", () => {
    // A `NOWAIT` / `lock_timeout` abort means "someone else holds this row".
    // For the graph rebuild that is a normal outcome to retry; everywhere else
    // it means the statement gave up, and retrying it blindly hides that.
    const lockNotAvailable = drizzleError(pgError({ code: "55P03" }));
    expect(isRetryableDbError(lockNotAvailable)).toBe(false);
    expect(isRetryableDbError(lockNotAvailable, new Set(["55P03"]))).toBe(true);
    // Widening for one caller must not widen anything else.
    expect(isRetryableDbError(drizzleError(pgError({ code: "23505" })), new Set(["55P03"]))).toBe(
      false,
    );
  });
});

describe("acquireRowLocks", () => {
  const tx = {} as AppDb;
  const ids = ["first", "second"];
  const first = { id: "first" };
  const second = { id: "second" };
  const idOf = (row: { id: string }) => row.id;

  it("returns a full claim without an existence probe", async () => {
    const lock = vi.fn().mockResolvedValue([first, second]);
    const existing = vi.fn();
    const onLocked = vi.fn();
    await expect(
      acquireRowLocks(tx, { site: "test batch", ids, lock, idOf, existing, onLocked }),
    ).resolves.toEqual([first, second]);
    expect(lock).toHaveBeenCalledExactlyOnceWith(tx);
    expect(existing).not.toHaveBeenCalled();
    expect(onLocked.mock.calls).toEqual([[first], [second]]);
  });

  it.each([
    { label: "empty", rows: [], missing: ids },
    { label: "partial", rows: [first], missing: ["second"] },
  ])("returns the $label claim when every missing row is absent", async ({ rows, missing }) => {
    const existing = vi.fn().mockResolvedValue([]);
    const onLocked = vi.fn();
    await expect(
      acquireRowLocks(tx, {
        site: "test batch",
        ids,
        lock: () => Promise.resolve(rows),
        idOf,
        existing,
        onLocked,
      }),
    ).resolves.toEqual(rows);
    expect(existing).toHaveBeenCalledExactlyOnceWith(missing, tx);
    expect(onLocked.mock.calls).toEqual(rows.map((row) => [row]));
  });

  it("throws typed contention when a skipped row still exists", async () => {
    const existing = vi.fn().mockResolvedValue(["second"]);
    const onLocked = vi.fn();
    const claim = acquireRowLocks(tx, {
      site: "test batch",
      ids,
      lock: () => Promise.resolve([first]),
      idOf,
      existing,
      onLocked,
    });
    await expect(claim).rejects.toBeInstanceOf(RowLockBusyError);
    await expect(claim).rejects.toMatchObject({
      code: "55P03",
      site: "test batch",
      name: "RowLockBusyError",
      message: "busy, try again",
    });
    expect(existing).toHaveBeenCalledExactlyOnceWith(["second"], tx);
    expect(onLocked).not.toHaveBeenCalled();
  });

  it("classifies the typed error as contention without certifying a started send", () => {
    const error = new RowLockBusyError("test batch");
    expect(Object.keys(error)).toEqual(expect.arrayContaining(["code", "site"]));
    expect(isLockContention(error)).toBe(true);
    expect(
      classifyUnsentContention(error, {
        witness: { sendStarted: false },
        claimedDispatchedAt: null,
      }),
    ).toBe(true);
    expect(
      classifyUnsentContention(error, {
        witness: { sendStarted: true },
        claimedDispatchedAt: null,
      }),
    ).toBe(false);
  });
});

describe("withDbRetry", () => {
  const noSleep = () => Promise.resolve();

  it("retries typed row contention only with explicit 55P03 opt-in", async () => {
    const busy = new RowLockBusyError("test batch");
    const refused = vi.fn().mockRejectedValue(busy);
    await expect(withDbRetry(refused, { sleep: noSleep })).rejects.toBe(busy);
    expect(refused).toHaveBeenCalledTimes(1);

    const recovered = vi.fn().mockRejectedValueOnce(busy).mockResolvedValue("claimed");
    await expect(
      withDbRetry(recovered, { extraRetryableCodes: new Set(["55P03"]), sleep: noSleep }),
    ).resolves.toBe("claimed");
    expect(recovered).toHaveBeenCalledTimes(2);
  });

  it("retries relay-certified unsent contention only with explicit opt-in", async () => {
    const proof = new UnsentDispatchContentionError("provider dispatch fence", "55P03");
    const refused = vi.fn().mockRejectedValue(proof);
    await expect(withDbRetry(refused, { sleep: noSleep })).rejects.toBe(proof);
    expect(refused).toHaveBeenCalledTimes(1);

    const recovered = vi.fn().mockRejectedValueOnce(proof).mockResolvedValue("fresh fence");
    await expect(
      withDbRetry(recovered, { retryUnsentContention: true, sleep: noSleep }),
    ).resolves.toBe("fresh fence");
    expect(recovered).toHaveBeenCalledTimes(2);

    const busy = vi.fn().mockRejectedValue(proof);
    await expect(
      withDbRetry(busy, {
        retryUnsentContention: true,
        maxRetries: 2,
        sleep: noSleep,
      }),
    ).rejects.toBeInstanceOf(LockContentionBusyError);
    expect(busy).toHaveBeenCalledTimes(3);
  });

  it("returns the result on first success without retrying", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    await expect(withDbRetry(fn, { sleep: noSleep })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries a transient conflict and eventually succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(drizzleError(pgError({ code: "40P01" })))
      .mockRejectedValueOnce(drizzleError(pgError({ code: "40001" })))
      .mockResolvedValue("recovered");
    await expect(withDbRetry(fn, { sleep: noSleep, random: () => 0 })).resolves.toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("gives up after maxRetries and rethrows the last error", async () => {
    const conflict = drizzleError(pgError({ code: "40P01" }));
    const fn = vi.fn().mockRejectedValue(conflict);
    await expect(withDbRetry(fn, { sleep: noSleep, random: () => 0, maxRetries: 2 })).rejects.toBe(
      conflict,
    );
    expect(fn).toHaveBeenCalledTimes(3); // first + 2 retries
  });

  it("retries 55P03 only for a caller that opted in", async () => {
    const lockNotAvailable = drizzleError(pgError({ code: "55P03" }));
    const refused = vi.fn().mockRejectedValue(lockNotAvailable);
    await expect(withDbRetry(refused, { sleep: noSleep })).rejects.toBe(lockNotAvailable);
    expect(refused).toHaveBeenCalledTimes(1);

    const optedIn = vi.fn().mockRejectedValueOnce(lockNotAvailable).mockResolvedValue("rebuilt");
    await expect(
      withDbRetry(optedIn, {
        sleep: noSleep,
        random: () => 0,
        extraRetryableCodes: new Set(["55P03"]),
      }),
    ).resolves.toBe("rebuilt");
    expect(optedIn).toHaveBeenCalledTimes(2);
  });

  it("raises the typed busy error when an opted-in 55P03 outlasts the budget", async () => {
    const lockNotAvailable = drizzleError(pgError({ code: "55P03" }));
    const clock = fakeClock();
    const fn = vi.fn().mockRejectedValue(lockNotAvailable);
    const caught = await withDbRetry(fn, {
      sleep: clock.sleep,
      now: clock.now,
      random: () => 0,
      extraRetryableCodes: new Set(["55P03"]),
    }).catch((error: Error) => error);
    expect(caught).toBeInstanceOf(LockContentionBusyError);
    expect((caught as Error).message).toBe("busy, try again");
    expect((caught as Error).cause).toBe(lockNotAvailable);
    expect(describeDbError(caught)?.code).toBe("55P03");
    // The last wait lands on the deadline, so no attempt follows it.
    expect(fn).toHaveBeenCalledTimes(SHARED_SLEEPS.length);

    const capped = vi.fn().mockRejectedValue(lockNotAvailable);
    await expect(
      withDbRetry(capped, {
        sleep: noSleep,
        random: () => 0,
        maxRetries: 1,
        extraRetryableCodes: new Set(["55P03"]),
      }),
    ).rejects.toBeInstanceOf(LockContentionBusyError);
  });

  it("does not wrap an already-typed busy error from a nested opted-in retry", async () => {
    const inner = new LockContentionBusyError({
      cause: drizzleError(pgError({ code: "55P03" })),
    });
    const fn = vi.fn().mockRejectedValue(inner);
    await expect(
      withDbRetry(fn, {
        sleep: noSleep,
        random: () => 0,
        maxRetries: 2,
        extraRetryableCodes: new Set(["55P03"]),
      }),
    ).rejects.toBe(inner);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("does not retry a non-transient error", async () => {
    const appErr = new Error("business rule violated");
    const fn = vi.fn().mockRejectedValue(appErr);
    await expect(withDbRetry(fn, { sleep: noSleep })).rejects.toBe(appErr);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("retryWhileBusy", () => {
  class Busy extends Error {}
  const isBusy = (error: Error | object) => error instanceof Busy;

  it("keeps retrying fast attempts until the full elapsed budget is spent", async () => {
    const clock = fakeClock();
    const busy = new Busy();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      retryWhileBusy(run, {
        ...SHARED_CONTENTION_RETRY,
        isBusy,
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0,
      }),
    ).rejects.toBe(busy);
    expect(clock.now()).toBe(SHARED_CONTENTION_RETRY.budgetMs);
    expect(clock.sleep.mock.calls).toEqual(SHARED_SLEEPS);
    expect(run).toHaveBeenCalledTimes(11);
  });

  it("starts no retry after a slow attempt ends past the deadline", async () => {
    const clock = fakeClock();
    const busy = new Busy();
    const run = vi.fn(() => {
      clock.advance(2_100);
      return Promise.reject(busy);
    });
    await expect(
      retryWhileBusy(run, { budgetMs: 2_000, isBusy, sleep: clock.sleep, now: clock.now }),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it("charges slow attempts to the budget", async () => {
    const clock = fakeClock();
    const busy = new Busy();
    const run = vi.fn(() => {
      clock.advance(400);
      return Promise.reject(busy);
    });
    await expect(
      retryWhileBusy(run, {
        budgetMs: 1_000,
        baseDelayMs: 100,
        maxDelayMs: 100,
        isBusy,
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0,
      }),
    ).rejects.toBe(busy);
    // 400 run + 100 wait + 400 run + 100 wait reaches the deadline.
    expect(run).toHaveBeenCalledTimes(2);
    expect(clock.now()).toBe(1_000);
  });

  it("rethrows without another attempt when a timer resumes past the deadline", async () => {
    const clock = fakeClock(2_075);
    const busy = new Busy();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      retryWhileBusy(run, {
        budgetMs: 2_000,
        baseDelayMs: 25,
        isBusy,
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0,
      }),
    ).rejects.toBe(busy);
    expect(clock.sleep.mock.calls).toEqual([[25]]);
    expect(clock.now()).toBe(2_100);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("clamps the final wait to the deadline and does not attempt on it", async () => {
    const clock = fakeClock();
    const busy = new Busy();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      retryWhileBusy(run, {
        budgetMs: 100,
        baseDelayMs: 60,
        maxDelayMs: 1_000,
        isBusy,
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0,
      }),
    ).rejects.toBe(busy);
    expect(clock.sleep.mock.calls).toEqual([[60], [40]]);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("caps every jittered wait at maxDelayMs", async () => {
    const clock = fakeClock();
    const run = vi.fn(() => Promise.reject(new Busy()));
    await expect(
      retryWhileBusy(run, {
        ...LONG_CONTENTION_RETRY,
        isBusy,
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0.99,
      }),
    ).rejects.toBeInstanceOf(Busy);
    const waits = clock.sleep.mock.calls.map(([ms]) => ms);
    expect(Math.max(...waits)).toBe(LONG_CONTENTION_RETRY.maxDelayMs);
    expect(waits.slice(0, 3)).toEqual([39, 59, 99]);
  });

  it("honours an explicit retry count inside the budget", async () => {
    const clock = fakeClock();
    const busy = new Busy();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      retryWhileBusy(run, { isBusy, maxRetries: 2, sleep: clock.sleep, now: clock.now }),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("propagates a non-busy error at once", async () => {
    const clock = fakeClock();
    const failure = new Error("not contention");
    const run = vi.fn(() => Promise.reject(failure));
    await expect(retryWhileBusy(run, { isBusy, sleep: clock.sleep, now: clock.now })).rejects.toBe(
      failure,
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it.each([
    [LOCK_TIMEOUT_CONTENTION_RETRY, 4],
    [LONG_LOCK_TIMEOUT_CONTENTION_RETRY, 8],
  ] as const)(
    "gives attempts that each wait out a 2 s lock_timeout room to retry (%o)",
    async (policy, minimumAttempts) => {
      const clock = fakeClock();
      const busy = new Busy();
      const run = vi.fn(() => {
        clock.advance(2_000);
        return Promise.reject(busy);
      });
      await expect(
        retryWhileBusy(run, {
          ...policy,
          isBusy,
          sleep: clock.sleep,
          now: clock.now,
          random: () => 0.99,
        }),
      ).rejects.toBe(busy);
      expect(run.mock.calls.length).toBeGreaterThanOrEqual(minimumAttempts);
    },
  );

  it("returns as soon as the contention clears", async () => {
    const clock = fakeClock();
    const run = vi.fn().mockRejectedValueOnce(new Busy()).mockResolvedValue("done");
    await expect(
      retryWhileBusy(run, { isBusy, sleep: clock.sleep, now: clock.now, random: () => 0 }),
    ).resolves.toBe("done");
    expect(clock.sleep.mock.calls).toEqual([[25]]);
  });

  it("steps a loop's retries on the same deadline and stops at it", async () => {
    const clock = fakeClock();
    const schedule = startContentionRetry({
      ...SHARED_CONTENTION_RETRY,
      sleep: clock.sleep,
      now: clock.now,
      random: () => 0,
    });
    let retries = 0;
    while (await schedule.next()) retries += 1;
    expect(retries).toBe(10);
    expect(clock.sleep.mock.calls).toEqual(SHARED_SLEEPS);
    expect(clock.now()).toBe(SHARED_CONTENTION_RETRY.budgetMs);
    await expect(schedule.next()).resolves.toBe(false);
    expect(clock.sleep).toHaveBeenCalledTimes(SHARED_SLEEPS.length);
  });

  it("stops a stepped loop at maxRetries inside the budget", async () => {
    const clock = fakeClock();
    const schedule = startContentionRetry({ maxRetries: 2, sleep: clock.sleep, now: clock.now });
    await expect(schedule.next()).resolves.toBe(true);
    await expect(schedule.next()).resolves.toBe(true);
    await expect(schedule.next()).resolves.toBe(false);
    expect(clock.sleep).toHaveBeenCalledTimes(2);
  });
});

describe("external cause mutation conflicts", () => {
  it("retries the concrete busy type and preserves bounded exhaustion", async () => {
    const busy = new ExternalCauseBusyError();
    expect(isRetryableDbError(busy)).toBe(true);
    expect(isRetryableDbError(new Error(busy.message))).toBe(false);
    const clock = fakeClock();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      withDbRetry(run, { sleep: clock.sleep, now: clock.now, random: () => 0 }),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(11);
    expect(clock.sleep.mock.calls).toEqual(SHARED_SLEEPS);
  });
});

describe("nonwaiting lifecycle policy conflicts", () => {
  it("retries the typed conflict with bounded backoff and retains its exhaustion identity", async () => {
    const { LifecyclePolicyBusyError } = await import("@/server/db/lifecycle-policy-busy");
    const busy = new LifecyclePolicyBusyError();
    expect(isRetryableDbError(busy)).toBe(true);
    const clock = fakeClock();
    const run = vi.fn(() => Promise.reject(busy));
    await expect(
      withDbRetry(run, { sleep: clock.sleep, now: clock.now, random: () => 0 }),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(11);
    expect(clock.sleep.mock.calls).toEqual(SHARED_SLEEPS);
  });
});

describe("terminal send lease owner retry", () => {
  const root = { $client: {} };

  it("retries bounded root attempts with backoff and preserves the exhausted error", async () => {
    const busy = new TaskTerminalLeaseBusyError("task");
    const run = vi.fn(() => Promise.reject(busy));
    const clock = fakeClock();
    await expect(
      withTaskTerminalLeaseRetry(root, run, {
        sleep: clock.sleep,
        now: clock.now,
        random: () => 0,
      }),
    ).rejects.toBe(busy);
    expect(run).toHaveBeenCalledTimes(11);
    expect(clock.sleep.mock.calls).toEqual(SHARED_SLEEPS);
  });

  it("does not retry a savepoint or unrelated failure", async () => {
    for (const [db, error] of [
      [{}, new TaskTerminalLeaseBusyError("task")],
      [root, new Error("unrelated failure")],
    ] as const) {
      const run = vi.fn(() => Promise.reject(error));
      const sleep = vi.fn(() => Promise.resolve());
      await expect(withTaskTerminalLeaseRetry(db, run, { sleep })).rejects.toBe(error);
      expect(run).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it("discards rolled-back browser admission observations before the next root attempt", async () => {
    await browserCommandContext.run(
      {
        commandId: "command",
        taskId: "task",
        actorId: "user",
        requestHash: "hash",
        committedVersion: null,
      },
      async () => {
        const run = vi.fn(() => {
          const command = browserCommandContext.getStore();
          if (!command) throw new Error("missing command context");
          expect(command.committedVersion).toBeNull();
          expect(command.admissionRecorded).toBeUndefined();
          if (run.mock.calls.length === 1) {
            command.committedVersion = 9;
            command.admissionRecorded = true;
            return Promise.reject(new TaskTerminalLeaseBusyError("task"));
          }
          command.committedVersion = 10;
          return Promise.resolve("committed");
        });
        await expect(
          withTaskTerminalLeaseRetry(root, run, { sleep: () => Promise.resolve() }),
        ).resolves.toBe("committed");
        expect(browserCommandContext.getStore()?.committedVersion).toBe(10);
      },
    );
  });
});
