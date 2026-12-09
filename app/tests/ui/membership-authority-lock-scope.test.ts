import { eq } from "drizzle-orm";
import { accounts, projects, tasks } from "@/server/db/schema";
import { members, runtimes } from "@/server/db/schema";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { createUserHub } from "@/server/ui/user-hub";
import type { WebSocket } from "ws";
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  runAuthorizedUiTaskFanout,
  runAuthorizedUserSignalFanout,
  type UserSignalScope,
  withMembershipFanoutBatch,
} from "@/server/ui/membership-authority";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

/**
 * A locking clause with no `OF` locks a row from EVERY table in the FROM list.
 * These fan-outs join tasks and projects purely to authorize the membership,
 * and share-locking those rows puts them in a deadlock cycle with the MCP
 * mutation fence, which holds the task row FOR UPDATE and then takes the
 * runtime row the fan-out already holds FOR SHARE. Pin the emitted clause.
 */
function assertLocksMembershipRowOnly(queries: { sql: string }[]): void {
  const locking = queries.filter((query) => query.sql.includes(" for share"));
  expect(locking.length).toBeGreaterThan(0);
  for (const query of locking) {
    expect(query.sql).toContain('for share of "members"');
  }
}

describe("membership admission locks only the membership row", () => {
  it.each([false, true])("owner-only manager and PAT admission, batched=%s", async (batched) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await scaffoldTask(db);
      const b = await scaffoldTask(db);
      const bMembership = crypto.randomUUID();
      await db.insert(members).values({
        id: bMembership,
        userId: b.userId,
        organizationId: a.accountId,
        role: "member",
        createdAt: new Date(),
      });
      await db.update(tasks).set({ kind: "manager" }).where(eq(tasks.id, a.taskId));
      const owner = {
        membershipId: a.membershipId,
        accountId: a.accountId,
        userId: a.userId,
        projectId: a.projectId,
      };
      const other = {
        membershipId: bMembership,
        accountId: a.accountId,
        userId: b.userId,
        projectId: a.projectId,
      };
      async function emit() {
        const sent: string[] = [];
        const candidate = (identity: typeof owner, label: string) => ({
          identity,
          send: () => {
            sent.push(label);
          },
          reject: () => {
            /* Refusal is checked by absence of sends. */
          },
        });
        const run = async () => {
          await runAuthorizedUiTaskFanout(db, a.taskId, [
            candidate(owner, "ui-owner"),
            candidate(other, "ui-other"),
          ]);
          await runAuthorizedUserSignalFanout(
            db,
            a.accountId,
            { kind: "task", projectId: a.projectId, taskId: a.taskId },
            [candidate(owner, "card-owner"), candidate(other, "card-other")],
          );
        };
        if (batched) await withMembershipFanoutBatch(db, run);
        else await run();
        return sent;
      }
      expect(await emit()).toEqual(["ui-owner", "card-owner"]);
      await db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, a.taskId));
      expect(await emit()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["live", "project-deleting", "account-deleting", "removed"] as const)(
    "matches unbatched scope and exact-identity admission in one statement: %s",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldTask(db, { withWorker: false });
        const foreign = await scaffoldTask(db, { withWorker: false });
        if (state === "project-deleting")
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, f.projectId));
        if (state === "account-deleting")
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, f.accountId));
        if (state === "removed") await db.delete(members).where(eq(members.id, f.membershipId));
        const identity = {
          membershipId: f.membershipId,
          accountId: f.accountId,
          userId: f.userId,
          projectId: f.projectId,
        };
        const observed = observeTestDatabase(pglite);
        async function run(batched: boolean) {
          const events: string[] = [];
          const emit = async () => {
            for (const [label, target, who] of [
              ["task", f.taskId, identity],
              ["foreign task", foreign.taskId, identity],
              ["forged project", f.taskId, { ...identity, projectId: foreign.projectId }],
              ["forged user", f.taskId, { ...identity, userId: foreign.userId }],
            ] as const)
              await runAuthorizedUiTaskFanout(observed.db, target, [
                {
                  identity: who,
                  send: () => events.push(`${label}:send`),
                  reject: () => events.push(`${label}:reject`),
                },
              ]);
            for (const scope of [
              { kind: "account" },
              { kind: "project", projectId: f.projectId },
              { kind: "task", taskId: f.taskId, projectId: f.projectId },
              { kind: "task", taskId: foreign.taskId, projectId: f.projectId },
              { kind: "project", projectId: foreign.projectId },
            ] as const)
              await runAuthorizedUserSignalFanout(observed.db, f.accountId, scope, [
                {
                  identity,
                  send: () => events.push(`${JSON.stringify(scope)}:send`),
                  reject: () => events.push(`${JSON.stringify(scope)}:reject`),
                },
              ]);
          };
          if (batched) await withMembershipFanoutBatch(observed.db, emit);
          else await emit();
          return events;
        }
        const unbatched = await run(false);
        observed.queries.length = 0;
        expect(await run(true)).toEqual(unbatched);
        const admissions = observed.queries.filter((q) => q.sql.includes("jsonb_to_recordset"));
        expect(admissions).toHaveLength(1);
        expect(observed.queries.filter((q) => q.sql.includes("for share"))).toHaveLength(1);
        assertLocksMembershipRowOnly(observed.queries);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["project", "account"] as const)(
    "refuses task-page fanout and withholds user signals once %s deletion starts",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldTask(db, { withWorker: false });
        const identity = {
          membershipId: f.membershipId,
          accountId: f.accountId,
          userId: f.userId,
          projectId: f.projectId,
        };
        if (owner === "project")
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, f.projectId));
        else
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, f.accountId));
        let sent = 0,
          rejected = 0;
        const candidate = {
          identity,
          send: () => {
            sent++;
          },
          reject: () => {
            rejected++;
          },
        };
        await runAuthorizedUiTaskFanout(db, f.taskId, [candidate]);
        expect(rejected).toBe(1);
        // The user socket carries every organization of a member who still
        // belongs here, so the signal is withheld without closing it.
        for (const scope of [
          { kind: "project", projectId: f.projectId },
          { kind: "task", projectId: f.projectId, taskId: f.taskId },
        ] as const)
          await runAuthorizedUserSignalFanout(db, f.accountId, scope, [candidate]);
        expect(sent).toBe(0);
        expect(rejected).toBe(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("scopes every user-signal fan-out scope to `of members`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const identity = {
        membershipId: s.membershipId,
        accountId: s.accountId,
        userId: s.userId,
      };
      const scopes: UserSignalScope[] = [
        { kind: "account" },
        { kind: "project", projectId: s.projectId },
        { kind: "task", projectId: s.projectId, taskId: s.taskId },
      ];

      for (const scope of scopes) {
        const observed = observeTestDatabase(pglite);
        let sent = 0;
        let rejected = 0;
        await runAuthorizedUserSignalFanout(observed.db, s.accountId, scope, [
          {
            identity,
            send: () => {
              sent++;
            },
            reject: () => {
              rejected++;
            },
          },
        ]);
        expect({ scope: scope.kind, sent, rejected }).toEqual({
          scope: scope.kind,
          sent: 1,
          rejected: 0,
        });
        assertLocksMembershipRowOnly(observed.queries);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scopes the UI task fan-out to `of members`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const observed = observeTestDatabase(pglite);
      let sent = 0;
      let rejected = 0;
      await runAuthorizedUiTaskFanout(observed.db, s.taskId, [
        {
          identity: {
            membershipId: s.membershipId,
            accountId: s.accountId,
            userId: s.userId,
            projectId: s.projectId,
          },
          send: () => {
            sent++;
          },
          reject: () => {
            rejected++;
          },
        },
      ]);
      expect({ sent, rejected }).toEqual({ sent: 1, rejected: 0 });
      assertLocksMembershipRowOnly(observed.queries);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime usage admission", () => {
  it("uses one runtime lock for its account, keeps exact membership checks and ignores unrelated sockets", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const a = await scaffoldTask(db);
      const b = await scaffoldTask(db);
      const ownerMembership = crypto.randomUUID();
      await db.insert(members).values({
        id: ownerMembership,
        organizationId: b.accountId,
        userId: a.userId,
        role: "member",
        createdAt: new Date(),
      });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: a.accountId,
        assigneeUserId: a.userId,
      });
      const hub = createUserHub();
      const socket = () => ({
        readyState: 1,
        sent: [] as string[],
        closed: false,
        send(text: string) {
          this.sent.push(text);
        },
        close() {
          this.closed = true;
        },
      });
      const first = socket(),
        second = socket(),
        revoked = socket(),
        unrelated = socket();
      hub.registerUserSubscriber(
        { membershipId: a.membershipId, accountId: a.accountId, userId: a.userId },
        first as never as WebSocket,
      );
      hub.registerUserSubscriber(
        { membershipId: b.membershipId, accountId: b.accountId, userId: b.userId },
        second as never as WebSocket,
      );
      hub.registerUserSubscriber(
        { membershipId: "removed", accountId: a.accountId, userId: a.userId },
        revoked as never as WebSocket,
      );
      hub.registerUserSubscriber(
        { membershipId: "unrelated", accountId: "unrelated", userId: "other" },
        unrelated as never as WebSocket,
      );
      const observed = observeTestDatabase(pglite);
      const transactions = vi.spyOn(observed.db, "transaction");
      const signal = {
        type: "runtimeUsageChanged" as const,
        runtimeId,
        adapter: "claude" as const,
        snapshot: {
          capturedAt: new Date().toISOString(),
          fiveHour: null,
          sevenDay: null,
          sevenDaySonnet: null,
        },
      };
      await hub.publishRuntimeUsageSignal(observed.db, signal);
      expect(first.sent).toHaveLength(1);
      expect(second.sent).toHaveLength(0);
      expect(revoked.sent).toHaveLength(0);
      expect(revoked.closed).toBe(true);
      expect(unrelated.sent).toHaveLength(0);
      expect(unrelated.closed).toBe(false);
      expect(
        observed.queries.filter((q) => /from "runtimes".*for share/i.test(q.sql)),
      ).toHaveLength(1);
      expect(
        observed.queries.filter((q) => /from "members".*for share of "members"/i.test(q.sql)),
      ).toHaveLength(1);
      expect(transactions).toHaveBeenCalledOnce();
      transactions.mockRestore();
      await db.update(runtimes).set({ accountId: b.accountId }).where(eq(runtimes.id, runtimeId));
      await hub.publishRuntimeUsageSignal(db, signal);
      expect(first.sent).toHaveLength(1);
      expect(second.sent).toHaveLength(1);
      expect(second.closed).toBe(false);
      await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
      await hub.publishRuntimeUsageSignal(db, signal);
      expect(second.sent).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
