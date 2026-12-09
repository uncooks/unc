import { sealTestSecret } from "./helpers/secrets";
/**
 * `upNext` — the per-user manual membership behind the left sidebar's up-next
 * group. `add` and `remove` are idempotent per task and refuse a task from
 * another project.
 */

import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { tasks } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "./helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";
import { signUpAndCreateOrganization } from "./helpers/fixtures";

async function callerFor(opts: { email: string; handle: string; organizationHandle: string }) {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: opts.email,
    password: "password12345",
    handle: opts.handle,
    organizationHandle: opts.organizationHandle,
  });
  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), organizationId, userId };
}

async function makeProject(
  caller: ReturnType<typeof appRouter.createCaller>,
  args: {
    accountId: string;
    slug: string;
  },
) {
  return must(
    await caller.project.createForAccount({
      accountId: args.accountId,
      slug: args.slug,
      repoUrl: "https://github.com/o/r",
      defaultBranch: "main",
      gitProvider: "github",
      gitToken: await sealTestSecret(getDb(), args.accountId, "tok"),
    }),
    `project ${args.slug}`,
  );
}

async function makeTask(
  caller: ReturnType<typeof appRouter.createCaller>,
  projectId: string,
  slug: string,
) {
  return must(
    await caller.task.create({ projectId, slug, title: slug, content: slug }),
    `task ${slug}`,
  );
}

const sorted = (ids: string[]) => [...ids].sort();

describe("upNext", () => {
  it("adds and removes idempotently", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await callerFor({
        email: "a@example.com",
        handle: "a",
        organizationHandle: "org-a",
      });
      const project = await makeProject(caller, { accountId: organizationId, slug: "p" });
      const t1 = await makeTask(caller, project.id, "one");
      const t2 = await makeTask(caller, project.id, "two");

      expect(await caller.upNext.list({ projectId: project.id })).toEqual({ taskIds: [] });

      await caller.upNext.add({ projectId: project.id, taskId: t1.id });
      await caller.upNext.add({ projectId: project.id, taskId: t2.id });
      await caller.upNext.add({ projectId: project.id, taskId: t1.id });
      const listed = await caller.upNext.list({ projectId: project.id });
      expect(sorted(listed.taskIds)).toEqual(sorted([t1.id, t2.id]));

      await caller.upNext.remove({ projectId: project.id, taskId: t1.id });
      await caller.upNext.remove({ projectId: project.id, taskId: t1.id });
      expect(await caller.upNext.list({ projectId: project.id })).toEqual({ taskIds: [t2.id] });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a task that belongs to another project", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await callerFor({
        email: "b@example.com",
        handle: "b",
        organizationHandle: "org-b",
      });
      const mine = await makeProject(caller, { accountId: organizationId, slug: "mine" });
      const other = await makeProject(caller, { accountId: organizationId, slug: "other" });
      const elsewhere = await makeTask(caller, other.id, "elsewhere");

      await expect(
        caller.upNext.add({ projectId: mine.id, taskId: elsewhere.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await caller.upNext.list({ projectId: mine.id })).toEqual({ taskIds: [] });
      expect(await caller.upNext.list({ projectId: other.id })).toEqual({ taskIds: [] });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps each user's membership to themselves, and refuses a non-member", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const owner = await callerFor({
        email: "owner@example.com",
        handle: "owner",
        organizationHandle: "org-owner",
      });
      const project = await makeProject(owner.caller, {
        accountId: owner.organizationId,
        slug: "p",
      });
      const t1 = await makeTask(owner.caller, project.id, "one");
      await owner.caller.upNext.add({ projectId: project.id, taskId: t1.id });

      const stranger = await callerFor({
        email: "stranger@example.com",
        handle: "stranger",
        organizationHandle: "org-stranger",
      });
      await expect(stranger.caller.upNext.list({ projectId: project.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        stranger.caller.upNext.remove({ projectId: project.id, taskId: t1.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await owner.caller.upNext.list({ projectId: project.id })).toEqual({
        taskIds: [t1.id],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("forgets a task that is deleted", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId } = await callerFor({
        email: "d@example.com",
        handle: "d",
        organizationHandle: "org-d",
      });
      const project = await makeProject(caller, { accountId: organizationId, slug: "p" });
      const t1 = await makeTask(caller, project.id, "one");
      const t2 = await makeTask(caller, project.id, "two");
      await caller.upNext.add({ projectId: project.id, taskId: t1.id });
      await caller.upNext.add({ projectId: project.id, taskId: t2.id });

      // No tRPC delete exists; the point here is the FK cascade, so the row
      // goes straight from under it.
      await getDb().delete(tasks).where(eq(tasks.id, t1.id));
      expect(await caller.upNext.list({ projectId: project.id })).toEqual({ taskIds: [t2.id] });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
