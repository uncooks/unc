import { afterEach, describe, expect, it, afterAll, beforeAll } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import {
  GENERAL_DOCUMENT_KIND_NAME,
  CANVAS_DOCUMENT_KIND_DESCRIPTION,
  CANVAS_DOCUMENT_KIND_NAME,
  GENERAL_DOCUMENT_KIND_DESCRIPTION,
} from "@/lib/document-markdown";
import { getAuth } from "@/server/auth/auth";
import {
  agents,
  events,
  pendingAgentInputs,
  accounts,
  documentRevisions,
  documentKinds,
} from "@/server/db/schema";
import { createDocumentAsHuman, saveDocumentAsHuman } from "@/server/engine/documents";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { type TRPCError } from "@trpc/server";
import { ulid } from "ulid";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { sealTestSecret } from "../helpers/secrets";
import { getDb } from "@/server/db/client";
import { must } from "../helpers/assert";

describe("document-attachment-notices", () => {
  describe("document attachment notice routes", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("reserves exact coordinator notices for attach and advance, but not revoke", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const auth = await getAuth();
      const identity = await signUpAndCreateOrganization({
        auth,
        email: "document-notice-router@example.com",
        password: "password12345",
        handle: "document-notice-router",
        organizationHandle: "document-notice-router-org",
      });
      const source = await scaffoldTask(db, {
        accountId: identity.organizationId,
        userId: identity.userId,
        taskNumber: 1601,
        taskSlug: "notice-router-source",
        withWorker: false,
      });
      const host = await scaffoldTask(db, {
        accountId: identity.organizationId,
        userId: identity.userId,
        taskNumber: 1602,
        taskSlug: "notice-router-host",
        withWorker: true,
      });
      const document = await createDocumentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        {
          placement: "library",
          title: "Router notice source",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "# Revision one",
          rationale: "Create the router notice fixture.",
        },
      );
      const ctx = await createTRPCContext(identity.headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const attachment = await caller.document.attach({
        projectId: source.projectId,
        documentId: document.id,
        taskId: host.taskId,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "read",
      });
      const revisionTwo = await saveDocumentAsHuman(
        db,
        { projectId: source.projectId, userId: source.userId },
        {
          documentId: document.id,
          version: document.version,
          title: document.title,
          kind: document.kind,
          body: "# Revision two",
          rationale: "Advance through the router.",
        },
      );
      await caller.document.advance({
        projectId: source.projectId,
        documentId: document.id,
        taskId: host.taskId,
        revisionId: revisionTwo.revision.id,
        expectedConsumedRevisionId: document.revision.id,
      });

      const changeEvents = await db
        .select({ id: events.id, payload: events.payload })
        .from(events)
        .where(
          and(
            eq(events.taskId, host.taskId),
            eq(events.eventType, "TaskDocumentAttachmentChanged"),
          ),
        )
        .orderBy(asc(events.id));
      expect(changeEvents.map((event) => event.payload.type)).toEqual([
        "TaskDocumentAttachmentChanged",
        "TaskDocumentAttachmentChanged",
      ]);
      const notices = await db
        .select({
          targetAgentId: pendingAgentInputs.targetAgentId,
          notificationId: pendingAgentInputs.notificationId,
          triggeringEventId: pendingAgentInputs.triggeringEventId,
          documentManifest: pendingAgentInputs.documentManifest,
        })
        .from(pendingAgentInputs)
        .orderBy(asc(pendingAgentInputs.createdAt), asc(pendingAgentInputs.id));
      expect(notices).toHaveLength(2);
      expect(notices[0]).toMatchObject({
        targetAgentId: host.coordinator.id,
        notificationId: `document-attachment:${changeEvents[0]?.id}`,
        triggeringEventId: changeEvents[0]?.id,
      });
      expect(notices[0]?.documentManifest?.[0]).toMatchObject({
        revisionId: document.revision.id,
        ref: document.resultRef,
      });
      expect(notices[0]?.documentManifest?.[0]?.relativePath).toBe(
        `${source.projectSlug}/doc/1-1.md`,
      );
      expect(notices[1]).toMatchObject({
        targetAgentId: host.coordinator.id,
        notificationId: `document-attachment:${changeEvents[1]?.id}`,
        triggeringEventId: changeEvents[1]?.id,
      });
      expect(notices[1]?.documentManifest?.[0]).toMatchObject({
        revisionId: revisionTwo.revision.id,
        ref: revisionTwo.resultRef,
      });
      expect(notices[1]?.documentManifest?.[0]?.relativePath).toBe(
        `${source.projectSlug}/doc/1-2.md`,
      );
      expect(
        await db
          .select({ wireName: agents.wireName })
          .from(pendingAgentInputs)
          .innerJoin(agents, eq(agents.id, pendingAgentInputs.targetAgentId)),
      ).toEqual([{ wireName: "coordinator" }, { wireName: "coordinator" }]);

      await caller.document.revoke({
        projectId: source.projectId,
        documentId: document.id,
        taskId: host.taskId,
      });
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(2);
      expect(attachment.consumedRevisionId).toBe(document.revision.id);
    });
  });
});

