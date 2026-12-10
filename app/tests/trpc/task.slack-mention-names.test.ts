import { describe, expect, it, vi } from "vitest";
import type { TestDb } from "../helpers/db";

const state = vi.hoisted(() => ({ db: null as TestDb | null }));
vi.mock("@/server/db/client", async (original) => ({
  ...(await original<typeof import("@/server/db/client")>()),
  getDb: () => {
    if (!state.db) throw new Error("test db not installed");
    return state.db;
  },
}));

import { getAuth } from "@/server/auth/auth";

import { writeEntityName } from "@/server/integrations/entity-names";
import { SLACK_MENTION_LOOKUP_MAX } from "@/lib/slack-mentions";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { randomUUID } from "node:crypto";
import { members, taskChannels } from "@/server/db/schema";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";

/**
 * The read half of the handle directory: `<@U04ABC>` → `robin`, resolved when
 * the transcript is drawn rather than when the message was written.
 *
 * The fence is the interesting part. A name is cached per INSTALLATION, and the
 * same `U04ABC` is a different person in a different workspace — so the lookup
 * goes through the task's own binding, never through the project.
 */
describe("task.slackMentionNames", () => {
  it("resolves cached handles through the task's binding, and nothing else", async () => {
    const { db, pglite } = await createTestDatabase();
    state.db = db;
    try {
      const auth = await getAuth();
      const user = await signUpAndCreateOrganization({
        auth,
        email: "mention-names@example.com",
        password: "password12345",
        handle: "mention-names",
        organizationHandle: "mention-names-org",
      });
      const s = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
      });
      const seeded = await seedSlackIntegration(db, s);
      await seedSlackTaskChannel(db, s, {
        channel: "C_NAMES",
        ts: "1",
        bindingId: seeded.binding.id,
      });
      await writeEntityName(
        db,
        { accountIntegrationId: seeded.integration.id, kind: "user", externalId: "U0ROBIN01" },
        "robin",
      );
      // The negative cache: asked, and there is no name. Absent from the answer
      // exactly like an id nobody ever asked about.
      await writeEntityName(
        db,
        { accountIntegrationId: seeded.integration.id, kind: "user", externalId: "U0NONAME1" },
        null,
      );
      // Same id, other installation — the row a project-scoped lookup would
      // happily hand back for the wrong person.
      const otherOrg = await signUpAndCreateOrganization({
        auth,
        email: "mention-names-other@example.com",
        password: "password12345",
        handle: "mention-names-other",
        organizationHandle: "mention-names-other-org",
      });
      const otherScaffold = await scaffoldTask(db, {
        accountId: otherOrg.organizationId,
        userId: otherOrg.userId,
        withWorker: false,
      });
      const otherSeeded = await seedSlackIntegration(db, otherScaffold, {
        integration: { externalWorkspaceId: "T_OTHER" },
      });
      await writeEntityName(
        db,
        { accountIntegrationId: otherSeeded.integration.id, kind: "user", externalId: "U0GHOST01" },
        "somebody-else",
      );

      const ctx = await createTRPCContext(user.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.slackMentionNames({
          projectId: s.projectId,
          taskId: s.taskId,
          ids: ["U0ROBIN01", "U0NONAME1", "U0GHOST01", "U0UNSEEN1"],
        }),
      ).resolves.toEqual({ U0ROBIN01: "robin" });

      // A member of the other org cannot read this project at all.
      const otherCtx = await createTRPCContext(otherOrg.headers);
      otherCtx.db = db;
      await expect(
        appRouter.createCaller(otherCtx).task.slackMentionNames({
          projectId: s.projectId,
          taskId: s.taskId,
          ids: ["U0ROBIN01"],
        }),
      ).rejects.toThrow();
    } finally {
      state.db = null;
      await destroyTestDatabase(pglite);
    }
  });

  it("answers empty for a task with no Slack binding, and takes a full-sized request", async () => {
    const { db, pglite } = await createTestDatabase();
    state.db = db;
    try {
      const auth = await getAuth();
      const user = await signUpAndCreateOrganization({
        auth,
        email: "mention-names-unbound@example.com",
        password: "password12345",
        handle: "mention-names-unbound",
        organizationHandle: "mention-names-unbound-org",
      });
      const s = await scaffoldTask(db, {
        accountId: user.organizationId,
        userId: user.userId,
        withWorker: false,
      });
      const ctx = await createTRPCContext(user.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      await expect(
        caller.task.slackMentionNames({
          projectId: s.projectId,
          taskId: s.taskId,
          ids: ["U0ROBIN01"],
        }),
      ).resolves.toEqual({});

      const first = await seedSlackIntegration(db, s);
      const second = await seedSlackIntegration(db, s, {
        integration: { externalWorkspaceId: "T_OTHER_NAMES" },
      });
      const channelA = await seedSlackTaskChannel(db, s, {
        channel: "C_NAMES_A",
        ts: "1",
        bindingId: first.binding.id,
        side: true,
      });
      const channelB = await seedSlackTaskChannel(db, s, {
        channel: "C_NAMES_B",
        ts: "2",
        bindingId: second.binding.id,
        side: true,
      });
      for (const [accountIntegrationId, name] of [
        [first.integration.id, "robin"],
        [second.integration.id, "somebody-else"],
      ] as const) {
        await writeEntityName(
          db,
          { accountIntegrationId, kind: "user", externalId: "U0ROBIN01" },
          name,
        );
      }
      await writeEntityName(
        db,
        { accountIntegrationId: second.integration.id, kind: "user", externalId: "U0GHOST01" },
        "other-only",
      );
      const query = { projectId: s.projectId, taskId: s.taskId, ids: ["U0ROBIN01", "U0GHOST01"] };
      await expect(caller.task.slackMentionNames(query)).resolves.toEqual({});
      await expect(
        caller.task.slackMentionNames({ ...query, channelId: channelA.id }),
      ).resolves.toEqual({ U0ROBIN01: "robin" });
      await expect(
        caller.task.slackMentionNames({ ...query, channelId: channelB.id }),
      ).resolves.toEqual({ U0ROBIN01: "somebody-else", U0GHOST01: "other-only" });

      // This private conversation belongs to another viewer, so membership alone
      // cannot expose the names through its channel.
      const other = await signUpAndCreateOrganization({
        auth,
        email: "mention-names-private-owner@example.com",
        password: "password12345",
        handle: "mention-names-private-owner",
        organizationHandle: "mention-names-private-org",
      });
      await db.insert(members).values({
        id: randomUUID(),
        organizationId: s.accountId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const privateChannel = await seedSlackTaskChannel(db, s, {
        channel: "D_PRIVATE",
        ts: "3",
        bindingId: first.binding.id,
        side: true,
        ownerUserId: other.userId,
      });
      await expect(
        caller.task.slackMentionNames({ ...query, channelId: privateChannel.id }),
      ).resolves.toEqual({});
      const [nonSlack] = await db
        .insert(taskChannels)
        .values({
          taskId: s.taskId,
          provider: "github",
          kind: "pr_comment",
          logicalKey: randomUUID(),
          coordinates: channelA.coordinates,
        })
        .returning();
      if (!nonSlack) throw new Error("missing forge channel fixture");
      await expect(
        caller.task.slackMentionNames({ ...query, channelId: nonSlack.id }),
      ).resolves.toEqual({});
      await expect(
        caller.task.slackMentionNames({ ...query, channelId: randomUUID() }),
      ).resolves.toEqual({});

      // The cap the client shares. One id over it is a rejected request, which
      // is why the browser reads the same constant instead of its own number.
      const ids = Array.from(
        { length: SLACK_MENTION_LOOKUP_MAX },
        (_, i) => `U${i.toString().padStart(8, "0")}`,
      );
      await expect(
        caller.task.slackMentionNames({ projectId: s.projectId, taskId: s.taskId, ids }),
      ).resolves.toEqual({});
      await expect(
        caller.task.slackMentionNames({
          projectId: s.projectId,
          taskId: s.taskId,
          ids: [...ids, "U0ONEMORE"],
        }),
      ).rejects.toThrow();
    } finally {
      state.db = null;
      await destroyTestDatabase(pglite);
    }
  });
});
