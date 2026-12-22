import { seedPinnedGithubCredential } from "./helpers/verified-git-execution";
import { taskParticipants } from "@/server/db/schema";
import {
  attachFixtureRepository,
  DEFAULT_FIXTURE_REPOSITORY,
  updateTaskPolicy,
} from "./helpers/fixtures";
/**
 * Backlog labels (`taskLabel`, `task.setLabel`), per-user seen state
 * (`taskSeen`, creator-seen, `text_seq`) and `task.relatedChain`.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { getDb } from "@/server/db/client";
import { members, projectLoops, taskCardChanges, tasks, userTaskUpNext } from "@/server/db/schema";
import { randomUUID } from "node:crypto";
import { commitSetupTaskEdit } from "@/server/task-state/setup-owner-mutation";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { isDraftUnseen } from "@/lib/task-unseen";
import { publishTaskLabelChanged } from "@/server/engine/user-signals";
import { must } from "./helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "./helpers/db";
import { installLegacyTaskStatusPreset } from "./helpers/task-state-preset";
import { signUpAndCreateOrganization } from "./helpers/fixtures";

vi.mock("@/server/engine/user-signals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/user-signals")>()),
  publishTaskLabelChanged: vi.fn(),
}));
const labelSignal = vi.mocked(publishTaskLabelChanged);

beforeEach(() => {
  labelSignal.mockClear();
});

type Caller = ReturnType<typeof appRouter.createCaller>;

async function callerFor(handle: string) {
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `${handle}@example.com`,
    password: "password12345",
    handle,
    organizationHandle: `org-${handle}`,
  });
  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), organizationId, userId };
}

async function makeProject(caller: Caller, accountId: string, slug: string) {
  return must(
    await caller.projectRemotes.createForAccount({
      accountId,
      slug,
      defaultKinds: false,
    }),
    `project ${slug}`,
  );
}

async function makeTask(caller: Caller, projectId: string, slug: string, relatedTaskId?: string) {
  return must(
    await caller.task.create({
      projectId,
      slug,
      title: slug,
      content: slug,
      ...(relatedTaskId === undefined ? {} : { relatedTaskId }),
    }),
    `task ${slug}`,
  );
}

async function labelIdOf(taskId: string) {
  const [row] = await getDb()
    .select({ labelId: tasks.labelId })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  return row?.labelId;
}

async function cardChangeCount(taskId: string) {
  const rows = await getDb()
    .select({ taskId: taskCardChanges.taskId })
    .from(taskCardChanges)
    .where(eq(taskCardChanges.taskId, taskId));
  return rows.length;
}

async function setup(handle: string) {
  const owner = await callerFor(handle);
  const project = await makeProject(owner.caller, owner.organizationId, "p");
  return { ...owner, project };
}

describe("taskLabel", () => {
  it("creates in order, renames, reorders and refuses a duplicate name", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, project } = await setup("crud");
      const projectId = project.id;
      const infra = await caller.taskLabel.create({
        projectId,
        name: "  Infra ",
        description: "Build and deploy",
      });
      const ui = await caller.taskLabel.create({ projectId, name: "UI", description: "Screens" });
      expect(infra.name).toBe("Infra");
      expect([infra.position, ui.position]).toEqual([0, 1]);

      await expect(
        caller.taskLabel.create({ projectId, name: "UI", description: "again" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller.taskLabel.update({ projectId, id: ui.id, name: "Infra", description: "x" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        caller.taskLabel.create({ projectId, name: "Docs", description: "" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const renamed = await caller.taskLabel.update({
        projectId,
        id: ui.id,
        name: "Frontend",
        description: "Screens and flows",
      });
      expect(renamed).toMatchObject({ name: "Frontend", description: "Screens and flows" });

      await caller.taskLabel.reorder({ projectId, orderedIds: ["foreign", ui.id, infra.id] });
      expect((await caller.taskLabel.list({ projectId })).map((label) => label.name)).toEqual([
        "Frontend",
        "Infra",
      ]);

      // Every committed label write tells the project's other viewers; a
      // refused one tells nobody. Two creates, a rename, a reorder, a delete.
      await caller.taskLabel.delete({ projectId, id: infra.id });
      expect(labelSignal.mock.calls.map((call) => call[1])).toEqual(Array(5).fill(projectId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps labels and collapse state inside the project and the user", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, project } = await setup("scope");
      const other = await makeProject(caller, organizationId, "other");
      const label = await caller.taskLabel.create({
        projectId: project.id,
        name: "Infra",
        description: "d",
      });
      expect(await caller.taskLabel.list({ projectId: other.id })).toEqual([]);
      await expect(
        caller.taskLabel.update({ projectId: other.id, id: label.id, name: "x", description: "y" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const key = `label:${label.id}`;
      await expect(
        caller.sidebarFold.set({ projectId: other.id, groupKey: key, open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect(await caller.sidebarFold.list({ projectId: project.id })).toEqual({ folds: {} });
      await caller.sidebarFold.set({ projectId: project.id, groupKey: key, open: false });
      await caller.sidebarFold.set({ projectId: project.id, groupKey: key, open: false });
      expect(await caller.sidebarFold.list({ projectId: project.id })).toEqual({
        folds: { [key]: false },
      });
      await caller.sidebarFold.set({ projectId: project.id, groupKey: key, open: true });
      expect(await caller.sidebarFold.list({ projectId: project.id })).toEqual({
        folds: { [key]: true },
      });
      expect(await caller.sidebarFold.list({ projectId: other.id })).toEqual({ folds: {} });

      const stranger = await callerFor("stranger");
      await expect(stranger.caller.taskLabel.list({ projectId: project.id })).rejects.toMatchObject(
        { code: "NOT_FOUND" },
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("delete unlabels every member and publishes each card", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, project } = await setup("del");
      const projectId = project.id;
      const label = await caller.taskLabel.create({ projectId, name: "Infra", description: "d" });
      const keep = await caller.taskLabel.create({ projectId, name: "UI", description: "d" });
      const a = await makeTask(caller, projectId, "a");
      const b = await makeTask(caller, projectId, "b");
      const c = await makeTask(caller, projectId, "c");
      await caller.task.setLabel({ projectId, taskId: a.id, labelId: label.id });
      await caller.task.setLabel({ projectId, taskId: b.id, labelId: label.id });
      await caller.task.setLabel({ projectId, taskId: c.id, labelId: keep.id });
      await caller.sidebarFold.set({ projectId, groupKey: `label:${label.id}`, open: false });
      await caller.sidebarFold.set({ projectId, groupKey: `label:${keep.id}`, open: false });
      const before = await cardChangeCount(a.id);

      const deleted = await caller.taskLabel.delete({ projectId, id: label.id });
      expect([...deleted.unlabeledTaskIds].sort()).toEqual([a.id, b.id].sort());
      expect(await labelIdOf(a.id)).toBeNull();
      expect(await labelIdOf(b.id)).toBeNull();
      expect(await labelIdOf(c.id)).toBe(keep.id);
      expect(await cardChangeCount(a.id)).toBe(before + 1);
      expect(must(await caller.task.entity({ projectId, id: a.id }), "entity").labelId).toBeNull();
      expect((await caller.taskLabel.list({ projectId })).map((row) => row.id)).toEqual([keep.id]);
      expect(await caller.sidebarFold.list({ projectId })).toEqual({
        folds: { [`label:${keep.id}`]: false },
      });

      await expect(caller.taskLabel.delete({ projectId, id: label.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      const empty = await caller.taskLabel.create({ projectId, name: "Empty", description: "d" });
      expect(await caller.taskLabel.delete({ projectId, id: empty.id })).toEqual({
        ok: true,
        unlabeledTaskIds: [],
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("sidebarFold", () => {
  it("validates keys against the project and stores document group folds", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, project } = await setup("folds");
      const projectId = project.id;
      for (const groupKey of ["bogus", "label:", "doc-kind:Bad", "doc-tasks:x"]) {
        await expect(
          caller.sidebarFold.set({ projectId, groupKey, open: false }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      await expect(
        caller.sidebarFold.set({ projectId, groupKey: "label:missing", open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.sidebarFold.set({ projectId, groupKey: "doc-kind:no-such-kind", open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      const kind = await caller.document.createKind({
        projectId,
        name: "notes",
        description: "Notes",
      });
      await caller.sidebarFold.set({ projectId, groupKey: "doc-kind:notes", open: false });
      await caller.sidebarFold.set({ projectId, groupKey: "doc-tasks", open: true });
      expect(await caller.sidebarFold.list({ projectId })).toEqual({
        folds: { "doc-kind:notes": false, "doc-tasks": true },
      });
      // Deleting the kind drops its fold.
      await caller.document.deleteKind({ projectId, id: kind.id });
      expect(await caller.sidebarFold.list({ projectId })).toEqual({
        folds: { "doc-tasks": true },
      });

      const stranger = await callerFor("fold-stranger");
      await expect(stranger.caller.sidebarFold.list({ projectId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        stranger.caller.sidebarFold.set({ projectId, groupKey: "doc-tasks", open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("stores loop group folds for the project's own loops only", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, userId, organizationId, project } = await setup("loop-folds");
      const projectId = project.id;
      const other = await makeProject(caller, organizationId, "q");
      const ownLoop = randomUUID();
      const foreignLoop = randomUUID();
      await getDb()
        .insert(projectLoops)
        .values([
          {
            id: ownLoop,
            accountId: organizationId,
            projectId,
            name: "Alerts",
            action: "create",
            createdBy: userId,
          },
          {
            id: foreignLoop,
            accountId: organizationId,
            projectId: other.id,
            name: "Elsewhere",
            action: "create",
            createdBy: userId,
          },
        ]);
      for (const groupKey of ["loop:", "loop:not-a-uuid", "loop-none:", "loop-none:email"]) {
        await expect(
          caller.sidebarFold.set({ projectId, groupKey, open: false }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      }
      await expect(
        caller.sidebarFold.set({ projectId, groupKey: `loop:${foreignLoop}`, open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.sidebarFold.set({ projectId, groupKey: `loop:${randomUUID()}`, open: false }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      await caller.sidebarFold.set({ projectId, groupKey: `loop:${ownLoop}`, open: false });
      await caller.sidebarFold.set({ projectId, groupKey: "loop-none:webhook", open: false });
      expect(await caller.sidebarFold.list({ projectId })).toEqual({
        folds: { [`loop:${ownLoop}`]: false, "loop-none:webhook": false },
      });
      // A soft-deleted loop still groups its tasks, so its fold stays writable.
      await getDb()
        .update(projectLoops)
        .set({ deletedAt: new Date() })
        .where(eq(projectLoops.id, ownLoop));
      await caller.sidebarFold.set({ projectId, groupKey: `loop:${ownLoop}`, open: true });
      expect((await caller.sidebarFold.list({ projectId })).folds[`loop:${ownLoop}`]).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.setLabel", () => {
  it("sets and clears a label, publishing only real changes", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, project } = await setup("set");
      const projectId = project.id;
      const label = await caller.taskLabel.create({ projectId, name: "Infra", description: "d" });
      const task = await makeTask(caller, projectId, "t");
      const start = await cardChangeCount(task.id);

      expect(await caller.task.setLabel({ projectId, taskId: task.id, labelId: label.id })).toEqual(
        { changed: true },
      );
      expect(await labelIdOf(task.id)).toBe(label.id);
      expect(must(await caller.task.entity({ projectId, id: task.id }), "entity").labelId).toBe(
        label.id,
      );
      expect(await cardChangeCount(task.id)).toBe(start + 1);

      expect(await caller.task.setLabel({ projectId, taskId: task.id, labelId: label.id })).toEqual(
        { changed: false },
      );
      expect(await cardChangeCount(task.id)).toBe(start + 1);

      await caller.task.setLabel({ projectId, taskId: task.id, labelId: null });
      expect(await labelIdOf(task.id)).toBeNull();
      expect(await cardChangeCount(task.id)).toBe(start + 2);

      // A label from another project of the same account is refused.
      const other = await makeProject(caller, organizationId, "other");
      const foreign = await caller.taskLabel.create({
        projectId: other.id,
        name: "Infra",
        description: "d",
      });
      await expect(
        caller.task.setLabel({ projectId, taskId: task.id, labelId: foreign.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const elsewhere = await makeTask(caller, other.id, "elsewhere");
      await expect(
        caller.task.setLabel({ projectId, taskId: elsewhere.id, labelId: label.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("labels goals and webhook-sourced regular tasks", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, project } = await setup("goal-label");
      const projectId = project.id;
      const label = await caller.taskLabel.create({ projectId, name: "Infra", description: "d" });
      const goal = await makeTask(caller, projectId, "g");
      await updateTaskPolicy(getDb(), goal.id, { kind: "goal" });
      await caller.task.setLabel({ projectId, taskId: goal.id, labelId: label.id });
      expect(await labelIdOf(goal.id)).toBe(label.id);

      const hook = await makeTask(caller, projectId, "a");
      await updateTaskPolicy(getDb(), hook.id, { kind: "regular", source: "webhook" });
      await caller.task.setLabel({ projectId, taskId: hook.id, labelId: label.id });
      expect(await labelIdOf(hook.id)).toBe(label.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("leaves Up next in the same write, and keeps it when the label is gone", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, userId, project } = await setup("leave");
      const projectId = project.id;
      const label = await caller.taskLabel.create({ projectId, name: "Infra", description: "d" });
      const gone = await caller.taskLabel.create({ projectId, name: "Gone", description: "d" });
      const task = await makeTask(caller, projectId, "t");
      await caller.upNext.add({ projectId, taskId: task.id });
      await caller.taskLabel.delete({ projectId, id: gone.id });

      await expect(
        caller.task.setLabel({ projectId, taskId: task.id, labelId: gone.id, leaveUpNext: true }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await caller.upNext.list({ projectId })).toEqual({ taskIds: [task.id] });

      await caller.task.setLabel({
        projectId,
        taskId: task.id,
        labelId: label.id,
        leaveUpNext: true,
      });
      expect(await caller.upNext.list({ projectId })).toEqual({ taskIds: [] });
      expect(await labelIdOf(task.id)).toBe(label.id);

      // Leaving Up next for the unlabeled group is a membership change alone.
      await caller.task.setLabel({ projectId, taskId: task.id, labelId: null });
      await caller.upNext.add({ projectId, taskId: task.id });
      await caller.task.setLabel({ projectId, taskId: task.id, labelId: null, leaveUpNext: true });
      const rows = await getDb()
        .select()
        .from(userTaskUpNext)
        .where(and(eq(userTaskUpNext.userId, userId), eq(userTaskUpNext.taskId, task.id)));
      expect(rows).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("taskSeen", () => {
  it("starts a created draft seen by its creator and tracks text edits", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, project } = await setup("seen");
      const projectId = project.id;
      const remote = await attachFixtureRepository(
        getDb(),
        { accountId: organizationId, projectId },
        DEFAULT_FIXTURE_REPOSITORY,
      );
      await seedPinnedGithubCredential(getDb(), organizationId, [remote]);
      const task = await makeTask(caller, projectId, "t");
      // The create response carries the seq the creator was marked seen at,
      // which their open sidebar patches into its seen list.
      expect(task.seenSeq).toBe(0);
      const seenSeq = async () =>
        (await caller.taskSeen.list({ projectId })).find((row) => row.taskId === task.id)?.seenSeq;
      const textSeq = async () =>
        must(await caller.task.entity({ projectId, id: task.id }), "entity").textSeq;

      expect(await textSeq()).toBe(0);
      expect(await seenSeq()).toBe(0);
      expect(isDraftUnseen({ phase: "setup", textSeq: await textSeq() }, await seenSeq())).toBe(
        false,
      );

      // A write that rewrites the same text, or touches no text, bumps nothing
      // and marks nothing.
      const same = await caller.task.update({ projectId, taskId: task.id, title: "t" });
      const [version] = await getDb()
        .select({ cardChangeSeq: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, task.id));
      const branch = await caller.task.update({
        projectId,
        taskId: task.id,
        baseBranch: "dev",
        expectedCardChangeSeq: must(version?.cardChangeSeq, "card version"),
      });
      expect([same.seenSeq, branch.seenSeq]).toEqual([null, null]);
      expect(await textSeq()).toBe(0);

      // The editor's own text edits leave the draft seen by them, and each
      // response carries the seq it was marked at.
      const renamed = await caller.task.update({ projectId, taskId: task.id, title: "renamed" });
      const briefed = await caller.task.update({ projectId, taskId: task.id, brief: "a brief" });
      const edited = await caller.task.update({ projectId, taskId: task.id, content: "new" });
      expect([renamed.seenSeq, briefed.seenSeq, edited.seenSeq]).toEqual([1, 2, 3]);
      expect(await textSeq()).toBe(3);
      expect(await seenSeq()).toBe(3);
      expect(isDraftUnseen({ phase: "setup", textSeq: 3 }, await seenSeq())).toBe(false);

      // Another member's edit marks only them.
      const other = await callerFor("seen-other");
      await getDb().insert(members).values({
        id: `member-seen-other`,
        organizationId,
        userId: other.userId,
        role: "member",
        createdAt: new Date(),
      });
      const theirs = await other.caller.task.update({
        projectId,
        taskId: task.id,
        content: "their content",
      });
      expect(theirs.seenSeq).toBe(4);
      expect(await textSeq()).toBe(4);
      expect(isDraftUnseen({ phase: "setup", textSeq: 4 }, await seenSeq())).toBe(true);

      // An agent edit (no user) marks nobody.
      await commitSetupTaskEdit(getDb(), {
        projectId,
        taskId: task.id,
        content: "agent content",
      });
      expect(await textSeq()).toBe(5);
      expect(await seenSeq()).toBe(3);
      const otherSeen = (await other.caller.taskSeen.list({ projectId })).find(
        (row) => row.taskId === task.id,
      )?.seenSeq;
      expect(otherSeen).toBe(4);

      // A number past the task's text clamps to it, and the mark never moves back.
      await caller.taskSeen.mark({ projectId, taskId: task.id, seq: 99 });
      expect(await seenSeq()).toBe(5);
      await caller.taskSeen.mark({ projectId, taskId: task.id, seq: 1 });
      expect(await seenSeq()).toBe(5);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks only tasks of the named project", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, organizationId, project } = await setup("seen-scope");
      const other = await makeProject(caller, organizationId, "other");
      const elsewhere = await makeTask(caller, other.id, "elsewhere");
      await expect(
        caller.taskSeen.mark({ projectId: project.id, taskId: elsewhere.id, seq: 0 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await caller.taskSeen.list({ projectId: project.id })).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.relatedChain", () => {
  it("walks archived ancestors nearest first", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const { caller, project } = await setup("chain");
      const projectId = project.id;
      const root = await makeTask(caller, projectId, "root");
      const parent = await makeTask(caller, projectId, "parent", root.id);
      const child = await makeTask(caller, projectId, "child", parent.id);
      for (const archived of [root, parent]) {
        await caller.task.updateStatus({
          projectId,
          id: archived.id,
          commandId: crypto.randomUUID(),
          action: { kind: "abandon", ownerKind: "task", ownerId: null },
        });
      }

      const chain = await caller.task.relatedChain({ projectId, taskId: child.id });
      expect(chain.map((link) => [link.id, link.number, link.title])).toEqual([
        [parent.id, parent.number, "parent"],
        [root.id, root.number, "root"],
      ]);
      expect(await caller.task.relatedChain({ projectId, taskId: root.id })).toEqual([]);

      // A cycle stops the walk at the first repeated task.
      await getDb().update(tasks).set({ relatedTaskId: child.id }).where(eq(tasks.id, root.id));
      const cyclic = await caller.task.relatedChain({ projectId, taskId: child.id });
      expect(cyclic.map((link) => link.id)).toEqual([parent.id, root.id]);

      const stranger = await callerFor("chain-stranger");
      await expect(
        stranger.caller.task.relatedChain({ projectId, taskId: child.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("personal sidebar actions do not join a task", () => {
  it("keeps seen, Up next and label actions outside participation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await setup("personal-owner");
      const peer = await callerFor("personal-peer");
      await db.insert(members).values({
        id: "personal-peer-member",
        organizationId: owner.organizationId,
        userId: peer.userId,
        role: "member",
        createdAt: new Date(),
      });
      const task = await makeTask(owner.caller, owner.project.id, "personal-task");
      const projectId = owner.project.id;
      await peer.caller.taskSeen.mark({ projectId, taskId: task.id, seq: 0 });
      await peer.caller.upNext.add({ projectId, taskId: task.id });
      const label = await peer.caller.taskLabel.create({
        projectId,
        name: "Personal",
        description: "A personal sidebar grouping",
      });
      await peer.caller.task.setLabel({ projectId, taskId: task.id, labelId: label.id });
      await peer.caller.task.setLabel({ projectId, taskId: task.id, labelId: null });
      await peer.caller.upNext.remove({ projectId, taskId: task.id });
      expect(
        await db
          .select({ userId: taskParticipants.userId, role: taskParticipants.role })
          .from(taskParticipants)
          .where(eq(taskParticipants.taskId, task.id)),
      ).toEqual([{ userId: owner.userId, role: "owner" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.setOwner", () => {
  async function participantsOf(taskId: string) {
    return getDb()
      .select({ userId: taskParticipants.userId, role: taskParticipants.role })
      .from(taskParticipants)
      .where(eq(taskParticipants.taskId, taskId))
      .orderBy(taskParticipants.role);
  }
  async function ownerOf(taskId: string) {
    const [row] = await getDb()
      .select({ createdBy: tasks.createdBy })
      .from(tasks)
      .where(eq(tasks.id, taskId));
    return row?.createdBy;
  }

  it("hands a setup task to a teammate and keeps the previous owner as a participant", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await setup("owner-from");
      const peer = await callerFor("owner-to");
      await db.insert(members).values({
        id: "owner-to-member",
        organizationId: owner.organizationId,
        userId: peer.userId,
        role: "member",
        createdAt: new Date(),
      });
      const projectId = owner.project.id;
      const task = await makeTask(owner.caller, projectId, "handed");

      expect(
        await owner.caller.task.setOwner({ projectId, taskId: task.id, userId: peer.userId }),
      ).toEqual({ changed: true });
      expect(await ownerOf(task.id)).toBe(peer.userId);
      expect(await participantsOf(task.id)).toEqual([
        { userId: peer.userId, role: "owner" },
        { userId: owner.userId, role: "participant" },
      ]);
      const entity = await owner.caller.task.entity({ projectId, id: task.id });
      expect(entity?.createdBy).toBe(peer.userId);
      expect(entity?.participantUserIds).toEqual([owner.userId, peer.userId].sort());

      const cards = await cardChangeCount(task.id);
      expect(
        await owner.caller.task.setOwner({ projectId, taskId: task.id, userId: peer.userId }),
      ).toEqual({ changed: false });
      expect(await cardChangeCount(task.id)).toBe(cards);

      // Handing it back promotes the earlier owner's participant row again.
      expect(
        await peer.caller.task.setOwner({ projectId, taskId: task.id, userId: owner.userId }),
      ).toEqual({ changed: true });
      expect(await ownerOf(task.id)).toBe(owner.userId);
      expect(await participantsOf(task.id)).toEqual([
        { userId: owner.userId, role: "owner" },
        { userId: peer.userId, role: "participant" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a non-member, a task out of setup, a goal child and an unknown task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await setup("owner-refusals");
      const outsider = await callerFor("owner-outsider");
      const projectId = owner.project.id;
      const task = await makeTask(owner.caller, projectId, "kept");

      await expect(
        owner.caller.task.setOwner({ projectId, taskId: task.id, userId: outsider.userId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      const goal = await makeTask(owner.caller, projectId, "goal-parent");
      const child = await makeTask(owner.caller, projectId, "goal-child");
      await db.update(tasks).set({ goalTaskId: goal.id }).where(eq(tasks.id, child.id));
      await db.insert(members).values({
        id: "owner-refusals-peer",
        organizationId: owner.organizationId,
        userId: outsider.userId,
        role: "member",
        createdAt: new Date(),
      });
      await expect(
        owner.caller.task.setOwner({ projectId, taskId: child.id, userId: outsider.userId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await installLegacyTaskStatusPreset(db, task.id, "running");
      await expect(
        owner.caller.task.setOwner({ projectId, taskId: task.id, userId: outsider.userId }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      await expect(
        owner.caller.task.setOwner({ projectId, taskId: "missing", userId: outsider.userId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect([await ownerOf(task.id), await ownerOf(child.id)]).toEqual([
        owner.userId,
        owner.userId,
      ]);
      expect(await participantsOf(task.id)).toEqual([{ userId: owner.userId, role: "owner" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
