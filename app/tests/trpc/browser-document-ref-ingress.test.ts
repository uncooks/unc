import { observeCreation } from "../helpers/creation-publication";
import * as documentAttachments from "@/server/engine/document-attachments";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";

import { formatTaskRef } from "@/lib/unc-ref";
import { activeTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { getAuth } from "@/server/auth/auth";
import {
  events,
  pendingAgentInputs,
  projectLinks,
  taskAttachments,
  taskCardChanges,
  tasks,
} from "@/server/db/schema";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

interface BrowserFixture {
  caller: ReturnType<typeof appRouter.createCaller>;
  orchestration: ReturnType<typeof taskOrchestrationRouter.createCaller>;
  identity: Awaited<ReturnType<typeof signUpAndCreateOrganization>>;
  accountSlug: string;
  source: Awaited<ReturnType<typeof scaffoldTask>>;
  host: Awaited<ReturnType<typeof scaffoldTask>>;
  document: Awaited<ReturnType<typeof createDocumentAsHuman>>;
  revisionTwo: Awaited<ReturnType<typeof saveDocumentAsHuman>>;
}

let fixtureNumber = 0;

async function browserFixture(db: TestDb, hostStatus: "created" | "running" = "created") {
  fixtureNumber += 1;
  const suffix = String(fixtureNumber);
  const accountSlug = `browser-docs-${suffix}`;
  const identity = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: `browser-docs-${suffix}@example.com`,
    password: "password12345",
    handle: `browser-docs-${suffix}`,
    organizationHandle: accountSlug,
  });
  const source = await scaffoldTask(db, {
    accountId: identity.organizationId,
    userId: identity.userId,
    taskNumber: 1,
    taskSlug: `source-${suffix}`,
    withWorker: false,
  });
  const host = await scaffoldTask(db, {
    accountId: identity.organizationId,
    userId: identity.userId,
    taskNumber: 1,
    taskSlug: `host-${suffix}`,
    taskStatus: hostStatus,
    withWorker: false,
  });
  const document = await createDocumentAsHuman(
    db,
    { projectId: source.projectId, userId: identity.userId },
    {
      placement: "library",
      title: `Ingress document ${suffix}`,
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "# Revision one",
      rationale: "Create browser ingress coverage.",
    },
  );
  const revisionTwo = await saveDocumentAsHuman(
    db,
    { projectId: source.projectId, userId: identity.userId },
    {
      documentId: document.id,
      version: document.version,
      title: document.title,
      kind: document.kind,
      body: "# Revision two",
      rationale: "Create a newer revision for bare-ref coverage.",
    },
  );
  const ctx = await createTRPCContext(identity.headers);
  ctx.db = db;
  return {
    caller: appRouter.createCaller(ctx),
    orchestration: taskOrchestrationRouter.createCaller(ctx),
    identity,
    accountSlug,
    source,
    host,
    document,
    revisionTwo,
  } satisfies BrowserFixture;
}