describe("document-revision-ref", () => {
  /**
   * `document.revisionRef` turns a revision page URL's parts into the revision's
   * project-qualified ref for the editor's paste conversion. It answers members only, and
   * every miss looks the same.
   */
  describe("document.revisionRef", () => {
    let db: TestDb;
    let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
    let mine: ScaffoldResult;
    let foreign: ScaffoldResult;
    let mineSlug: string;
    let foreignSlug: string;
    let caller: ReturnType<typeof appRouter.createCaller>;
    let outsiderCaller: ReturnType<typeof appRouter.createCaller>;
    const docA = { id: ulid(), seq: 3 };
    const docB = { id: ulid(), seq: 4 };
    const revisionA2 = `revision_${ulid()}`;
    const revisionB1 = `revision_${ulid()}`;
    const foreignRevision = `revision_${ulid()}`;

    async function accountSlugOf(accountId: string): Promise<string> {
      const [row] = await db
        .select({ slug: accounts.slug })
        .from(accounts)
        .where(eq(accounts.id, accountId))
        .limit(1);
      if (!row) throw new Error("account vanished");
      return row.slug;
    }

    async function callerFor(handle: string) {
      const signedUp = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: `${handle}@example.com`,
        password: "password12345",
        handle,
        organizationHandle: `${handle}-org`,
      });
      const ctx = await createTRPCContext(signedUp.headers);
      ctx.db = db;
      return { caller: appRouter.createCaller(ctx), signedUp };
    }

    async function seedDocument(
      owner: ScaffoldResult,
      doc: { id: string; seq: number },
      revisions: { id: string; version: number }[],
    ) {
      const current = revisions[revisions.length - 1];
      if (!current) throw new Error("a document needs a revision");
      await insertDocumentFixtures(db, {
        id: doc.id,
        projectId: owner.projectId,
        taskId: owner.taskId,
        sourceTaskId: owner.taskId,
        sourceTaskNumber: owner.taskNumber,
        sourceTaskTitle: owner.taskTitle,
        seq: doc.seq,
        title: `Doc ${String(doc.seq)}`,
        body: "",
        version: current.version,
        currentRevisionId: current.id,
      });
      for (const revision of revisions) {
        await db.insert(documentRevisions).values({
          id: revision.id,
          projectId: owner.projectId,
          documentId: doc.id,
          version: revision.version,
          canonicalMarkdown: "",
          contentHash: `md5:${"0".repeat(32)}`,
          title: `Doc ${String(doc.seq)}`,
          rationale: "Router fixture",
          sourceKind: "backfill",
        });
      }
    }

    beforeAll(async () => {
      ({ db, pglite } = await createTestDatabase());
      const member = await callerFor("revision-ref-member");
      caller = member.caller;
      mine = await scaffoldTask(db, {
        accountId: member.signedUp.organizationId,
        userId: member.signedUp.userId,
        taskNumber: 11,
      });
      mineSlug = await accountSlugOf(mine.accountId);

      const outsider = await callerFor("revision-ref-outsider");
      outsiderCaller = outsider.caller;
      foreign = await scaffoldTask(db, {
        accountId: outsider.signedUp.organizationId,
        userId: outsider.signedUp.userId,
        taskNumber: 12,
      });
      foreignSlug = await accountSlugOf(foreign.accountId);

      await seedDocument(mine, docA, [
        { id: `revision_${ulid()}`, version: 1 },
        { id: revisionA2, version: 2 },
      ]);
      await seedDocument(mine, docB, [{ id: revisionB1, version: 1 }]);
      await seedDocument(foreign, { id: ulid(), seq: 3 }, [{ id: foreignRevision, version: 1 }]);
    });

    afterAll(async () => destroyTestDatabase(pglite));

    it("returns the revision ref, with the version the URL's id names", async () => {
      await expect(
        caller.document.revisionRef({
          accountSlug: mineSlug,
          projectSlug: mine.projectSlug,
          documentSeq: docA.seq,
          revisionId: revisionA2,
        }),
      ).resolves.toBe(`unc://${mine.projectSlug}/document/${String(docA.seq)}-2`);
    });

    it("gives every miss the same NOT_FOUND", async () => {
      const misses = [
        // A non-member asking about a real revision.
        outsiderCaller.document.revisionRef({
          accountSlug: mineSlug,
          projectSlug: mine.projectSlug,
          documentSeq: docA.seq,
          revisionId: revisionA2,
        }),
        // A member naming another account's real revision.
        caller.document.revisionRef({
          accountSlug: foreignSlug,
          projectSlug: foreign.projectSlug,
          documentSeq: 3,
          revisionId: foreignRevision,
        }),
        // The project slug under the wrong account.
        caller.document.revisionRef({
          accountSlug: foreignSlug,
          projectSlug: mine.projectSlug,
          documentSeq: docA.seq,
          revisionId: revisionA2,
        }),
        // A revision of another document in the same project.
        caller.document.revisionRef({
          accountSlug: mineSlug,
          projectSlug: mine.projectSlug,
          documentSeq: docA.seq,
          revisionId: revisionB1,
        }),
        // An unknown revision id.
        caller.document.revisionRef({
          accountSlug: mineSlug,
          projectSlug: mine.projectSlug,
          documentSeq: docA.seq,
          revisionId: `revision_${ulid()}`,
        }),
      ];
      const shapes = await Promise.all(
        misses.map((miss) =>
          miss.then(
            () => null,
            (error: TRPCError) => ({ code: error.code, message: error.message }),
          ),
        ),
      );
      for (const shape of shapes) {
        expect(shape).toEqual({ code: "NOT_FOUND", message: "Document revision not found" });
      }
    });
  });
});

