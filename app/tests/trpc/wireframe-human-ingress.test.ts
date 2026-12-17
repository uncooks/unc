import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { getAuth } from "@/server/auth/auth";
import { taskAttachments, tasks } from "@/server/db/schema";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

describe("authenticated browser wireframe ref ingress", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let sequence = 0;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => destroyTestDatabase(pglite));

  async function fixture() {
    sequence += 1;
    const identity = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: `wireframe-human-${String(sequence)}@example.com`,
      password: "password12345",
      handle: `wireframe-human-${String(sequence)}`,
      organizationHandle: `wireframe-human-org-${String(sequence)}`,
    });
    const scaffold = await scaffoldTask(db, {
      accountId: identity.organizationId,
      userId: identity.userId,
      taskStatus: "created",
      withWorker: false,
    });
    const elements = createNeutralElements();
    const root = elements[0];
    if (!root) throw new Error("wireframe fixture has no root");
    root.name = `Draft ${String(sequence)}`;
    const draft = await createWireframe({
      db,
      actor: {
        kind: "human",
        projectId: scaffold.projectId,
        userId: identity.userId,
      },
      document: wireframeCopy(elements),
      command: {
        id: crypto.randomUUID(),
        requestHash: sequence.toString(16).padStart(64, "0"),
      },
      rationale: "Browser ingress fixture",
    });
    const ctx = await createTRPCContext(identity.headers);
    ctx.db = db;
    return { caller: appRouter.createCaller(ctx), identity, scaffold, draft };
  }

  it("rolls task creation and its earlier association back when a later ref is unavailable", async () => {
    const f = await fixture();
    const before = await db.select({ id: tasks.id }).from(tasks);

    await expect(
      f.caller.task.create({
        projectId: f.scaffold.projectId,
        slug: `wireframe-rollback-${String(sequence)}`,
        title: "Wireframe rollback",
        content: `${f.draft.ref}\nunc://${f.scaffold.projectSlug}/wireframe/2147483647`,
      }),
    ).rejects.toThrow("wireframe is unavailable");

    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(before.length);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, f.draft.wireframeId)),
    ).toEqual([]);
  });

  it("admits a chat citation without extending wireframe participation across projects", async () => {
    const f = await fixture();
    await f.caller.task.update({
      projectId: f.scaffold.projectId,
      taskId: f.scaffold.taskId,
      content: f.draft.ref,
    });
    const recipient = await scaffoldTask(db, {
      accountId: f.scaffold.accountId,
      userId: f.scaffold.userId,
      withWorker: false,
    });
    const chat = {
      projectId: recipient.projectId,
      taskId: recipient.taskId,
      commandId: crypto.randomUUID(),
    };
    await expect(
      f.caller.task.sendCoordinatorInput({
        ...chat,
        text: `${f.draft.ref} and unc://${f.scaffold.projectSlug}/wireframe/2147483647`,
      }),
    ).rejects.toThrow("wireframe is unavailable");
    const rows = () =>
      db.select().from(taskAttachments).where(eq(taskAttachments.wireframeId, f.draft.wireframeId));
    expect(await rows()).toMatchObject([
      {
        taskId: f.scaffold.taskId,
        wireframeRole: "participation",
        setup: true,
        independent: false,
      },
    ]);

    await expect(
      f.caller.task.sendCoordinatorInput({
        ...chat,
        commandId: crypto.randomUUID(),
        text: `Compare ${f.draft.ref}.`,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(await rows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: recipient.taskId,
          wireframeRole: "citation",
          sourceProjectId: f.scaffold.projectId,
          independent: true,
        }),
      ]),
    );
    expect((await rows()).filter(({ taskId }) => taskId === recipient.taskId)).toHaveLength(1);
  });

  it("drops a setup association when later task text removes the ref", async () => {
    const f = await fixture();

    await f.caller.task.update({
      projectId: f.scaffold.projectId,
      taskId: f.scaffold.taskId,
      content: `Implement ${f.draft.ref}`,
    });
    await f.caller.task.update({
      projectId: f.scaffold.projectId,
      taskId: f.scaffold.taskId,
      content: "Implement the approved layout.",
    });

    expect(
      await db
        .select({ taskId: taskAttachments.taskId })
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, f.draft.wireframeId)),
    ).toEqual([]);
  });
  it.each([true, false])(
    "preserves independent participation across setup removal (first: %s)",
    async (first) => {
      const f = await fixture();
      const independent = () =>
        db.transaction((tx) =>
          associateWireframeWithTask(tx, {
            projectId: f.scaffold.projectId,
            taskId: f.scaffold.taskId,
            ref: f.draft.ref,
          }),
        );
      if (first) await independent();
      await f.caller.task.update({
        projectId: f.scaffold.projectId,
        taskId: f.scaffold.taskId,
        content: `Implement ${f.draft.ref}`,
      });
      if (!first) await independent();
      await f.caller.task.update({
        projectId: f.scaffold.projectId,
        taskId: f.scaffold.taskId,
        content: "",
      });
      const rows = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, f.draft.wireframeId));
      expect(rows).toMatchObject([
        { wireframeRole: "participation", setup: false, independent: true },
      ]);
    },
  );
});
