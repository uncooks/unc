import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { WebSocket } from "ws";
import type { AppDb } from "@/server/db/client";
import type { events } from "@/server/db/schema";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { publishInsertedTaskEvent } from "@/server/engine/events";
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";

/**
 * Both root publish boundaries catch failures by design — a stale left-nav
 * card must not fail the mutation that caused it. That makes the console line
 * the only artefact, and drizzle's `Failed query:` wrapper alone cannot tell a
 * deadlock from a dropped connection. These pin the recovered pg cause.
 */

class MockWebSocket {
  readyState = 1;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
  close(code: number): void {
    this.readyState = code;
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

/** A drizzle-wrapped pg deadlock, exactly the production shape. */
function deadlockError(): Error {
  const err = new Error('Failed query: select "members"."id" from "tasks" ... for share');
  (err as Error & { cause?: object }).cause = {
    name: "error",
    severity: "ERROR",
    message: "deadlock detected",
    code: "40P01",
    detail: "Process 1694998 waits for ShareLock on transaction 5437905",
    routine: "DeadLockReport",
  };
  return err;
}

const DEADLOCK_SUFFIX =
  " — pg cause: code=40P01; message=deadlock detected; " +
  "detail=Process 1694998 waits for ShareLock on transaction 5437905; routine=DeadLockReport";

let errorSpy: MockInstance<typeof console.error>;
let lines: string[] = [];

beforeEach(() => {
  process.env.VITEST = "true";
  resetUserHubForTests();
  lines = [];
  errorSpy = vi.spyOn(console, "error").mockImplementation((line: string) => {
    lines.push(line);
  });
});

afterEach(() => {
  errorSpy.mockRestore();
  resetUserHubForTests();
});

function loggedLines(): string[] {
  return lines;
}

describe("[user-signals] publish failed", () => {
  /** `taskListChanged` maps to no snapshot slices, so the failure lands on the
   *  account-scoped publish rather than the slice push above it. */
  async function publishThrowing(err: Error, onRoot = true): Promise<void> {
    registerUserSubscriber(
      { membershipId: "member-1", accountId: "acct-1", userId: "user-1" },
      asWs(new MockWebSocket()),
    );
    const db = {
      ...(onRoot ? { $client: {} } : {}),
      select: () => {
        throw err;
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- only `select` is reached before the boundary under test.
    } as unknown as AppDb;
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: "task-1",
      signals: [{ tag: "taskListChanged" }],
    });
  }

  it("carries the pg cause for a drizzle-wrapped deadlock", async () => {
    await publishThrowing(deadlockError());
    expect(loggedLines()).toEqual([`[user-signals] publish failed${DEADLOCK_SUFFIX}:`]);
  });

  it("leaves a plain application error unadorned", async () => {
    await publishThrowing(new Error("task not found"));
    expect(loggedLines()).toEqual(["[user-signals] publish failed:"]);
  });

  it("propagates a failure on a transaction handle without a post-commit collector", async () => {
    const error = deadlockError();
    await expect(publishThrowing(error, false)).rejects.toBe(error);
    expect(loggedLines()).toEqual([]);
  });
});

describe("[events] user-signal publish failed", () => {
  /** The first `runFenced` serves the `/ws/ui` event publish; the fan-out this
   *  boundary reports on is the second. */
  function authorityFailingOnFanout(err: Error): SessionAuthority {
    let calls = 0;
    return {
      runFenced: () => {
        calls += 1;
        if (calls === 1) return Promise.resolve(true);
        throw err;
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- only `runFenced` is reached.
    } as unknown as SessionAuthority;
  }

  async function publishThrowing(err: Error): Promise<void> {
    const row = {
      id: "event-1",
      taskId: "task-1",
      agentId: null,
      payload: { type: "UserCreateTask" },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- only these four columns are read on this path.
    } as unknown as typeof events.$inferSelect;
    await publishInsertedTaskEvent({} as AppDb, row, authorityFailingOnFanout(err));
  }

  it("carries the pg cause for a drizzle-wrapped deadlock", async () => {
    await publishThrowing(deadlockError());
    expect(loggedLines()).toEqual([`[events] user-signal publish failed${DEADLOCK_SUFFIX}:`]);
  });

  it("leaves a plain application error unadorned", async () => {
    await publishThrowing(new Error("session superseded"));
    expect(loggedLines()).toEqual(["[events] user-signal publish failed:"]);
  });
});
