import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { taskAttachments, wireframeRevisions, wireframes } from "@/server/db/schema";
import {
  associateWireframeWithTask,
  commitPresentedWireframe,
  createWireframe,
  discardUnattachedWireframe,
  getWireframeRevision,
  listUnattachedWireframes,
  listWireframeRevisions,
  reviseWireframe,
  WireframeConflictError,
  WireframeNotFoundError,
  WireframeValidationError,
} from "@/server/engine/wireframes";
import {
  createElement,
  createWireframe as createNeutralElements,
  wireframeCopy,
} from "@/lib/wireframe/model";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";

describe("wireframe revision engine", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let project: ScaffoldResult;
  let sibling: ScaffoldResult;
  let userId: string;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const mine = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wireframe-engine@example.com",
      password: "password12345",
      handle: "wireframe-engine",
      organizationHandle: "wireframe-engine-org",
    });
    userId = mine.userId;
    project = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 70,
    });
    sibling = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 71,
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  function neutral(title = "Untitled wireframe") {
    const elements = createNeutralElements();
    const root = elements[0];
    if (!root) throw new Error("neutral fixture has no root");
    root.name = title;
    return wireframeCopy(elements);
  }

  async function create(commandId: string, title = "Untitled wireframe") {
    return createWireframe({
      db,
      actor: { kind: "human", projectId: project.projectId, userId },
      document: neutral(title),
      command: { id: commandId, requestHash: "a".repeat(64) },
      rationale: "Initial sketch",
      sourceTaskId: project.taskId,
    });
  }

  it("creates canonical neutral revisions and replays a completed command", async () => {
    const first = await create("create-replay");
    expect(first.ref).toBe(`unc://${project.projectSlug}/wireframe/1-1`);
    expect(first.appearanceState).toBe("neutral");
    expect(first.contentHash).toMatch(/^[\da-f]{64}$/);
    expect(first.canonicalJson).toMatch(/^\{"elements":/);

    const replay = await create("create-replay");
    expect(replay.id).toBe(first.id);
    await expect(
      createWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        document: neutral("Changed"),
        command: { id: "create-replay", requestHash: "b".repeat(64) },
        rationale: "Changed payload",
      }),
    ).rejects.toBeInstanceOf(WireframeConflictError);

    const [counts] = await db
      .select({ identities: count(wireframes.id), revisions: count(wireframeRevisions.id) })
      .from(wireframes)
      .leftJoin(wireframeRevisions, eq(wireframeRevisions.wireframeId, wireframes.id));
    expect(counts).toMatchObject({ identities: 1, revisions: 1 });
  });

  it("allows one exact-base revision and returns historical revisions", async () => {
    const base = await create("create-cas", "Checkout");
    const next = neutral("Checkout flow");
    const attempts = await Promise.allSettled([
      reviseWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        baseRef: base.ref,
        document: next,
        command: { id: "revise-cas-a", requestHash: "c".repeat(64) },
        rationale: "Rename",
      }),
      reviseWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        baseRef: base.ref,
        document: neutral("Other winner"),
        command: { id: "revise-cas-b", requestHash: "d".repeat(64) },
        rationale: "Competing rename",
      }),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    const rejected = attempts.find((attempt) => attempt.status === "rejected");
    if (rejected?.status !== "rejected") throw new Error("expected one rejected revision");
    expect(rejected.reason).toBeInstanceOf(WireframeConflictError);

    const historic = await getWireframeRevision(db, {
      projectId: project.projectId,
      ref: base.ref,
    });
    expect(historic.title).toBe("Checkout");
    const history = await listWireframeRevisions(db, {
      projectId: project.projectId,
      ref: base.wire,
      limit: 1,
    });
    expect(history.items).toHaveLength(1);
    expect(history.nextCursor).toBe(2);
    const older = await listWireframeRevisions(db, {
      projectId: project.projectId,
      ref: base.wire,
      beforeVersion: history.nextCursor ?? undefined,
      limit: 1,
    });
    expect(older.items[0]?.ref).toBe(base.ref);
  });

  it("rejects human styling, foreign project reads, and invalid source tasks", async () => {
    const styled = neutral("Styled by a person");
    styled.theme = { typography: { fontFamily: "inter" } };
    await expect(
      createWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        document: styled,
        command: { id: "human-style", requestHash: "e".repeat(64) },
        rationale: "Style",
      }),
    ).rejects.toBeInstanceOf(WireframeValidationError);

    const created = await create("isolation", "Isolated");
    await expect(
      getWireframeRevision(db, { projectId: sibling.projectId, ref: created.ref }),
    ).rejects.toBeInstanceOf(WireframeNotFoundError);
    await expect(
      createWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        document: neutral(),
        command: { id: "bad-source", requestHash: "f".repeat(64) },
        rationale: "Wrong task",
        sourceTaskId: sibling.taskId,
      }),
    ).rejects.toBeInstanceOf(WireframeValidationError);
  });

  it("keeps a cited draft recoverable but refuses to discard it", async () => {
    const draft = await create("pinned-draft", "Pinned draft");
    await db.insert(taskAttachments).values({
      id: "wireframe-draft-citation",
      accountId: project.accountId,
      taskId: project.taskId,
      taskProjectId: project.projectId,
      sourceProjectId: project.projectId,
      kind: "wireframeRevision",
      wireframeId: draft.wireframeId,
      wireframeRevisionId: draft.id,
      wireframeRole: "citation",
      setup: true,
    });
    const recovered = await listUnattachedWireframes(db, {
      projectId: project.projectId,
      limit: 50,
    });
    expect(recovered.items.some(({ id }) => id === draft.wireframeId)).toBe(true);
    await expect(
      discardUnattachedWireframe(db, {
        projectId: project.projectId,
        currentRef: draft.ref,
      }),
    ).rejects.toBeInstanceOf(WireframeConflictError);
  });

  it("requires a complete first agent appearance and preserves it across human revisions", async () => {
    const base = await create("appearance-base", "Appearance");
    await db.transaction((tx) =>
      associateWireframeWithTask(tx, {
        projectId: project.projectId,
        taskId: project.taskId,
        ref: base.ref,
      }),
    );
    const incomplete = neutral("Appearance styled");
    incomplete.theme = { typography: { fontFamily: "inter" } };
    await expect(
      reviseWireframe({
        db,
        actor: {
          kind: "agent",
          projectId: project.projectId,
          agentId: project.coordinator.id,
          taskId: project.taskId,
        },
        baseRef: base.ref,
        document: incomplete,
        command: { id: "appearance-incomplete", requestHash: "2".repeat(64) },
        rationale: "Apply app styling",
      }),
    ).rejects.toBeInstanceOf(WireframeValidationError);

    const styled = neutral("Appearance styled");
    styled.theme = {
      colors: { surface: "#ffffff" },
      typography: {
        fontFamily: "inter",
        fontSize: 14,
        fontWeight: 400,
        lineHeight: 1.5,
        letterSpacing: 0,
      },
      components: {
        root: { backgroundColor: "$surface" },
        container: { backgroundColor: "$surface" },
      },
    };
    const agentRevision = await reviseWireframe({
      db,
      actor: {
        kind: "agent",
        projectId: project.projectId,
        agentId: project.coordinator.id,
        taskId: project.taskId,
      },
      baseRef: base.ref,
      document: styled,
      command: { id: "appearance-agent", requestHash: "3".repeat(64) },
      rationale: "Apply app styling",
    });
    expect(agentRevision.appearanceState).toBe("styled");

    const human = structuredClone(styled);
    human.title = "Appearance renamed";
    const root = human.elements[0];
    if (!root) throw new Error("styled fixture has no root");
    root.name = human.title;
    human.elements.push(createElement("checkbox", root.id, "human-checkbox"));
    const humanRevision = await reviseWireframe({
      db,
      actor: { kind: "human", projectId: project.projectId, userId },
      baseRef: agentRevision.ref,
      document: human,
      command: { id: "appearance-human", requestHash: "4".repeat(64) },
      rationale: "Rename",
    });
    expect(humanRevision).toMatchObject({ appearanceState: "styled", title: "Appearance renamed" });
    const second = structuredClone(humanRevision.document);
    const checkbox = second.elements.find((element) => element.id === "human-checkbox");
    if (checkbox?.type !== "checkbox") throw new Error("checkbox missing");
    checkbox.text = "Updated label";
    await expect(
      reviseWireframe({
        db,
        actor: { kind: "human", projectId: project.projectId, userId },
        baseRef: humanRevision.ref,
        document: second,
        command: { id: "appearance-human-next", requestHash: "5".repeat(64) },
        rationale: "Edit neutral control",
      }),
    ).resolves.toMatchObject({ appearanceState: "styled" });
  });

  it("keeps unattached human recovery drafts unavailable to agents", async () => {
    const draft = await create("unattached-agent-denied", "Private draft");
    await expect(
      reviseWireframe({
        db,
        actor: {
          kind: "agent",
          projectId: project.projectId,
          agentId: project.coordinator.id,
          taskId: project.taskId,
        },
        baseRef: draft.ref,
        document: neutral("Agent edit"),
        command: { id: "unattached-agent-edit", requestHash: "6".repeat(64) },
        rationale: "Should not reach draft",
      }),
    ).rejects.toBeInstanceOf(WireframeNotFoundError);
    expect(
      (await getWireframeRevision(db, { projectId: project.projectId, ref: draft.ref })).version,
    ).toBe(1);
  });

  it("rolls an agent presentation back if its task association cannot be inserted", async () => {
    const document = neutral("Atomic presentation");
    document.theme = {
      colors: { surface: "#ffffff" },
      typography: {
        fontFamily: "inter",
        fontSize: 14,
        fontWeight: 400,
        lineHeight: 1.5,
        letterSpacing: 0,
      },
      components: {
        root: { backgroundColor: "$surface" },
        container: { backgroundColor: "$surface" },
      },
    };
    const beforeIdentities = await db.select({ value: count() }).from(wireframes);
    const beforeRevisions = await db.select({ value: count() }).from(wireframeRevisions);
    await pglite.exec(`
      CREATE FUNCTION refuse_wireframe_attachment() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'forced wireframe attachment failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse_wireframe_attachment
      BEFORE INSERT ON task_attachments
      FOR EACH ROW EXECUTE FUNCTION refuse_wireframe_attachment();
    `);
    try {
      await expect(
        commitPresentedWireframe(db, {
          projectId: project.projectId,
          agentId: project.coordinator.id,
          taskId: project.taskId,
          commandId: "presentation-attachment-failure",
          rationale: "Test atomic publication",
          contents: JSON.stringify(document),
        }),
      ).rejects.toThrow();
      expect(await db.select({ value: count() }).from(wireframes)).toEqual(beforeIdentities);
      expect(await db.select({ value: count() }).from(wireframeRevisions)).toEqual(beforeRevisions);
    } finally {
      await pglite.exec(`
        DROP TRIGGER IF EXISTS refuse_wireframe_attachment ON task_attachments;
        DROP FUNCTION IF EXISTS refuse_wireframe_attachment();
      `);
    }
    const committed = await commitPresentedWireframe(db, {
      projectId: project.projectId,
      agentId: project.coordinator.id,
      taskId: project.taskId,
      commandId: "presentation-attachment-failure",
      rationale: "Test atomic publication",
      contents: JSON.stringify(document),
    });
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, committed.wireframeId)),
    ).toHaveLength(1);
  });

  it("pages unattached identities, associates once, and discards only with a current witness", async () => {
    const first = await create("recover-a", "Recover A");
    const second = await create("recover-b", "Recover B");
    const page = await listUnattachedWireframes(db, { projectId: project.projectId, limit: 1 });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    const nextPage = await listUnattachedWireframes(db, {
      projectId: project.projectId,
      limit: 1,
      ...(page.nextCursor === null ? {} : { cursor: page.nextCursor }),
    });
    expect(nextPage.items[0]?.id).not.toBe(page.items[0]?.id);

    await db.transaction(async (tx) => {
      await associateWireframeWithTask(tx, {
        projectId: project.projectId,
        taskId: project.taskId,
        ref: first.ref,
      });
      await associateWireframeWithTask(tx, {
        projectId: project.projectId,
        taskId: project.taskId,
        ref: first.wire,
      });
    });
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, first.wireframeId)),
    ).toHaveLength(1);
    await expect(
      discardUnattachedWireframe(db, { projectId: project.projectId, currentRef: first.ref }),
    ).rejects.toBeInstanceOf(WireframeConflictError);

    const revised = await reviseWireframe({
      db,
      actor: { kind: "human", projectId: project.projectId, userId },
      baseRef: second.ref,
      document: neutral("Recover B2"),
      command: { id: "recover-b-revise", requestHash: "1".repeat(64) },
      rationale: "Rename",
    });
    await expect(
      discardUnattachedWireframe(db, { projectId: project.projectId, currentRef: second.ref }),
    ).rejects.toBeInstanceOf(WireframeConflictError);
    await expect(
      discardUnattachedWireframe(db, { projectId: project.projectId, currentRef: revised.ref }),
    ).resolves.toEqual({ discarded: true, ref: revised.ref });
  });
});