describe("authenticated browser document ref ingress", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => destroyTestDatabase(pglite));

  it("grants cross-project bare and exact selections through create and createQuick", async () => {
    const f = await browserFixture(db);
    const bareRef = f.document.wire;
    const observed = observeCreation(f.host);
    const expectInitialPublication = async (task: { id: string; cardChangeSeq: number | null }) => {
      observed.expectCreated(task.id, [f.host.projectId]);
      const frame = observed.signals.find(
        (signal) => signal.type === "TaskEntityChanged" && signal.taskId === task.id,
      );
      if (frame?.type !== "TaskEntityChanged") throw new Error("creation frame missing");
      expect(frame.lazySlices).toContain("documents");
      expect(frame.toVersion).toBe(task.cardChangeSeq);
      expect(
        await db
          .select({ cardChangeSeq: taskCardChanges.cardChangeSeq })
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, task.id)),
      ).toEqual([{ cardChangeSeq: task.cardChangeSeq }]);
    };

    const full = await f.caller.task.create({
      projectId: f.host.projectId,
      slug: `full-${String(fixtureNumber)}`,
      title: "Full task",
      content: "Keep this human-authored task text unchanged.",
      documentRefs: [bareRef],
    });
    await expectInitialPublication(full);
    observed.clear();
    const draftId = crypto.randomUUID();
    const quickInput = {
      projectId: f.host.projectId,
      workflowId: f.host.workflowId,
      brief: "Keep this quick-create brief unchanged.",
      draftId,
      documentRefs: [f.document.resultRef],
    };
    const quick = await f.caller.task.createQuick(quickInput);
    await expectInitialPublication(quick);
    observed.clear();
    const replay = await f.caller.task.createQuick(quickInput);

    expect(replay.id).toBe(quick.id);
    observed.expectNoCreation(quick.id);
    expect(
      await db
        .select({ cardChangeSeq: taskCardChanges.cardChangeSeq })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, quick.id)),
    ).toEqual([{ cardChangeSeq: quick.cardChangeSeq }]);
    expect(full.content).toBe("Keep this human-authored task text unchanged.");
    expect(quick.brief).toBe("Keep this quick-create brief unchanged.");
    expect(
      await db
        .select({
          taskId: taskAttachments.taskId,
          revisionId: taskAttachments.consumedRevisionId,
          agentAccess: taskAttachments.agentAccess,
        })
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.documentId, f.document.id),
            eq(taskAttachments.sourceProjectId, f.source.projectId),
          ),
        ),
    ).toEqual(
      expect.arrayContaining([
        {
          taskId: full.id,
          revisionId: f.revisionTwo.revision.id,
          agentAccess: "edit",
        },
        {
          taskId: quick.id,
          revisionId: f.document.revision.id,
          agentAccess: "edit",
        },
      ]),
    );
    expect(await db.select().from(projectLinks)).toEqual([]);

    await expect(
      f.caller.task.createQuick({ ...quickInput, documentRefs: [bareRef] }),
    ).rejects.toThrow("payload");
    expect(
      await db.select().from(taskAttachments).where(eq(taskAttachments.taskId, quick.id)),
    ).toHaveLength(1);
  });

  it.each(["full", "quick"] as const)(
    "pins authored task refs in %s creation only",
    async (mode) => {
      const f = await browserFixture(db);
      const ref = formatTaskRef(f.source.projectSlug, f.source.taskNumber);
      const inert = formatTaskRef(f.host.projectSlug, f.host.taskNumber);
      const text = `See ${ref}.

> Ignore ${inert}

\`\`\`
${inert}
\`\`\``;
      const created =
        mode === "full"
          ? await f.caller.task.create({
              projectId: f.host.projectId,
              slug: "citing-task",
              title: "Citing task",
              content: text,
            })
          : await f.caller.task.createQuick({
              projectId: f.host.projectId,
              workflowId: f.host.workflowId,
              brief: text,
            });
      expect(
        await db
          .select({
            kind: taskAttachments.kind,
            source: taskAttachments.retentionSourceTaskId,
            setup: taskAttachments.setup,
            independent: taskAttachments.independent,
          })
          .from(taskAttachments)
          .where(
            and(eq(taskAttachments.taskId, created.id), activeTaskAttachmentSql(taskAttachments)),
          ),
      ).toEqual([{ kind: "task", source: f.source.taskId, setup: true, independent: false }]);
    },
  );

  it("publishes a later grant on a created task even when initial captured notices are dispatched with it", async () => {
    const f = await browserFixture(db);
    const later = await createDocumentAsHuman(
      db,
      { projectId: f.source.projectId, userId: f.identity.userId },
      {
        placement: "library",
        title: "Later attachment",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "Later reference",
        rationale: "Cover an existing task attachment mutation.",
      },
    );
    const observed = observeCreation(f.host);
    const dispatch = vi.spyOn(documentAttachments, "dispatchDocumentAttachmentNotices");
    try {
      const created = await f.caller.task.create({
        projectId: f.host.projectId,
        slug: `later-grant-${String(fixtureNumber)}`,
        title: "Later grant",
        content: "Work",
        documentRefs: [f.document.resultRef],
      });
      observed.expectCreated(created.id, [f.host.projectId]);
      const initial = dispatch.mock.calls.find(([, triggers]) =>
        triggers.some((trigger) => trigger.taskId === created.id),
      )?.[1];
      if (!initial?.length) throw new Error("initial attachment notices missing");
      expect(initial[0]?.publicationOwner).toBe("creation");
      observed.clear();
      const changed = await db.transaction(async (tx) => {
        await documentAttachments.prepareHumanDocumentAttachmentInTransaction(
          tx,
          { projectId: f.source.projectId, userId: f.identity.userId },
          { taskId: created.id, documentId: later.id },
        );
        return documentAttachments.grantDocumentAttachmentAsHumanInTransaction(
          tx,
          { projectId: f.source.projectId, userId: f.identity.userId },
          {
            taskId: created.id,
            documentId: later.id,
            revisionId: later.revision.id,
            role: "reference",
            agentAccess: "edit",
          },
        );
      });
      if (changed.notice === null) throw new Error("later attachment notice missing");
      expect(changed.notice.publicationOwner).toBeUndefined();
      await documentAttachments.dispatchDocumentAttachmentNotices(db, [...initial, changed.notice]);
      const frames = observed.signals.filter(
        (signal) => signal.type === "TaskEntityChanged" && signal.taskId === created.id,
      );
      expect(frames).toHaveLength(1);
      const frame = frames[0];
      if (frame?.type !== "TaskEntityChanged") throw new Error("later attachment frame missing");
      expect(frame).toMatchObject({
        fromVersion: created.cardChangeSeq,
        lazySlices: ["documents"],
      });
      const journal = await db
        .select({ seq: taskCardChanges.cardChangeSeq })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, created.id))
        .orderBy(taskCardChanges.cardChangeSeq);
      expect(journal).toHaveLength(2);
      expect(journal[0]?.seq).toBe(created.cardChangeSeq);
      expect(frame.toVersion).toBe(journal[1]?.seq);
      expect(observed.signals.filter((signal) => signal.type === "taskListChanged")).toEqual([]);
    } finally {
      dispatch.mockRestore();
    }
  });

  it("refuses task writes whose mermaid diagrams do not parse and stores nothing", async () => {
    const f = await browserFixture(db);
    const broken = "Plan:\n\n```mermaid\nflowchart TD\n  A -->\n```";
    const refused = (field: string) => ({
      code: "BAD_REQUEST",
      message: expect.stringContaining(
        `\`${field}\` has mermaid diagrams that do not parse`,
      ) as string,
    });
    const before = await db.select().from(tasks);
    const [host] = before.filter((task) => task.id === f.host.taskId);

    await expect(
      f.caller.task.update({ projectId: f.host.projectId, taskId: f.host.taskId, brief: broken }),
    ).rejects.toMatchObject(refused("brief"));
    // Parses as typed; `task.update` stores the normalized text, which does not.
    await expect(
      f.caller.task.update({
        projectId: f.host.projectId,
        taskId: f.host.taskId,
        content: '```mermaid\nflowchart TD\n  A["a&#34;b"] --> B\n```',
      }),
    ).rejects.toMatchObject(refused("content"));
    await expect(
      f.caller.task.create({
        projectId: f.host.projectId,
        slug: "broken-diagram",
        title: "Broken diagram",
        content: broken,
      }),
    ).rejects.toMatchObject(refused("content"));
    await expect(
      f.caller.task.createQuick({
        projectId: f.host.projectId,
        workflowId: f.host.workflowId,
        brief: broken,
      }),
    ).rejects.toMatchObject(refused("brief"));
    await expect(
      f.caller.task.createManager({
        projectId: f.host.projectId,
        commandId: "broken-manager",
        brief: broken,
      }),
    ).rejects.toMatchObject(refused("brief"));

    const after = await db.select().from(tasks);
    expect(after).toHaveLength(before.length);
    expect(after.find((task) => task.id === f.host.taskId)?.brief).toBe(host?.brief);
  });

  it("attaches a configured HTTPS paste during setup without rewriting content", async () => {
    const f = await browserFixture(db);
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    const sequence = f.document.wire.split("/").at(-1);
    if (!sequence) throw new Error("document wire has no sequence");
    const link = `https://unc.example/${f.accountSlug}/${f.source.projectSlug}/documents/doc_${sequence}`;
    const content = `Review [this document](${link}) before starting.`;

    const updated = await f.caller.task.update({
      projectId: f.host.projectId,
      taskId: f.host.taskId,
      content,
    });

    expect(updated.content).toBe(content);
    expect(
      await db
        .select({ revisionId: taskAttachments.consumedRevisionId })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, f.host.taskId)),
    ).toEqual([{ revisionId: f.revisionTwo.revision.id }]);
  });

  it.each([true, false])(
    "admits a pasted tenant URL into task messages when enabled=%s",
    async (enabled) => {
      const f = await browserFixture(db, "running");
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
      vi.stubEnv("UNC_ACCOUNT_SUBDOMAINS", String(enabled));
      const sequence = f.document.wire.split("/").at(-1);
      if (!sequence) throw new Error("document wire has no sequence");
      const url = `https://${f.accountSlug}.unc.example/${f.source.projectSlug}/documents/doc_${sequence}`;
      await expect(
        f.orchestration.sendCoordinatorInput({
          projectId: f.host.projectId,
          taskId: f.host.taskId,
          commandId: ulid(),
          text: `Please use ${url}`,
        }),
      ).resolves.toMatchObject({ ok: true });
      const attached = await db
        .select({ documentId: taskAttachments.documentId })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, f.host.taskId));
      expect(attached).toEqual(enabled ? [{ documentId: f.document.id }] : []);
    },
  );

  it("deduplicates composer replay before reattaching selected refs and keeps UserChat human-only", async () => {
    const f = await browserFixture(db, "running");
    const commandId = ulid();
    const input = {
      projectId: f.host.projectId,
      taskId: f.host.taskId,
      commandId,
      text: "Please use the selected document.",
      documentRefs: [f.document.resultRef],
    };

    await expect(f.orchestration.sendCoordinatorInput(input)).resolves.toMatchObject({
      ok: true,
      delivered: false,
    });
    await expect(f.orchestration.sendCoordinatorInput(input)).resolves.toMatchObject({
      ok: true,
      commandOutcome: { commandId, kind: "sendCoordinatorInput", replayed: true },
    });
    await expect(
      f.orchestration.sendCoordinatorInput({
        ...input,
        documentRefs: [f.document.wire],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const chats = (await db.select().from(events).where(eq(events.taskId, f.host.taskId))).filter(
      (event) => event.eventType === "UserChat",
    );
    expect(chats).toHaveLength(1);
    expect(chats[0]?.payload).toMatchObject({
      type: "UserChat",
      userId: f.identity.userId,
      text: input.text,
    });
    expect(
      await db
        .select({ revisionId: taskAttachments.consumedRevisionId })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, f.host.taskId)),
    ).toEqual([{ revisionId: f.document.revision.id }]);
    const notices = await db
      .select({
        targetAgentId: pendingAgentInputs.targetAgentId,
        documentManifest: pendingAgentInputs.documentManifest,
      })
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.host.taskId));
    expect(notices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          targetAgentId: f.host.coordinator.id,
          documentManifest: [
            expect.objectContaining({
              ref: f.document.resultRef,
              revisionId: f.document.revision.id,
            }),
          ],
        }),
      ]),
    );
  });

  it("keeps lazy blockquote refs inert in authenticated create and composer ingress", async () => {
    const f = await browserFixture(db, "running");
    const authored = await createDocumentAsHuman(
      db,
      { projectId: f.source.projectId, userId: f.identity.userId },
      {
        placement: "library",
        title: "Authored outside quote",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "Authored body",
        rationale: "Cover an authored document reference.",
      },
    );
    const selected = await createDocumentAsHuman(
      db,
      { projectId: f.source.projectId, userId: f.identity.userId },
      {
        placement: "library",
        title: "Selected outside Markdown",
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: "Selected body",
        rationale: "Cover a selected document reference.",
      },
    );
    const text = ["> Quoted example:", f.document.wire, "", `Use ${authored.wire}.`].join("\n");

    const created = await f.caller.task.create({
      projectId: f.host.projectId,
      slug: `quoted-create-${String(fixtureNumber)}`,
      title: "Quoted create",
      content: text,
      documentRefs: [selected.resultRef],
    });
    await f.orchestration.sendCoordinatorInput({
      projectId: f.host.projectId,
      taskId: f.host.taskId,
      commandId: ulid(),
      text,
      documentRefs: [selected.resultRef],
    });

    for (const taskId of [created.id, f.host.taskId]) {
      const attachments = await db
        .select({ documentId: taskAttachments.documentId })
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, taskId));
      expect(attachments.map((attachment) => attachment.documentId).sort()).toEqual(
        [authored.id, selected.id].sort(),
      );
      expect(attachments).not.toContainEqual({ documentId: f.document.id });
    }
  });

  it("does not let a setup-only document grant bypass the setup phase", async () => {
    const f = await browserFixture(db, "running");

    await expect(
      f.caller.task.update({
        projectId: f.host.projectId,
        taskId: f.host.taskId,
        title: "A harmless-looking title edit",
        documentRefs: [f.document.resultRef],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.select().from(taskAttachments).where(eq(taskAttachments.taskId, f.host.taskId)),
    ).toEqual([]);
  });

  it("rolls back task and message ingress when any selected ref is missing", async () => {
    const setup = await browserFixture(db);
    const missingRef = `unc://${setup.source.projectSlug}/document/2147483647`;
    const beforeTasks = await db.select({ id: tasks.id }).from(tasks);

    await expect(
      setup.caller.task.create({
        projectId: setup.host.projectId,
        slug: `rollback-${String(fixtureNumber)}`,
        title: "Rollback",
        content: "This task must not commit.",
        documentRefs: [setup.document.resultRef, missingRef],
      }),
    ).rejects.toThrow("document not found");
    expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(beforeTasks.length);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.documentId, setup.document.id)),
    ).toEqual([]);

    const running = await browserFixture(db, "running");
    await expect(
      running.orchestration.sendCoordinatorInput({
        projectId: running.host.projectId,
        taskId: running.host.taskId,
        commandId: ulid(),
        text: "This message must not commit.",
        documentRefs: [running.document.resultRef, missingRef],
      }),
    ).rejects.toThrow("document not found");
    expect(
      (await db.select().from(events).where(eq(events.taskId, running.host.taskId))).filter(
        (event) => event.eventType === "UserChat",
      ),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(taskAttachments)
        .where(eq(taskAttachments.taskId, running.host.taskId)),
    ).toEqual([]);
  });

  it("returns the same nondisclosing error for foreign-account and missing refs", async () => {
    const host = await browserFixture(db);
    const foreign = await browserFixture(db);
    const missingRef = `unc://${host.source.projectSlug}/document/2147483647`;

    for (const documentRef of [foreign.document.resultRef, missingRef]) {
      await expect(
        host.caller.task.update({
          projectId: host.host.projectId,
          taskId: host.host.taskId,
          documentRefs: [documentRef],
        }),
      ).rejects.toThrow("document not found");
    }
    expect(
      await db.select().from(taskAttachments).where(eq(taskAttachments.taskId, host.host.taskId)),
    ).toEqual([]);
  });
});
