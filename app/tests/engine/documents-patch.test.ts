import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { CANVAS_DOCUMENT_KIND_NAME, GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { formatDocumentRevisionRef, formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import {
  documentBindings,
  documentChangelog,
  documentObservations,
  documentRevisions,
  documents,
  events,
  integrationEntities,
  tasks,
} from "@/server/db/schema";
import { DOCUMENT_LIMITS } from "@/lib/document-markdown";
import {
  attachDocumentAsHuman,
  confirmProviderDocumentObservation,
  createDocumentAsHuman,
  detachDocumentAsHuman,
  mcpCreateDocument as createDocument,
  mcpGetDocument,
  mcpListDocuments,
  mcpPatchDocument as patchDocument,
  mcpUpdateNativeDocument,
  mcpUpdateDocument as updateDocument,
  mcpUpdateProviderDocument,
  type CreateDocumentInput,
  type PatchDocumentInput,
  type UpdateDocumentInput,
} from "@/server/engine/documents";
import {
  documentProposalMutationCommand,
  hashDocumentMutationRequest,
} from "@/server/engine/document-proposals";
import { mutateEditableSlackCanvas } from "@/server/integrations/slack/canvas-mutation-service";
import { pullEditableSlackCanvasOutlastingLease } from "@/server/integrations/slack/canvas-round-trip-service";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSlackIntegration } from "../helpers/slack";

// The Canvas services are stream boundaries: the engine hands them a proposal
// and acts on the outcome. What is pinned here is that hand-off, not Slack.
vi.mock("@/server/integrations/slack/canvas-round-trip-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/server/integrations/slack/canvas-round-trip-service")
  >()),
  pullEditableSlackCanvasOutlastingLease: vi.fn(),
}));
vi.mock("@/server/integrations/slack/canvas-mutation-service", () => ({
  mutateEditableSlackCanvas: vi.fn(),
}));

const pullMock = vi.mocked(pullEditableSlackCanvasOutlastingLease);
const mutateMock = vi.mocked(mutateEditableSlackCanvas);

const mcpCreateDocument = (
  db: Parameters<typeof createDocument>[0],
  session: Parameters<typeof createDocument>[1],
  input: Omit<CreateDocumentInput, "rationale">,
) => createDocument(db, session, { ...input, rationale: "Exercise the document engine." });

const mcpUpdateDocument = (
  db: Parameters<typeof updateDocument>[0],
  session: Parameters<typeof updateDocument>[1],
  input: Omit<UpdateDocumentInput, "rationale">,
) => updateDocument(db, session, { ...input, rationale: "Exercise the document engine." });

const mcpPatchDocument = (
  db: Parameters<typeof patchDocument>[0],
  session: Parameters<typeof patchDocument>[1],
  input: Omit<PatchDocumentInput, "rationale">,
) => patchDocument(db, session, { ...input, rationale: "Exercise the document engine." });

/**
 * The two agent-writer guards — the part of the documents surface that has to
 * be exactly right.
 *
 * Several agents edit one spec across a conversation that may span days, so
 * `patch_document` quotes the literal text it replaces and lands only when that
 * text occurs exactly once in the CURRENT body, while `update_document` quotes
 * the version it was computed against and lands only on exactly that version.
 * Otherwise the caller gets a refusal and NOTHING is written. Every `it()`
 * below pins one clause of that sentence.
 *
 * On "concurrent": PGlite is single-connection, so these tests drive the
 * INTERLEAVED shape — two agents read the same text, then both write. That is
 * the real-world failure (agents read minutes or days apart, across a dormancy
 * park), and it is what the guards, not the row lock, reject.
 */
const BODY = ["## Goals", "", "Ship the thing.", "", "## Risks", "", "Nobody reads it."].join("\n");