it("enrolls human wireframe creation and revision actors but not task-less drafts", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const s = await scaffoldTask(db, { withWorker: false });
    const creator = await createParticipationPeer(db, s.accountId);
    const editor = await createParticipationPeer(db, s.accountId);
    const elements = createNeutralElements();
    const baseInput = {
      db,
      actor: { kind: "human" as const, projectId: s.projectId, userId: creator },
      document: wireframeCopy(elements),
      rationale: "Sketch the shared view.",
    };
    await createWireframe({
      ...baseInput,
      command: { id: crypto.randomUUID(), requestHash: "a".repeat(64) },
    });
    await expectTaskParticipation(db, s.taskId, s.userId);
    const request = {
      ...baseInput,
      command: { id: crypto.randomUUID(), requestHash: "b".repeat(64) },
      sourceTaskId: s.taskId,
    };
    const created = await createWireframe(request);
    await createWireframe(request);
    await expectTaskParticipation(db, s.taskId, s.userId, [creator]);
    const root = elements[0];
    if (!root) throw new Error("wireframe root missing");
    root.name = "Revised view";
    await reviseWireframe({
      ...baseInput,
      actor: { kind: "human", projectId: s.projectId, userId: editor },
      baseRef: created.ref,
      document: wireframeCopy(elements),
      command: { id: crypto.randomUUID(), requestHash: "c".repeat(64) },
    });
    await expectTaskParticipation(db, s.taskId, s.userId, [creator, editor]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});
