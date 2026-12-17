import { findWireframeCitationInTransaction } from "@/server/engine/wireframe-attachments";
import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import {
  projectLinks,
  tasks,
  taskAttachments,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { associateWireframeWithTask, createWireframe } from "@/server/engine/wireframes";
import { reportFinding } from "@/server/engine/findings";
import {
  associateWireframeReferencesInTransaction,
  resolveMcpWireframeReadAuthority,
  resolveWireframeReadAuthority,
  type PreparedWireframeCitation,
} from "@/server/engine/wireframe-ref-ingress";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";

describe("wireframe ref ingress authority", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let host: ScaffoldResult;
  let target: ScaffoldResult;
  let middle: ScaffoldResult;
  let foreign: ScaffoldResult;
  let secondHostTaskId: string;
  let userId: string;
  let outsiderUserId: string;
  let command = 0;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    const mine = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wireframe-ingress@example.com",
      password: "password12345",
      handle: "wireframe-ingress",
      organizationHandle: "wireframe-ingress-org",
    });
    userId = mine.userId;
    host = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 100,
    });
    target = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 101,
    });
    middle = await scaffoldTask(db, {
      accountId: mine.organizationId,
      userId,
      taskNumber: 102,
    });
    secondHostTaskId = ulid();
    await db.insert(tasks).values(
      withTaskExecutionPolicy({
        id: secondHostTaskId,
        projectId: host.projectId,
        workflowId: host.workflowId,
        number: 103,
        slug: "second-host-task",
        title: "Second host task",
        content: "Wireframe citation destination",
        requirePlanApproval: false,
        createdBy: userId,
      }),
    );
    await seedTaskOwners(db);

    const outsider = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "wireframe-ingress-outsider@example.com",
      password: "password12345",
      handle: "wireframe-ingress-outsider",
      organizationHandle: "wireframe-ingress-outsider-org",
    });
    outsiderUserId = outsider.userId;
    foreign = await scaffoldTask(db, {
      accountId: outsider.organizationId,
      userId: outsider.userId,
      taskNumber: 104,
    });
  });

  afterAll(async () => destroyTestDatabase(pglite));

  function neutral(title: string) {
    const elements = createNeutralElements();
    const root = elements[0];
    if (!root) throw new Error("wireframe fixture has no root");
    root.name = title;
    return wireframeCopy(elements);
  }

  async function createDraft(project: ScaffoldResult, title: string) {
    command += 1;
    return createWireframe({
      db,
      actor: { kind: "human", projectId: project.projectId, userId: project.userId },
      document: neutral(title),
      command: {
        id: `wireframe-ingress-${String(command)}`,
        requestHash: command.toString(16).padStart(64, "0"),
      },
      rationale: "Fixture",
      sourceTaskId: project.taskId,
    });
  }

  async function cite(input: {
    taskId: string;
    actor: { kind: "human"; userId: string } | { kind: "agent" } | { kind: "provider" };
    markdown: string;
    selectedWireframeRefs?: readonly string[];
    preparedWireframeCitations?: readonly PreparedWireframeCitation[];
    preparedWireframeCitationsOnly?: boolean;
    acceptHeldWireframeCitations?: boolean;
  }) {
    return db.transaction((tx) =>
      associateWireframeReferencesInTransaction(tx, {
        kind: "author_controlled_wireframe_text",
        ...input,
      }),
    );
  }

  async function attach(project: ScaffoldResult, ref: string) {
    await db.transaction((tx) =>
      associateWireframeWithTask(tx, {
        projectId: project.projectId,
        taskId: project.taskId,
        ref,
      }),
    );
  }

  it("recognizes an exact foreign grant only for its recipient and revision", async () => {
    const draft = await createDraft(target, "Exact foreign citation");
    const id = ulid();
    const grant = {
      accountId: host.accountId,
      taskProjectId: host.projectId,
      taskId: host.taskId,
      sourceProjectId: target.projectId,
      wireframeId: draft.wireframeId,
    };
    await db.insert(taskAttachments).values({
      ...grant,
      id,
      kind: "wireframeRevision",
      wireframeRole: "citation",
      wireframeRevisionId: draft.id,
      independent: true,
    });
    const check = (taskId: string, requestedRevisionId: string | null) =>
      db.transaction((tx) =>
        findWireframeCitationInTransaction(tx, { ...grant, taskId, requestedRevisionId }),
      );
    await expect(check(host.taskId, draft.id)).resolves.toEqual({ id, taskId: host.taskId });
    await expect(check(host.taskId, null)).resolves.toBeNull();
    await expect(check(host.taskId, "different-revision")).resolves.toBeNull();
    await expect(check(secondHostTaskId, draft.id)).resolves.toBeNull();
    const mirrored = {
      taskId: host.taskId,
      actor: { kind: "provider" as const },
      markdown: draft.ref,
      acceptHeldWireframeCitations: true,
    };
    await expect(cite(mirrored)).resolves.toMatchObject([{ revisionId: draft.id }]);
    await expect(cite({ ...mirrored, markdown: draft.wire })).rejects.toThrow("unavailable");
    await expect(cite({ ...mirrored, taskId: secondHostTaskId })).rejects.toThrow("unavailable");
    await db.delete(taskAttachments).where(eq(taskAttachments.id, id));
    await expect(check(host.taskId, draft.id)).resolves.toBeNull();
    await expect(cite(mirrored)).rejects.toThrow("unavailable");
  });

  it("validates only the prepared destination, spelling and frozen revision without participation", async () => {
    const draft = await createDraft(target, "Prepared foreign citation");
    const localSkip = `unc://${host.projectSlug}/wireframe/999999`;
    const proof = {
      taskId: host.taskId,
      accountId: host.accountId,
      hostProjectId: host.projectId,
      value: draft.wire,
      target: {
        wireframeId: draft.wireframeId,
        wireframeProjectId: target.projectId,
        revisionId: draft.id,
      },
    };
    const input = {
      taskId: host.taskId,
      actor: { kind: "agent" as const },
      markdown: draft.wire,
      preparedWireframeCitations: [proof, { ...proof, value: localSkip, target: null }],
    };
    await expect(cite({ ...input, markdown: `${draft.wire} ${localSkip}` })).resolves.toMatchObject(
      [{ revisionId: draft.id, exactRef: draft.ref, linked: true }],
    );
    await expect(cite({ ...input, taskId: secondHostTaskId })).rejects.toThrow("unavailable");
    await expect(cite({ ...input, markdown: draft.ref })).rejects.toThrow("unavailable");
    await expect(
      cite({
        ...input,
        preparedWireframeCitations: [{ ...proof, target: { ...proof.target, revisionId: ulid() } }],
      }),
    ).rejects.toThrow("unavailable");
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(0);
  });

  it("uses only admitted eligible local human refs from best-effort external text", async () => {
    const eligible = await createDraft(host, "Eligible external citation");
    const skipped = await createDraft(host, "Skipped external citation");
    const unproved = await createDraft(host, "Unproved external citation");
    const foreign = await createDraft(target, "Unproved foreign external citation");
    const proof = {
      taskId: host.taskId,
      accountId: host.accountId,
      hostProjectId: host.projectId,
    };
    await expect(
      cite({
        taskId: host.taskId,
        actor: { kind: "human", userId },
        markdown: [eligible.wire, skipped.wire, unproved.wire, foreign.wire].join(" "),
        preparedWireframeCitationsOnly: true,
        preparedWireframeCitations: [
          {
            ...proof,
            value: eligible.wire,
            target: {
              wireframeId: eligible.wireframeId,
              wireframeProjectId: host.projectId,
              revisionId: eligible.id,
            },
          },
          { ...proof, value: skipped.wire, target: null },
        ],
      }),
    ).resolves.toMatchObject([{ exactRef: eligible.ref, linked: false }]);
    for (const [draft, count] of [
      [eligible, 1],
      [skipped, 0],
      [unproved, 0],
      [foreign, 0],
    ] as const) {
      const rows = await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId));
      expect(rows).toHaveLength(count);
      if (count) expect(rows[0]?.wireframeRole).toBe("participation");
    }
  });

  it("lets an account member attach an unassociated same-project draft", async () => {
    const draft = await createDraft(host, "Human draft");
    const results = await cite({
      taskId: host.taskId,
      actor: { kind: "human", userId },
      markdown: `Review ${draft.ref}`,
    });
    expect(results).toMatchObject([
      {
        value: draft.ref,
        wireframeId: draft.wireframeId,
        revisionId: draft.id,
        exactRef: draft.ref,
        linked: false,
      },
    ]);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(1);
  });

  it("requires an existing project attachment for agent and provider citations", async () => {
    const draft = await createDraft(host, "Unattached agent draft");
    for (const actor of [{ kind: "agent" as const }, { kind: "provider" as const }]) {
      await expect(cite({ taskId: secondHostTaskId, actor, markdown: draft.ref })).rejects.toThrow(
        "wireframe is unavailable",
      );
    }
    await cite({
      taskId: host.taskId,
      actor: { kind: "human", userId },
      markdown: draft.ref,
    });
    for (const actor of [{ kind: "agent" as const }, { kind: "provider" as const }]) {
      await expect(
        cite({ taskId: secondHostTaskId, actor, markdown: draft.wire }),
      ).resolves.toMatchObject([{ wireframeId: draft.wireframeId, linked: false }]);
    }
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(2);
  });

  it("freezes selected bare refs while prose keeps its current-revision spelling", async () => {
    const draft = await createDraft(host, "Structured ref");
    await attach(host, draft.ref);
    const [selected] = await cite({
      taskId: secondHostTaskId,
      actor: { kind: "agent" },
      markdown: `Compare ${draft.wire} in prose`,
      selectedWireframeRefs: [draft.wire],
    });
    expect(selected).toMatchObject({ value: draft.wire, exactRef: draft.ref });
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(2);
  });

  it("stores validation wireframe refs as exact revisions on another task", async () => {
    const draft = await createDraft(host, "Validation ref");
    await attach(host, draft.ref);
    const validationId = ulid();
    await db.insert(validations).values({
      id: validationId,
      projectId: host.projectId,
      number: 811,
      taskId: secondHostTaskId,
      kind: "plan",
      status: "running",
      attempt: 1,
      automatic: false,
      validatorAgentId: host.coordinator.id,
      validatorExecutionGeneration: 1,
      requesterKind: "system",
    });
    await reportFinding(db, {
      validationId,
      callerAgentId: host.coordinator.id,
      commandId: "wireframe-structured-finding",
      severity: "MAJOR",
      title: "Review the wireframe",
      detail: `The prose keeps ${draft.wire} current.`,
      refs: [draft.wire],
    });
    const [finding] = await db
      .select({ refs: validationFindings.refs, detail: validationFindings.detail })
      .from(validationFindings)
      .where(eq(validationFindings.validationId, validationId));
    expect(finding).toMatchObject({
      refs: [{ kind: "wireframeRevision", id: draft.id, ref: draft.ref }],
      detail: `The prose keeps ${draft.wire} current.`,
    });
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(2);
  });

  it("rolls all associations back when one ref is unavailable", async () => {
    const draft = await createDraft(host, "Rollback draft");
    await expect(
      cite({
        taskId: secondHostTaskId,
        actor: { kind: "human", userId },
        markdown: `${draft.ref} and unc://${host.projectSlug}/wireframe/2147483647`,
      }),
    ).rejects.toThrow("wireframe is unavailable");
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, draft.wireframeId)),
    ).toHaveLength(0);
  });

  it("allows direct outgoing linked reads without writing a target association", async () => {
    const linked = await createDraft(target, "Linked target");
    await attach(target, linked.ref);
    const linkId = ulid();
    await db.insert(projectLinks).values({
      id: linkId,
      accountId: host.accountId,
      sourceProjectId: host.projectId,
      targetProjectId: target.projectId,
    });

    const results = await cite({
      taskId: secondHostTaskId,
      actor: { kind: "agent" },
      markdown: linked.wire,
    });
    expect(results).toMatchObject([
      {
        wireframeId: linked.wireframeId,
        wireframeProjectId: target.projectId,
        exactRef: linked.ref,
        linked: true,
      },
    ]);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.wireframeId, linked.wireframeId)),
    ).toMatchObject([{ taskProjectId: target.projectId, taskId: target.taskId }]);
    await expect(
      resolveWireframeReadAuthority(db, {
        hostProjectId: host.projectId,
        accountId: host.accountId,
        ref: linked.ref,
      }),
    ).resolves.toMatchObject({ linked: true, revisionId: linked.id });

    await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
    await expect(
      resolveWireframeReadAuthority(db, {
        hostProjectId: host.projectId,
        accountId: host.accountId,
        ref: linked.ref,
      }),
    ).rejects.toThrow("wireframe is unavailable");
  });

  it("rejects reverse, transitive, foreign-account, and unattached linked refs", async () => {
    const attachedTarget = await createDraft(target, "Direction target");
    await attach(target, attachedTarget.ref);
    await db.insert(projectLinks).values([
      {
        id: ulid(),
        accountId: host.accountId,
        sourceProjectId: target.projectId,
        targetProjectId: host.projectId,
      },
      {
        id: ulid(),
        accountId: host.accountId,
        sourceProjectId: host.projectId,
        targetProjectId: middle.projectId,
      },
      {
        id: ulid(),
        accountId: host.accountId,
        sourceProjectId: middle.projectId,
        targetProjectId: target.projectId,
      },
    ]);
    for (const ref of [attachedTarget.ref, (await createDraft(foreign, "Foreign")).ref]) {
      await expect(
        cite({ taskId: host.taskId, actor: { kind: "agent" }, markdown: ref }),
      ).rejects.toThrow("wireframe is unavailable");
    }

    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: host.accountId,
      sourceProjectId: host.projectId,
      targetProjectId: target.projectId,
    });
    const unattached = await createDraft(target, "Linked draft");
    await expect(
      cite({ taskId: host.taskId, actor: { kind: "human", userId }, markdown: unattached.ref }),
    ).rejects.toThrow("wireframe is unavailable");
  });

  it("derives human membership from the locked task account", async () => {
    const draft = await createDraft(host, "Member-only draft");
    await expect(
      cite({
        taskId: host.taskId,
        actor: { kind: "human", userId: outsiderUserId },
        markdown: draft.ref,
      }),
    ).rejects.toThrow("wireframe is unavailable");
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, host.taskId),
            eq(taskAttachments.wireframeId, draft.wireframeId),
          ),
        ),
    ).toHaveLength(0);
  });

  it("pins MCP reads to the session host instead of its advisory scope", async () => {
    const attached = await createDraft(host, "Host read");
    await attach(host, attached.ref);
    const session = buildMcpSession(host, "worker", {
      scopeProjectId: target.projectId,
    });

    await expect(
      resolveMcpWireframeReadAuthority(db, session, attached.ref),
    ).resolves.toMatchObject({
      wireframeId: attached.wireframeId,
      wireframeProjectId: host.projectId,
      linked: false,
    });
  });
});
