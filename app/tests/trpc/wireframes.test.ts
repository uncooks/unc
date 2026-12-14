import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "@/server/auth/auth";
import { createWireframe, wireframeCopy } from "@/lib/wireframe/model";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { createWireframe as persistWireframe } from "@/server/engine/wireframes";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";

describe("wireframe router", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let project: ScaffoldResult;
  let caller: ReturnType<typeof appRouter.createCaller>;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const mine = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wireframe-router@example.com",
      password: "password12345",
      handle: "wireframe-router",
      organizationHandle: "wireframe-router-org",
    });
    project = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId: mine.userId,
      taskNumber: 80,
    });
    const ctx = await createTRPCContext(mine.headers);
    ctx.db = db;
    caller = appRouter.createCaller(ctx);
  });

  afterAll(async () => destroyTestDatabase(pglite));

  function document(title: string) {
    const elements = createWireframe();
    const root = elements[0];
    if (!root) throw new Error("wireframe fixture has no root");
    root.name = title;
    return wireframeDocumentSchema.parse(wireframeCopy(elements));
  }

  it("creates, revises, reads, pages history, lists recovery, and discards", async () => {
    const created = await caller.wireframe.create({
      projectId: project.projectId,
      document: document("Router sketch"),
      commandId: "95a70184-59e3-4de3-8e0b-b326b545b46d",
      rationale: "Draft",
    });
    expect(created.ref).toBe(`unc://${project.projectSlug}/wireframe/1-1`);

    const replay = await caller.wireframe.create({
      projectId: project.projectId,
      document: document("Router sketch"),
      commandId: "95a70184-59e3-4de3-8e0b-b326b545b46d",
      rationale: "Draft",
    });
    expect(replay.id).toBe(created.id);
    await expect(
      caller.wireframe.create({
        projectId: project.projectId,
        document: document("Changed create payload"),
        commandId: "95a70184-59e3-4de3-8e0b-b326b545b46d",
        rationale: "Draft",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const revised = await caller.wireframe.revise({
      projectId: project.projectId,
      baseRef: created.ref,
      document: document("Router revision"),
      commandId: "9d7b0817-b39b-444e-80b4-8d4d179166c7",
      rationale: "Rename",
    });
    expect(revised.version).toBe(2);
    const reviseReplay = await caller.wireframe.revise({
      projectId: project.projectId,
      baseRef: created.ref,
      document: document("Router revision"),
      commandId: "9d7b0817-b39b-444e-80b4-8d4d179166c7",
      rationale: "Rename",
    });
    expect(reviseReplay.id).toBe(revised.id);
    await expect(
      caller.wireframe.revise({
        projectId: project.projectId,
        baseRef: created.ref,
        document: document("Changed revision payload"),
        commandId: "9d7b0817-b39b-444e-80b4-8d4d179166c7",
        rationale: "Rename",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller.wireframe.revise({
        projectId: project.projectId,
        baseRef: created.ref,
        document: document("Stale"),
        commandId: "6bbc99ff-dddb-40e2-aad4-b83d741359ff",
        rationale: "Stale",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      caller.wireframe.get({ projectId: project.projectId, ref: created.ref }),
    ).resolves.toMatchObject({ title: "Router sketch", version: 1 });
    const history = await caller.wireframe.listRevisions({
      projectId: project.projectId,
      ref: created.wire,
      limit: 1,
    });
    expect(history.items).toHaveLength(1);
    expect(history.nextCursor).toBe(2);
    const recovery = await caller.wireframe.listUnattached({
      projectId: project.projectId,
      limit: 20,
    });
    expect(recovery.items[0]).toMatchObject({ ref: revised.ref, title: "Router revision" });
    await expect(
      caller.wireframe.discard({ projectId: project.projectId, currentRef: revised.ref }),
    ).resolves.toEqual({ discarded: true, ref: revised.ref });
  });
  it("reads large agent-authored palettes while bounding browser document input", async () => {
    const styled = document("Large palette");
    const colors = Object.fromEntries(
      Array.from({ length: 257 }, (_, index) => [`color${String(index)}`, "#ffffff"]),
    );
    styled.theme = {
      colors,
      typography: {
        fontFamily: "inter",
        fontSize: 14,
        fontWeight: 400,
        lineHeight: 1.5,
        letterSpacing: 0,
      },
      components: {
        root: { backgroundColor: "$color0" },
        container: { backgroundColor: "$color0" },
      },
    };
    const created = await persistWireframe({
      db,
      actor: {
        kind: "agent",
        projectId: project.projectId,
        taskId: project.taskId,
        agentId: project.coordinator.id,
      },
      document: styled,
      command: { id: crypto.randomUUID(), requestHash: "a".repeat(64) },
      rationale: "Styled palette",
    });
    await expect(
      caller.wireframe.get({ projectId: project.projectId, ref: created.ref }),
    ).resolves.toMatchObject({ document: { theme: { colors } } });
    await expect(
      caller.wireframe.create({
        projectId: project.projectId,
        document: styled,
        commandId: crypto.randomUUID(),
        rationale: "Create",
      }),
    ).rejects.toThrow("At most 256 record keys");
    await expect(
      caller.wireframe.revise({
        projectId: project.projectId,
        baseRef: created.ref,
        document: styled,
        commandId: crypto.randomUUID(),
        rationale: "Revise",
      }),
    ).rejects.toThrow("At most 256 record keys");
  });
});
