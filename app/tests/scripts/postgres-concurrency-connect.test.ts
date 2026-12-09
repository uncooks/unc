import { describe, expect, it } from "vitest";

import { connectWhenReady, isStartupError } from "../../scripts/postgres-concurrency-connect.mjs";

function codeError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** A clock that advances only when the wait sleeps. */
function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: (ms: number) => {
      time += ms;
      return Promise.resolve();
    },
  };
}

function scriptedClients(outcomes: readonly (Error | null)[]) {
  let attempt = 0;
  const ended: number[] = [];
  const make = () => {
    const index = attempt;
    attempt += 1;
    return {
      index,
      connect: () => {
        const outcome = outcomes[index] ?? null;
        return outcome ? Promise.reject(outcome) : Promise.resolve();
      },
      end: () => {
        ended.push(index);
        return Promise.resolve();
      },
    };
  };
  return { make, attempts: () => attempt, ended };
}

describe("postgres-concurrency readiness wait", () => {
  it("treats refused, reset, DNS and starting-up errors as startup errors", () => {
    for (const code of ["ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "ENOTFOUND", "57P03"]) {
      expect(isStartupError(codeError(code))).toBe(true);
    }
    expect(isStartupError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isStartupError(codeError("28P01", "password authentication failed"))).toBe(false);
    expect(isStartupError(codeError("3D000", 'database "x" does not exist'))).toBe(false);
    expect(isStartupError("ECONNREFUSED")).toBe(false);
  });

  it("retries a refused connection until the server accepts one", async () => {
    const clock = fakeClock();
    const clients = scriptedClients([codeError("ECONNREFUSED"), codeError("57P03"), null]);
    const retries: number[] = [];
    const client = await connectWhenReady(clients.make, {
      deadlineMs: 10_000,
      intervalMs: 2_000,
      ...clock,
      onRetry: (_err, elapsed) => retries.push(elapsed),
    });
    expect(client.index).toBe(2);
    expect(retries).toEqual([0, 2_000]);
    expect(clients.ended).toEqual([0, 1]);
  });

  it("fails at once on an error a running server returns", async () => {
    const clock = fakeClock();
    const auth = codeError("28P01", "password authentication failed");
    const clients = scriptedClients([auth, null]);
    await expect(
      connectWhenReady(clients.make, { deadlineMs: 10_000, intervalMs: 2_000, ...clock }),
    ).rejects.toBe(auth);
    expect(clients.attempts()).toBe(1);
  });

  it("throws the last startup error once the deadline passes", async () => {
    const clock = fakeClock();
    const refused = codeError("ECONNREFUSED");
    const clients = scriptedClients(Array.from({ length: 10 }, () => refused));
    await expect(
      connectWhenReady(clients.make, { deadlineMs: 5_000, intervalMs: 2_000, ...clock }),
    ).rejects.toBe(refused);
    expect(clients.attempts()).toBe(3);
  });

  it("makes one attempt when the wait is zero", async () => {
    const clock = fakeClock();
    const refused = codeError("ECONNREFUSED");
    const clients = scriptedClients([refused, null]);
    await expect(
      connectWhenReady(clients.make, { deadlineMs: 0, intervalMs: 2_000, ...clock }),
    ).rejects.toBe(refused);
    expect(clients.attempts()).toBe(1);
  });
});

import { preflightServerProfile } from "../../scripts/postgres-profile-server.mjs";

describe("optional server SQL diagnostics", () => {
  const enabled = {
    UNC_SQL_PROFILE: "1",
    UNC_SQL_PROFILE_SERVER: "1",
    UNC_SQL_PROFILE_EXPLAIN: "1",
  };
  function server(libraries: string, failExtension = false, failExplain = false) {
    const queries: string[] = [],
      warnings: string[] = [];
    return {
      queries,
      warnings,
      warn: (s: string) => {
        warnings.push(s);
      },
      client: {
        async query(sql: string) {
          queries.push(sql);
          if (failExtension && sql.startsWith("CREATE EXTENSION")) throw new Error("not available");
          if (failExplain && sql.startsWith("SET auto_explain")) throw new Error("denied");
          return await Promise.resolve({ rows: [{ shared_preload_libraries: libraries }] });
        },
      },
    };
  }
  it("does nothing when disabled or in CI", async () => {
    const s = server("");
    expect(await preflightServerProfile(s.client, {}, s.warn)).toEqual({});
    expect(await preflightServerProfile(s.client, { ...enabled, CI: "1" }, s.warn)).toEqual({});
    expect(s.queries).toEqual([]);
  });
  it("warns and continues without preloads or extension access", async () => {
    for (const s of [server(""), server("pg_stat_statements", true)]) {
      expect(await preflightServerProfile(s.client, enabled, s.warn)).toEqual({});
      expect(s.warnings).toHaveLength(1);
    }
  });
  it("keeps stats without unavailable explain and validates threshold", async () => {
    for (const s of [
      server("pg_stat_statements"),
      server("pg_stat_statements,auto_explain", false, true),
    ]) {
      expect(await preflightServerProfile(s.client, enabled, s.warn)).toEqual({
        UNC_SQL_PROFILE_SERVER_READY: "1",
      });
      expect(s.warnings).toHaveLength(1);
    }
    const s = server("pg_stat_statements,auto_explain");
    await expect(
      preflightServerProfile(s.client, { ...enabled, UNC_SQL_PROFILE_SLOW_MS: "bad" }, s.warn),
    ).rejects.toThrow("non-negative integer");
    const result = await preflightServerProfile(
      s.client,
      { ...enabled, UNC_SQL_PROFILE_SLOW_MS: "0" },
      s.warn,
    );
    expect(result).toMatchObject({ UNC_SQL_PROFILE_EXPLAIN_READY: "1" });
    expect(result).toHaveProperty("PGOPTIONS", expect.stringContaining("log_min_duration=0"));
  });
});
