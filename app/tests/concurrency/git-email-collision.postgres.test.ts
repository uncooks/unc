import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { users, members, projectMembers } from "@/server/db/schema";
import { userRouter } from "@/server/trpc/routers/user";
import { scaffoldTask } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

describePostgres("project git-email collision serialization", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let holder: PostgresSession;
  let accountId: string;
  let projectId: string;
  let firstUserId: string;
  let secondUserId: string;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "git_email_collision", schema: { kind: "app" } });
    first = await env.session("first git email writer");
    second = await env.session("second git email writer");
    holder = await env.session("git email lock holder");
    const seed = await scaffoldTask(first.db, {
      withWorker: false,
      taskNumber: 9921,
      taskSlug: "git-email-race",
    });
    accountId = seed.accountId;
    projectId = seed.projectId;
    firstUserId = seed.userId;
    secondUserId = "00000000-0000-4000-8000-000000000991";
    await first.db
      .insert(users)
      .values({ id: secondUserId, name: "peer", email: "peer@example.test" });
    await first.db.insert(members).values({
      id: "00000000-0000-4000-8000-000000000992",
      organizationId: accountId,
      userId: secondUserId,
      role: "member",
      createdAt: new Date(),
    });
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  beforeEach(async () => {
    await first.db.delete(projectMembers).where(eq(projectMembers.projectId, projectId));
    await first.db
      .update(users)
      .set({ gitEmail: null })
      .where(inArray(users.id, [firstUserId, secondUserId]));
  });

  function callerFor(session: PostgresSession, userId: string) {
    const now = new Date();
    return userRouter.createCaller({
      db: session.db,
      session: {
        session: {
          id: `session-${userId}`,
          userId,
          token: "synthetic-session",
          expiresAt: new Date(now.getTime() + 60_000),
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: accountId,
        },
        user: {
          id: userId,
          name: userId,
          email: `${userId}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }

  const gitEmail = "shared@example.test";

  it.each(["project override", "global git email"] as const)(
    "allows exactly one writer when a project override races a %s",
    async (secondWrite) => {
      const lockKey = `git-email:${accountId}`;
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
      const a = callerFor(first, firstUserId).setProjectGitEmail({ projectId, gitEmail });
      const settledA = Promise.allSettled([a]);
      let settledB = Promise.resolve<PromiseSettledResult<void>[]>([]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: a })).toContain(holder.pid);
        const secondCaller = callerFor(second, secondUserId);
        const b = (
          secondWrite === "global git email"
            ? secondCaller.update({ id: secondUserId, gitEmail })
            : secondCaller.setProjectGitEmail({ projectId, gitEmail })
        ).then(() => undefined);
        settledB = Promise.allSettled([b]);
        await env.waitUntilBlocked(second, { operation: b });
        // The blocker may be the holder, the earlier waiter, or both.
        await env.waitUntilBlockedBy([first, second], holder);
      } finally {
        await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]);
        await settledA;
        await settledB;
      }

      const results = [...(await settledA), ...(await settledB)];
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((result) => result.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: "CONFLICT" });
      const committed = await env.readCommitted<{ git_email: string }>(
        `SELECT git_email FROM project_members WHERE project_id = $1 AND git_email = $2
         UNION ALL
         SELECT git_email FROM users WHERE id IN ($3, $4) AND git_email = $2`,
        [projectId, gitEmail, firstUserId, secondUserId],
      );
      expect(committed).toEqual([{ git_email: gitEmail }]);
    },
  );
});