describe("document-kinds", () => {
  async function adminCaller(suffix: string) {
    const auth = await getAuth();
    const { headers, organizationId } = await signUpAndCreateOrganization({
      auth,
      email: `kinds-${suffix}@example.com`,
      password: "password12345",
      handle: `kinds${suffix}`,
      organizationHandle: `kinds-org-${suffix}`,
    });
    const ctx = await createTRPCContext(headers);
    return { caller: appRouter.createCaller(ctx), organizationId };
  }

  async function createProject(
    caller: ReturnType<typeof appRouter.createCaller>,
    accountId: string,
    slug: string,
  ) {
    return must(
      await caller.project.createForAccount({
        accountId,
        slug,
        repoUrl: "https://github.com/o/r",
        defaultBranch: "main",
        gitProvider: "github",
        gitToken: await sealTestSecret(getDb(), accountId, "tok"),
        defaultKinds: false,
      }),
      "project",
    );
  }

  describe("document kinds", () => {
    it("seeds exactly the reserved kinds on project creation", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller("seed");
        const project = await createProject(caller, organizationId, "kinds-seed");

        const kinds = await caller.document.kinds({ projectId: project.id });
        expect(kinds).toHaveLength(2);
        expect(kinds).toMatchObject([
          { name: CANVAS_DOCUMENT_KIND_NAME, description: CANVAS_DOCUMENT_KIND_DESCRIPTION },
          { name: GENERAL_DOCUMENT_KIND_NAME, description: GENERAL_DOCUMENT_KIND_DESCRIPTION },
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses to create or delete either reserved kind, and refuses a duplicate name", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller("reserved");
        const project = await createProject(caller, organizationId, "kinds-reserved");

        await expect(
          caller.document.createKind({
            projectId: project.id,
            name: GENERAL_DOCUMENT_KIND_NAME,
            description: "Should not be creatable.",
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        await expect(
          caller.document.createKind({
            projectId: project.id,
            name: CANVAS_DOCUMENT_KIND_NAME,
            description: "Should not be creatable.",
          }),
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });

        const seeded = await caller.document.kinds({ projectId: project.id });
        for (const kind of seeded) {
          await expect(
            caller.document.deleteKind({ projectId: project.id, id: kind.id }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        }

        await caller.document.createKind({
          projectId: project.id,
          name: "runbook",
          description: "Operational runbooks.",
        });
        await expect(
          caller.document.createKind({
            projectId: project.id,
            name: "runbook",
            description: "A second one.",
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("blocks deleting a kind a document is filed under, and allows it once reassigned", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller("guard");
        const project = await createProject(caller, organizationId, "kinds-guard");

        const runbook = await caller.document.createKind({
          projectId: project.id,
          name: "runbook",
          description: "Operational runbooks.",
        });
        const created = await caller.document.create({
          projectId: project.id,
          placement: "library",
          title: "Restart the world",
          kind: "runbook",
          body: "## Steps\n\nTurn it off and on again.",
          rationale: "Create the runbook.",
        });

        // The guard is `documents_project_kind_fkey` ON DELETE RESTRICT.
        await expect(
          caller.document.deleteKind({ projectId: project.id, id: runbook.id }),
        ).rejects.toMatchObject({ code: "CONFLICT" });

        await caller.document.update({
          projectId: project.id,
          documentId: created.id,
          version: created.version,
          title: "Restart the world",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "## Steps\n\nTurn it off and on again.",
          rationale: "File it under the reserved kind instead.",
        });

        await caller.document.deleteKind({ projectId: project.id, id: runbook.id });
        expect(
          (await caller.document.kinds({ projectId: project.id })).map((kind) => kind.name),
        ).toEqual([CANVAS_DOCUMENT_KIND_NAME, GENERAL_DOCUMENT_KIND_NAME]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("scopes the vocabulary to one project and names the alternatives when a kind is unknown", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller("scope");
        const own = await createProject(caller, organizationId, "kinds-own");
        const other = await createProject(caller, organizationId, "kinds-other");

        await caller.document.createKind({
          projectId: other.id,
          name: "runbook",
          description: "Operational runbooks.",
        });

        // `runbook` exists — in the OTHER project. The key is composite for
        // exactly this reason, and the error lists what this project does have.
        await expect(
          caller.document.create({
            projectId: own.id,
            placement: "library",
            title: "Borrowed vocabulary",
            kind: "runbook",
            body: "",
            rationale: "This must not land.",
          }),
        ).rejects.toMatchObject({
          message: `unknown kind "runbook" — one of: ${CANVAS_DOCUMENT_KIND_NAME}, ${GENERAL_DOCUMENT_KIND_NAME}`,
        });

        // Nothing was written, and the other project keeps its own kind.
        const db = getDb();
        expect(
          await db.select().from(documentKinds).where(eq(documentKinds.projectId, own.id)),
        ).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("updates a description without touching the name", async () => {
      const { pglite } = await createTestDatabase();
      try {
        const { caller, organizationId } = await adminCaller("update");
        const project = await createProject(caller, organizationId, "kinds-update");

        const runbook = await caller.document.createKind({
          projectId: project.id,
          name: "runbook",
          description: "Operational runbooks.",
        });
        const updated = await caller.document.updateKind({
          projectId: project.id,
          id: runbook.id,
          description: "Step-by-step operational procedures.",
        });
        expect(updated).toMatchObject({
          name: "runbook",
          description: "Step-by-step operational procedures.",
        });

        const canvas = (await caller.document.kinds({ projectId: project.id })).find(
          (kind) => kind.name === CANVAS_DOCUMENT_KIND_NAME,
        );
        const updatedCanvas = await caller.document.updateKind({
          projectId: project.id,
          id: must(canvas, "canvas kind").id,
          description: "Project-specific Canvas guidance.",
        });
        expect(updatedCanvas).toMatchObject({
          name: CANVAS_DOCUMENT_KIND_NAME,
          description: "Project-specific Canvas guidance.",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
