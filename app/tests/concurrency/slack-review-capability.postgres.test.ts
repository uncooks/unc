/* eslint-disable @typescript-eslint/no-restricted-types -- transaction proxies preserve production callbacks at the test boundary */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import { resultReviews } from "@/server/db/schema";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import { decideWithSlackReviewCapability } from "@/server/integrations/slack/review-capability";
import { resolveTaskState } from "@/server/task-state/resolve";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { mintReviewToken, seedSlackReviewFixture } from "../helpers/slack-review-capability";

interface CommitGate {
  db: AppDb;
  bodyDone: Promise<void>;
  commit(): void;
}

/**
 * Park the transaction of `session` that writes a review row for `attemptId`,
 * after its body and before COMMIT, until released. Earlier read transactions
 * of the same call pass straight through.
 */
function gateDecisionCommit(session: PostgresSession, attemptId: string): CommitGate {
  const done = barrier();
  const mayCommit = barrier();
  const db = new Proxy(session.db, {
    get(source, property, receiver): unknown {
      if (property !== "transaction") return Reflect.get(source, property, receiver);
      return <T>(body: (tx: never) => Promise<T>): Promise<T> =>
        session.db.transaction(async (tx) => {
          const result = await body(tx as never);
          const [review] = await tx
            .select({ id: resultReviews.id })
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, attemptId))
            .limit(1);
          if (review) {
            done.release();
            await mayCommit.wait;
          }
          return result;
        });
    },
  }) as AppDb;
  return {
    db,
    bodyDone: done.wait,
    commit: () => {
      mayCommit.release();
    },
  };
}

function expectNoDeadlock(result: PromiseSettledResult<object>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code, error.message).not.toBe("40P01");
}

/**
 * A Slack capability accept and a browser accept by the same member race on
 * one Result attempt under distinct command ids. Exactly one commits.
 */
describePostgres("Slack review capability decision races", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeAll(async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    env = await createPostgresTestEnv({
      label: "slack-review-capability",
      schema: { kind: "app" },
    });
    [seed, first, second] = await Promise.all([
      env.session("capability seeder"),
      env.session("capability decision"),
      env.session("browser decision"),
    ]);
    setTestDb(seed.db);
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    setTestDb(null);
    await env.destroy();
  });

  for (const leader of ["capability", "browser"] as const) {
    it(`commits exactly one accept when the ${leader} decision holds its transaction`, async () => {
      const fixture = await seedSlackReviewFixture(seed.db);
      const token = await mintReviewToken(seed.db, fixture);
      const state = await resolveTaskState(seed.db, fixture.task.taskId);
      const action = state?.availableActions.find(
        (candidate) =>
          candidate.kind === "accept_deliverable" &&
          candidate.ownerId === fixture.submitted.attemptId,
      );
      if (!action) throw new Error("accept action missing");

      const leaderSession = leader === "capability" ? first : second;
      const trailingSession = leader === "capability" ? second : first;
      const gate = gateDecisionCommit(leaderSession, fixture.submitted.attemptId);
      const capabilityDb = leader === "capability" ? gate.db : first.db;
      const browserDb = leader === "browser" ? gate.db : second.db;
      const capability = () =>
        decideWithSlackReviewCapability(capabilityDb, token, {
          decision: "accept",
          commandId: `capability-${leader}`,
        });
      const browser = () =>
        acceptResultAsMember(browserDb, {
          taskId: fixture.task.taskId,
          resultId: fixture.submitted.resultId,
          attemptId: fixture.submitted.attemptId,
          actorUserId: fixture.task.userId,
          commandId: `browser-${leader}`,
          action: toTaskAvailableAction(action),
        });

      const leading = (leader === "capability" ? capability : browser)();
      await gate.bodyDone;
      const trailing = (leader === "capability" ? browser : capability)();
      await env.waitUntilBlocked(trailingSession);
      gate.commit();
      const results = await Promise.allSettled([leading, trailing]);

      for (const result of results) expectNoDeadlock(result);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const committed = await seed.db
        .select({ commandId: resultReviews.commandId, state: resultReviews.state })
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, fixture.submitted.attemptId));
      expect(committed.filter((row) => row.state === "committed")).toHaveLength(1);
    });
  }
});