describe("documents — content-gated patch and version-gated update", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let session: ResolvedMcpSession;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 501, taskSlug: "documents" });
    session = buildMcpSession(s, "coordinator", { taskDeliveryCode: "not_required" });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  beforeEach(() => {
    process.env.VITEST = "true";
    pullMock.mockReset();
    mutateMock.mockReset();
  });

  const create = async (title = "Product spec") =>
    mcpCreateDocument(db, session, { title, kind: GENERAL_DOCUMENT_KIND_NAME, body: BODY });

  const revisionsOf = (documentId: string) =>
    db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, documentId))
      .orderBy(asc(documentRevisions.version));

  const changelogOf = (documentId: string) =>
    db
      .select()
      .from(documentChangelog)
      .where(eq(documentChangelog.documentIdSnapshot, documentId))
      .orderBy(asc(documentChangelog.documentVersion));

  it("creates a document at version 1 with its body and revision, and lists it", async () => {
    const doc = await create();
    const documentRef = parseUncRef(doc.wire);
    expect(documentRef).toMatchObject({
      kind: "document",
      projectSlug: s.projectSlug,
    });
    if (documentRef?.kind !== "document") {
      throw new Error("created document ref is malformed");
    }
    expect(doc.version).toBe(1);
    expect(doc.body).toBe(BODY);
    expect(doc.resultRef).toBe(
      formatDocumentRevisionRef(
        session.projectSlug,
        documentRef.documentSequence,
        doc.revision.version,
      ),
    );
    const [revision] = await revisionsOf(doc.id);
    expect(revision).toMatchObject({ version: 1, canonicalMarkdown: BODY, title: "Product spec" });
    expect(revision?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const listed = await mcpListDocuments(db, session, {});
    expect(listed.documents).toContainEqual(
      expect.objectContaining({ id: doc.wire, version: 1, revision_id: doc.resultRef }),
    );
    expect(listed.documents[0]).not.toHaveProperty("sections");
    const observed = observeTestDatabase(pglite);
    const observedList = await mcpListDocuments(observed.db, session, { scope: "project" });
    // A standalone task has no goal/related owner: goal-context discovery reads
    // that task and returns without the recursive ancestry query. Attachment
    // account/project/owner/revocation authority and all four pins still run.
    expect(observed.queries).toHaveLength(9);
    expect(observed.queries.some((query) => query.sql.includes("WITH RECURSIVE"))).toBe(false);
    const attachmentQuery = observed.queries.find((query) =>
      query.sql.includes('from "task_document_attachments" inner join'),
    );
    expect(attachmentQuery?.params).toContain(session.taskId);
    expect(attachmentQuery?.params).toContain(session.accountId);
    expect(attachmentQuery?.params).toContain(session.projectId);
    expect(attachmentQuery?.sql).toContain('"task_document_attachments"."revoked_at" is null');
    // The four retention pins (binding, attachment, result, proposal) share one
    // UNION ALL query that binds every listed document id once per pin.
    const proposalQueries = observed.queries.filter((query) =>
      query.sql.includes('from "document_proposals"'),
    );
    expect(proposalQueries).toHaveLength(1);
    const pinQueryFixedParams = (paramCount: number | undefined, documentCount: number) =>
      (paramCount ?? 0) - 4 * documentCount;
    const fixedParams = pinQueryFixedParams(
      proposalQueries[0]?.params.length,
      observedList.documents.length,
    );
    expect(fixedParams).toBeGreaterThanOrEqual(0);

    await Promise.all(Array.from({ length: 5 }, (_, index) => create(`Extra ${String(index)}`)));
    const manyObserved = observeTestDatabase(pglite);
    const manyList = await mcpListDocuments(manyObserved.db, session, { scope: "project" });
    const manyProposalQueries = manyObserved.queries.filter((query) =>
      query.sql.includes('from "document_proposals"'),
    );
    expect(manyProposalQueries).toHaveLength(1);
    expect(
      pinQueryFixedParams(manyProposalQueries[0]?.params.length, manyList.documents.length),
    ).toBe(fixedParams);
    // Project-wide Canvas and retention lookups are batched. Document count
    // does not change the fixed list-query budget.
    expect(manyObserved.queries).toHaveLength(observed.queries.length);
  });

  it("stores every body normalized: CRLF, trailing whitespace and trailing newlines go", async () => {
    const doc = await mcpCreateDocument(db, session, {
      title: "Normalized",
      body: "## Goals  \r\n\r\nShip it.   \r\n\n\n",
    });
    expect(doc.body).toBe("## Goals\n\nShip it.");
    const [row] = await db.select().from(documents).where(eq(documents.id, doc.id));
    expect(row?.body).toBe("## Goals\n\nShip it.");
  });

  it("replaces a single literal occurrence, bumps the version and writes a body patch", async () => {
    const doc = await create();
    const patched = await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Ship the thing.",
      new_string: "Ship it by Friday.",
    });
    expect(patched.version).toBe(2);
    expect(patched.body).toBe(BODY.replace("Ship the thing.", "Ship it by Friday."));
    expect(patched.revision.version).toBe(2);
    expect(patched.revision.id).not.toBe(doc.revision.id);

    const revisions = await revisionsOf(doc.id);
    expect(revisions.map((r) => r.canonicalMarkdown)).toEqual([BODY, patched.body]);
    const [, change] = await changelogOf(doc.id);
    expect(change).toMatchObject({ action: "patch", documentVersion: 2 });
    expect(change?.diff.body?.patch).toContain("-Ship the thing.");
    expect(change?.diff.body?.patch).toContain("+Ship it by Friday.");
    expect(change?.diff).not.toHaveProperty("title");
  });

  it("REFUSES a patch whose old_string is absent and leaves the document untouched", async () => {
    const doc = await create();
    // Agent A and agent B both read the same text; A lands first.
    await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Ship the thing.",
      new_string: "A's text.",
    });
    const before = await mcpGetDocument(db, session, { document_id: doc.wire });
    const beforeRow = (await db.select().from(documents).where(eq(documents.id, doc.id)))[0];
    const revisionsBefore = await revisionsOf(doc.id);

    await expect(
      mcpPatchDocument(db, session, {
        document_id: doc.wire,
        old_string: "Ship the thing.",
        new_string: "B's text.",
      }),
    ).rejects.toThrow(/old_string was not found in the document body/i);

    const after = await mcpGetDocument(db, session, { document_id: doc.wire });
    const afterRow = (await db.select().from(documents).where(eq(documents.id, doc.id)))[0];
    // Nothing was written: same prose, same version, same updatedAt, no revision.
    expect(after.body).toBe(before.body);
    expect(after.version).toBe(2);
    expect(after.body).toContain("A's text.");
    expect(afterRow?.updatedAt.toISOString()).toBe(beforeRow?.updatedAt.toISOString());
    expect(await revisionsOf(doc.id)).toHaveLength(revisionsBefore.length);
    expect(await changelogOf(doc.id)).toHaveLength(2);
  });

  it("REFUSES an ambiguous old_string and names the occurrence count", async () => {
    const doc = await mcpCreateDocument(db, session, {
      title: "Ambiguous",
      body: "- todo\n- todo\n- todo",
    });
    await expect(
      mcpPatchDocument(db, session, { document_id: doc.wire, old_string: "todo", new_string: "x" }),
    ).rejects.toThrow(/ambiguous — it matches 3 times/i);
    await expect(
      mcpPatchDocument(db, session, { document_id: doc.wire, old_string: "", new_string: "x" }),
    ).rejects.toThrow(/old_string must not be empty/i);
    const after = await mcpGetDocument(db, session, { document_id: doc.wire });
    expect(after).toMatchObject({ version: 1, body: "- todo\n- todo\n- todo" });

    // Surrounding context disambiguates, and only the matched region moves.
    const patched = await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "- todo\n- todo\n- todo",
      new_string: "- todo\n- done\n- todo",
    });
    expect(patched.body).toBe("- todo\n- done\n- todo");
  });

  it("lets two patches computed against the SAME read land on DIFFERENT text", async () => {
    const doc = await create();
    await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Ship the thing.",
      new_string: "A's goals.",
    });
    const second = await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Nobody reads it.",
      new_string: "B's risks.",
    });
    expect(second.version).toBe(3);
    expect(second.body).toBe("## Goals\n\nA's goals.\n\n## Risks\n\nB's risks.");
  });

  it("treats `$` in new_string literally and an empty new_string as a deletion", async () => {
    const doc = await create();
    const dollars = await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Ship the thing.",
      new_string: "Costs $& and $1.",
    });
    expect(dollars.body).toContain("Costs $& and $1.");
    const deleted = await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "\n\n## Risks\n\nNobody reads it.",
      new_string: "",
    });
    expect(deleted.body).toBe("## Goals\n\nCosts $& and $1.");
  });

  it("gates update_document on the exact document version and writes nothing on conflict", async () => {
    const doc = await create();
    const base = doc.version;
    await mcpPatchDocument(db, session, {
      document_id: doc.wire,
      old_string: "Ship the thing.",
      new_string: "A's goals.",
    });

    const staleError = await mcpUpdateDocument(db, session, {
      document_id: doc.wire,
      version: base,
      title: "Renamed",
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(staleError).toContain(`read({ ref: "${doc.wire}" })`);
    expect(staleError).toContain("retry update_document with the returned exact revision ref");
    expect(staleError).not.toContain("patch_document");
    expect(staleError).not.toContain("delete_document");
    expect(staleError).not.toMatch(/version \d/i);

    const unknownRevisionError = await mcpUpdateDocument(db, session, {
      document_id: doc.wire,
      version: base + 5,
      title: "Renamed",
    }).then(
      () => "",
      (error: Error) => error.message,
    );
    expect(unknownRevisionError).toContain(`read({ ref: "${doc.wire}" })`);
    expect(unknownRevisionError).not.toMatch(/version \d/i);
    await expect(
      mcpUpdateDocument(db, session, { document_id: doc.wire, version: base + 1 }),
    ).rejects.toThrow(/nothing to update/i);
    expect(await revisionsOf(doc.id)).toHaveLength(2);

    const current = await mcpGetDocument(db, session, { document_id: doc.wire });
    const renamed = await mcpUpdateDocument(db, session, {
      document_id: doc.wire,
      version: current.version,
      title: "Renamed",
    });
    expect(renamed.title).toBe("Renamed");
    expect(renamed.version).toBe(current.version + 1);
    // A metadata-only update keeps the body; its audit row carries no body patch.
    expect(renamed.body).toBe(current.body);
    const change = (await changelogOf(doc.id)).at(-1);
    expect(change?.diff).toMatchObject({ title: { old: "Product spec", new: "Renamed" } });
    expect(change?.diff).not.toHaveProperty("body");

    const replaced = await mcpUpdateDocument(db, session, {
      document_id: doc.wire,
      version: renamed.version,
      body: "## Rewritten\n\nAll of it.",
    });
    expect(replaced.body).toBe("## Rewritten\n\nAll of it.");
    expect((await changelogOf(doc.id)).at(-1)?.diff.body?.patch).toContain("+## Rewritten");
  });

  it("refuses agent ownership moves: the input has no task_id", async () => {
    const doc = await create("Feature draft");
    const current = await mcpGetDocument(db, session, { document_id: doc.wire });
    expect(current.taskWire).toBe(formatTaskRef(session.projectSlug, 501));
    expect(current.placement).toBe("task");
    // The engine input has no placement field at all; a caller cannot even ask.
    const input: UpdateDocumentInput = {
      document_id: doc.wire,
      version: doc.version,
      title: "Still mine",
      rationale: "Rename only.",
    };
    expect(Object.keys(input)).not.toContain("task_id");
  });

  it("refuses to store what a project export could not re-import", async () => {
    const doc = await create();
    const tooLong = "x".repeat(DOCUMENT_LIMITS.body + 1);
    await expect(
      mcpUpdateDocument(db, session, {
        document_id: doc.wire,
        version: doc.version,
        body: tooLong,
      }),
    ).rejects.toThrow(/over the 262144 limit/i);
    await expect(mcpCreateDocument(db, session, { title: "T", body: tooLong })).rejects.toThrow(
      /over the 262144 limit/i,
    );
    await expect(
      mcpPatchDocument(db, session, {
        document_id: doc.wire,
        old_string: "Ship the thing.",
        new_string: tooLong,
      }),
    ).rejects.toThrow(/over the 262144 limit/i);
    await expect(
      mcpUpdateDocument(db, session, {
        document_id: doc.wire,
        version: doc.version,
        title: "t".repeat(DOCUMENT_LIMITS.title + 1),
      }),
    ).rejects.toThrow(/over the 200 limit/i);
    // Nothing was written by any of the four.
    const after = await mcpGetDocument(db, session, { document_id: doc.wire });
    expect(after.version).toBe(doc.version);
    expect(after.body).toBe(BODY);
  });

  it("refuses a malformed document id rather than coercing it to a number", async () => {
    await expect(mcpGetDocument(db, session, { document_id: "doc_1abc" })).rejects.toThrow(
      /invalid document_id/i,
    );
    await expect(mcpGetDocument(db, session, { document_id: "doc_" })).rejects.toThrow(
      /invalid document_id/i,
    );
  });

  it("keeps document content and frozen provenance when its source task is deleted", async () => {
    const ownedScaffold = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskNumber: 502,
      taskSlug: "documents-orphan",
    });
    const ownedSession = buildMcpSession(ownedScaffold, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const doc = await mcpCreateDocument(db, ownedSession, { title: "Owned", body: "## A\n\nx" });

    await db.delete(tasks).where(eq(tasks.id, ownedScaffold.taskId));

    const row = (await db.select().from(documents).where(eq(documents.id, doc.id)))[0];
    expect(row).toMatchObject({
      taskId: null,
      sourceTaskId: null,
      sourceTaskNumber: ownedScaffold.taskNumber,
      body: "## A\n\nx",
    });
    expect(await mcpGetDocument(db, ownedSession, { document_id: doc.wire })).toMatchObject({
      backing: { kind: "native" },
      body: "## A\n\nx",
      sourceTask: {
        id: null,
        wire: formatTaskRef(ownedScaffold.projectSlug, ownedScaffold.taskNumber),
      },
      access: { read: true, edit: false, reason: "read_only" },
      retention: { pinned: false, reasons: [] },
    });
  });

  describe("Canvas-backed routing", () => {
    /**
     * A document bound to a live Slack Canvas. Slack has moved on since the
     * agent's last read: the latest observation (what a forced pull brings
     * back) differs from what the document held before.
     */
    let slack: Awaited<ReturnType<typeof seedSlackIntegration>> | undefined;

    async function bindToCanvas(title: string, options: { library?: boolean } = {}) {
      const doc = options.library
        ? await createDocumentAsHuman(
            db,
            { projectId: s.projectId, userId: s.userId },
            {
              placement: "library",
              title,
              kind: GENERAL_DOCUMENT_KIND_NAME,
              body: BODY,
              rationale: "Create a Canvas replay fixture.",
            },
          )
        : await mcpCreateDocument(db, session, {
            title,
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: BODY,
          });
      if (options.library) {
        await attachDocumentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            documentId: doc.id,
            taskId: s.taskId,
            revisionId: doc.revision.id,
            role: "dependency",
            agentAccess: "edit",
          },
        );
      }
      slack ??= await seedSlackIntegration(db, s);
      const { integration, binding: projectIntegration } = slack;
      const entityId = `entity_${ulid()}`;
      await db.insert(integrationEntities).values({
        id: entityId,
        accountId: s.accountId,
        providerScopeId: slack.providerScopeId,
        accountIntegrationId: integration.id,
        entityKind: "document",
        externalId: `F-${ulid()}`,
      });
      const [binding] = await db
        .insert(documentBindings)
        .values({
          id: `document_binding_${ulid()}`,
          accountId: s.accountId,
          projectId: s.projectId,
          documentId: doc.id,
          accountIntegrationId: integration.id,
          providerScopeId: slack.providerScopeId,
          integrationEntityId: entityId,
          projectIntegrationId: projectIntegration.id,
          creationProvenance: "test",
          createdByUserId: s.userId,
        })
        .returning();
      if (!binding) throw new Error("binding fixture missing");
      // Slack's latest read-back: the same spec with a clarification a human
      // typed into the canvas. It is what a forced pull returns.
      const slackLatest = await confirmProviderDocumentObservation(db, {
        projectId: s.projectId,
        documentId: doc.id,
        bindingId: binding.id,
        expectedDocumentVersion: doc.version,
        expectedLifecycleRevision: 0,
        expectedBindingRevision: 0,
        title,
        markdown: BODY.replace("Ship the thing.", "Ship the thing, said Slack."),
        rationale: "Slack read-back.",
        cause: "test",
        observedAt: new Date("2026-09-01T10:00:00.000Z"),
      });
      return { doc, binding, slackLatest };
    }

    /** Stand in for the Canvas service: read-back confirms exactly the proposal. */
    function mutateSaves(bindingId: string) {
      mutateMock.mockImplementation(async (mutateDb, input) => {
        const [current] = await mutateDb
          .select({ version: documents.version })
          .from(documents)
          .where(eq(documents.id, input.documentId));
        if (!current || current.version === null) throw new Error("live document missing");
        const confirmed = await confirmProviderDocumentObservation(mutateDb, {
          projectId: input.projectId,
          documentId: input.documentId,
          bindingId,
          expectedDocumentVersion: current.version,
          expectedLifecycleRevision: 0,
          expectedBindingRevision: 0,
          title: input.proposed.title,
          markdown: input.proposed.body,
          rationale: input.rationale ?? "Canvas write.",
          cause: "test",
          observedAt: new Date("2026-09-01T11:00:00.000Z"),
        });
        return {
          kind: "saved" as const,
          documentId: input.documentId,
          version: confirmed.document.version,
          revisionId: confirmed.document.revision.id,
          observationId: confirmed.observationId,
          appliedSteps: 1,
        };
      });
    }

    function pullCurrentCanvas(
      slackLatest: Awaited<ReturnType<typeof bindToCanvas>>["slackLatest"],
    ) {
      pullMock.mockResolvedValue({
        kind: "content_changed",
        documentRevisionId: slackLatest.document.revision.id,
        observationId: slackLatest.observationId,
        semanticChanged: true,
      });
    }

    it("patch_document pulls first and patches what Slack holds, not the stale local body", async () => {
      const { doc, binding, slackLatest } = await bindToCanvas("Canvas patch");
      pullMock.mockResolvedValue({
        kind: "content_changed",
        documentRevisionId: slackLatest.document.revision.id,
        observationId: slackLatest.observationId,
        semanticChanged: true,
      });
      mutateSaves(binding.id);
      const eventsBefore = (await db.select().from(events).where(eq(events.taskId, s.taskId)))
        .length;

      const patched = await mcpPatchDocument(db, session, {
        document_id: doc.wire,
        old_string: "Nobody reads it.",
        new_string: "Everybody reads it.",
      });

      expect(pullMock).toHaveBeenCalledTimes(1);
      const [pullDb, pullRequest] = pullMock.mock.calls[0] ?? [];
      expect(pullDb).toBe(db);
      expect(pullRequest).toMatchObject({
        projectId: s.projectId,
        documentId: doc.id,
        actor: { kind: "agent", taskId: s.taskId },
      });
      expect(mutateMock).toHaveBeenCalledTimes(1);
      const [, request] = mutateMock.mock.calls[0] ?? [];
      expect(request).toMatchObject({
        projectId: s.projectId,
        documentId: doc.id,
        baseRevisionId: slackLatest.document.revision.id,
        baseObservationId: slackLatest.observationId,
        rationale: "Exercise the document engine.",
        proposed: {
          title: "Canvas patch",
          // Slack's clarification survives: the patch was applied to the pull.
          body: "## Goals\n\nShip the thing, said Slack.\n\n## Risks\n\nEverybody reads it.",
        },
        actor: { kind: "agent", agentId: s.coordinator.id, taskId: s.taskId },
      });
      expect(request?.commandId).toMatch(/^mcp:patch_document:[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(patched).toMatchObject({
        version: slackLatest.document.version + 1,
        backing: { kind: "provider" },
        body: request?.proposed.body,
      });
      const journaled = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const documentEvent = journaled
        .slice(eventsBefore)
        .find((row) => row.eventType === "DocumentUpdated");
      expect(documentEvent?.payload).toMatchObject({
        type: "DocumentUpdated",
        action: "patched",
        version: patched.version,
      });
    });

    it("patch_document refuses when the text is gone from Slack's latest, and dispatches nothing", async () => {
      const { doc, slackLatest } = await bindToCanvas("Canvas stale");
      pullMock.mockResolvedValue({
        kind: "content_changed",
        documentRevisionId: slackLatest.document.revision.id,
        observationId: slackLatest.observationId,
        semanticChanged: true,
      });
      // "Ship the thing." is what the agent read locally; Slack rewrote it.
      await expect(
        mcpPatchDocument(db, session, {
          document_id: doc.wire,
          old_string: "Ship the thing.",
          new_string: "Ship it now.",
        }),
      ).rejects.toThrow(/old_string was not found/i);
      expect(mutateMock).not.toHaveBeenCalled();

      pullMock.mockResolvedValue({ kind: "busy" });
      await expect(
        mcpPatchDocument(db, session, {
          document_id: doc.wire,
          old_string: "said Slack",
          new_string: "said nobody",
        }),
      ).rejects.toThrow(/retry in a moment. Nothing was written/i);
      expect(mutateMock).not.toHaveBeenCalled();
    });

    it("update_document checks the version, then proposes title and body against the current base", async () => {
      const { doc, binding, slackLatest } = await bindToCanvas("Canvas update");
      pullCurrentCanvas(slackLatest);
      mutateSaves(binding.id);

      await expect(
        mcpUpdateDocument(db, session, {
          document_id: doc.wire,
          version: doc.version,
          body: "## Rewritten\n\nAll of it.",
        }),
      ).rejects.toThrow(/conflict/i);
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: doc.wire,
          version: slackLatest.document.version,
          // A kind that exists: the Canvas refusal is about the kind changing,
          // not about the name being unknown.
          kind: CANVAS_DOCUMENT_KIND_NAME,
        }),
      ).rejects.toThrow(/its kind cannot change from here/i);
      expect(mutateMock).not.toHaveBeenCalled();

      const updated = await mcpUpdateDocument(db, session, {
        document_id: doc.wire,
        version: slackLatest.document.version,
        // Repeating the current kind is a title and body update.
        kind: GENERAL_DOCUMENT_KIND_NAME,
        title: "Canvas update, renamed",
        body: "## Rewritten\r\n\r\nAll of it.  \n",
      });
      expect(pullMock).toHaveBeenCalledTimes(2);
      const [, request] = mutateMock.mock.calls[0] ?? [];
      expect(request).toMatchObject({
        baseRevisionId: slackLatest.document.revision.id,
        baseObservationId: slackLatest.observationId,
        proposed: { title: "Canvas update, renamed", body: "## Rewritten\n\nAll of it." },
      });
      expect(request?.commandId).toMatch(/^mcp:update_document:[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(updated).toMatchObject({
        title: "Canvas update, renamed",
        body: "## Rewritten\n\nAll of it.",
        version: slackLatest.document.version + 1,
      });
    });

    it("routes a provider revision conflict back through read and exact-ref update", async () => {
      const { doc, slackLatest } = await bindToCanvas("Canvas stale revision guidance");
      pullCurrentCanvas(slackLatest);
      mutateMock.mockResolvedValue({
        kind: "stale_version",
        version: slackLatest.document.version + 1,
      });

      const error = await mcpUpdateDocument(db, session, {
        document_id: doc.wire,
        version: slackLatest.document.version,
        body: "## Rewritten\n\nAll of it.",
      }).then(
        () => "",
        (reason: Error) => reason.message,
      );

      expect(error).toContain(`read({ ref: "${doc.wire}" })`);
      expect(error).toContain("retry update_document with the returned exact revision ref");
      expect(error).not.toContain("patch_document");
      expect(error).not.toContain("delete_document");
      expect(error).not.toMatch(/version \d/i);
    });

    it("recovers a confirmed direct provider write into one exact command outcome", async () => {
      const { doc, binding, slackLatest } = await bindToCanvas("Canvas outcome replay");
      const documentRef = parseUncRef(doc.wire);
      if (documentRef?.kind !== "document") throw new Error("document ref missing");
      const input = {
        ref: formatDocumentRevisionRef(
          session.projectSlug,
          documentRef.documentSequence,
          slackLatest.document.version,
        ),
        body: `${slackLatest.document.body}\n\nRecovered exactly once.`,
        rationale: "Exercise provider outcome recovery.",
      };
      const command = documentProposalMutationCommand(session, "update_document", 704);
      let providerWrites = 0;
      let confirmed:
        | {
            kind: "saved";
            documentId: string;
            version: number;
            revisionId: string;
            observationId: string;
            appliedSteps: number;
          }
        | undefined;
      mutateMock.mockImplementation(async (mutateDb, request) => {
        if (confirmed) return confirmed;
        providerWrites += 1;
        const [current] = await mutateDb
          .select({ version: documents.version })
          .from(documents)
          .where(eq(documents.id, request.documentId));
        if (!current?.version) throw new Error("live document missing");
        const saved = await confirmProviderDocumentObservation(mutateDb, {
          projectId: request.projectId,
          documentId: request.documentId,
          bindingId: binding.id,
          expectedDocumentVersion: current.version,
          expectedLifecycleRevision: 0,
          expectedBindingRevision: 0,
          title: request.proposed.title,
          markdown: request.proposed.body,
          rationale: request.rationale ?? "Canvas write.",
          cause: "test",
          observedAt: new Date("2026-09-01T12:00:00.000Z"),
        });
        confirmed = {
          kind: "saved",
          documentId: request.documentId,
          version: saved.document.version,
          revisionId: saved.document.revision.id,
          observationId: saved.observationId,
          appliedSteps: 1,
        };
        await confirmProviderDocumentObservation(mutateDb, {
          projectId: request.projectId,
          documentId: request.documentId,
          bindingId: binding.id,
          expectedDocumentVersion: saved.document.version,
          expectedLifecycleRevision: 0,
          expectedBindingRevision: 0,
          title: request.proposed.title,
          markdown: `${request.proposed.body}\n\nA later provider revision.`,
          rationale: "Advance after this command's confirmation.",
          cause: "test",
          observedAt: new Date("2026-09-01T12:01:00.000Z"),
        });
        return confirmed;
      });

      await expect(
        mcpUpdateProviderDocument(db, session, input, command, {
          afterProviderMutation: () => Promise.reject(new Error("crash before outcome")),
        }),
      ).rejects.toThrow("crash before outcome");
      expect(providerWrites).toBe(1);
      expect(
        await db
          .select()
          .from(events)
          .where(eq(events.dedupeKey, `document-mutation:${command.commandId}`)),
      ).toEqual([]);

      const recovered = await mcpUpdateProviderDocument(db, session, input, command);
      expect(recovered.result_ref).toBe(
        formatDocumentRevisionRef(
          session.projectSlug,
          documentRef.documentSequence,
          confirmed?.version ?? 0,
        ),
      );
      expect(providerWrites).toBe(1);
      expect(mutateMock).toHaveBeenCalledTimes(2);
      const [, recoveryRequest] = mutateMock.mock.calls[1] ?? [];
      expect(recoveryRequest).toMatchObject({
        commandId: command.commandId,
        documentMutationRequestHash: hashDocumentMutationRequest("update_document", input),
        baseRevisionId: slackLatest.document.revision.id,
        baseObservationId: slackLatest.observationId,
        proposed: { title: "Canvas outcome replay", body: input.body },
      });

      await expect(mcpUpdateProviderDocument(db, session, input, command)).resolves.toEqual(
        recovered,
      );
      expect(mutateMock).toHaveBeenCalledTimes(2);
      await expect(
        mcpUpdateProviderDocument(
          db,
          session,
          { ...input, rationale: "Changed under the same command." },
          command,
        ),
      ).rejects.toThrow(/already used with different arguments/i);
      expect(mutateMock).toHaveBeenCalledTimes(2);

      await expect(
        mcpUpdateNativeDocument(
          db,
          session,
          { ...input, body: "Native routing must stay separate." },
          documentProposalMutationCommand(session, "update_document", 705),
        ),
      ).rejects.toThrow(/provider binding changed/i);
      expect(mutateMock).toHaveBeenCalledTimes(2);
    });

    it("does not resume a provider receipt after its edit grant is revoked", async () => {
      const { doc, binding, slackLatest } = await bindToCanvas("Revoked Canvas replay", {
        library: true,
      });
      const documentRef = parseUncRef(doc.wire);
      if (documentRef?.kind !== "document") throw new Error("document ref missing");
      const input = {
        ref: formatDocumentRevisionRef(
          session.projectSlug,
          documentRef.documentSequence,
          slackLatest.document.version,
        ),
        body: `${slackLatest.document.body}\n\nLanded before revoke.`,
        rationale: "Exercise revoked provider recovery.",
      };
      const command = documentProposalMutationCommand(session, "update_document", 706);
      let providerWrites = 0;
      mutateMock.mockImplementation(async (mutateDb, request) => {
        providerWrites += 1;
        const [current] = await mutateDb
          .select({ version: documents.version })
          .from(documents)
          .where(eq(documents.id, request.documentId));
        if (!current?.version) throw new Error("live document missing");
        const saved = await confirmProviderDocumentObservation(mutateDb, {
          projectId: request.projectId,
          documentId: request.documentId,
          bindingId: binding.id,
          expectedDocumentVersion: current.version,
          expectedLifecycleRevision: 0,
          expectedBindingRevision: 0,
          title: request.proposed.title,
          markdown: request.proposed.body,
          rationale: request.rationale ?? "Canvas write.",
          cause: "test",
          observedAt: new Date("2026-09-01T13:00:00.000Z"),
        });
        return {
          kind: "saved",
          documentId: request.documentId,
          version: saved.document.version,
          revisionId: saved.document.revision.id,
          observationId: saved.observationId,
          appliedSteps: 1,
        };
      });
      await expect(
        mcpUpdateProviderDocument(db, session, input, command, {
          afterProviderMutation: () => Promise.reject(new Error("crash before outcome")),
        }),
      ).rejects.toThrow("crash before outcome");
      await detachDocumentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        { documentId: doc.id, taskId: s.taskId },
      );
      await expect(mcpUpdateProviderDocument(db, session, input, command)).rejects.toThrow(
        /read-only|edit grant/i,
      );
      expect(providerWrites).toBe(1);
      expect(
        await db
          .select()
          .from(events)
          .where(eq(events.dedupeKey, `document-mutation:${command.commandId}`)),
      ).toEqual([]);
    });

    it("surfaces a Canvas merge conflict as the error the agent has to act on", async () => {
      const { doc, slackLatest } = await bindToCanvas("Canvas conflict");
      pullCurrentCanvas(slackLatest);
      const documentRef = parseUncRef(doc.wire);
      if (documentRef?.kind !== "document") {
        throw new Error("Canvas document ref is malformed");
      }
      mutateMock.mockResolvedValue({
        kind: "conflict",
        base: { title: "Canvas conflict", body: BODY },
        slackLatest: { title: "Canvas conflict", body: slackLatest.document.body },
        proposed: { title: "Canvas conflict", body: "x" },
        conflicts: [{ kind: "body", baseStart: 2, baseEnd: 3, latest: "a", proposal: "b" }],
        latestRevisionId: slackLatest.document.revision.id,
        latestObservationId: slackLatest.observationId,
        appliedSteps: 1,
      });
      await expect(
        mcpUpdateDocument(db, session, {
          document_id: doc.wire,
          version: slackLatest.document.version,
          body: "x",
        }),
      ).rejects.toThrow(
        new RegExp(
          `conflict: the Slack canvas behind document ${String(documentRef.documentSequence)} changed in 1 region`,
          "i",
        ),
      );
      const [observation] = await db
        .select()
        .from(documentObservations)
        .where(
          and(
            eq(documentObservations.documentId, doc.id),
            eq(documentObservations.id, slackLatest.observationId),
          ),
        );
      expect(observation).toBeDefined();
    });
  });
});
