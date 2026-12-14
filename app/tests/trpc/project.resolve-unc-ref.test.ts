import os from "node:os";
/**
 * Coverage for `project.resolveUncRef` — one ref in, the ids `UncRefDrawer`
 * needs out, for all thirteen kinds.
 *
 * Also the home of the artifact fence assertions: a ref naming another
 * project's slug is refused, and a non-member is refused outright.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  formatArtifactRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatObservationRef,
  formatPlanRef,
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatResultItemRef,
  formatResultRef,
  formatTaskRef,
  formatTodoRef,
  formatValidationFindingRef,
  formatValidationRef,
  formatWireframeRef,
  formatWireframeRevisionRef,
} from "@/lib/unc-ref";
import { createWireframeDocument } from "@/lib/wireframe/model";
import { getAuth } from "@/server/auth/auth";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import {
  artifacts,
  documentBindings,
  documentObservations,
  documents,
  integrationEntities,
  plans,
  resultAttempts,
  resultItems,
  taskPlanCycleClaims,
  taskResults,
  todos,
  validationFindings,
  validations,
} from "@/server/db/schema";
import { mcpCreateDocument } from "@/server/engine/documents";
import { createWireframe } from "@/server/engine/wireframes";
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { seedSlackIntegration } from "../helpers/slack";

interface Fixture {
  tag: string;
  s: ScaffoldResult;
  caller: ReturnType<typeof appRouter.createCaller>;
  headers: Headers;
  documentId: string;
  revisionId: string;
  planNumber: number;
  resultNumber: number;
  resultId: string;
  attemptId: string;
  observationNumber: number;
  artifactSeq: number;
  validationNumber: number;
}

async function callerFor(db: TestDb, headers: Headers) {
  const ctx = await createTRPCContext(headers);
  ctx.db = db;
  return appRouter.createCaller(ctx);
}

/** One project carrying a row of every resolvable kind. */
async function seedEverything(db: TestDb, tag: string): Promise<Fixture> {
  const auth = await getAuth();
  const { headers, organizationId, userId } = await signUpAndCreateOrganization({
    auth,
    email: `ur-${tag}@example.com`,
    password: "password12345",
    handle: `ur${tag}`,
    organizationHandle: `ur-org-${tag}`,
  });
  const s = await scaffoldTask(db, {
    accountId: organizationId,
    userId,
    withWorker: false,
    taskNumber: 62,
    taskSlug: `ur-t-${tag}`,
  });
  const session = buildMcpSession(s, "coordinator", { source: "client_mcp" });

  await db.insert(todos).values({
    id: ulid(),
    taskId: s.taskId,
    seq: 3,
    content: "Do the exact thing.",
    kind: "todo",
    targetType: "agent",
    targetAgentId: s.coordinator.id,
  });

  const document = await mcpCreateDocument(db, session, {
    placement: "library",
    title: "Ref target",
    body: "# Body",
    rationale: "Seed the resolver test.",
  });
  const [documentRow] = await db.select().from(documents).where(eq(documents.id, document.id));
  if (!documentRow) throw new Error("document fixture missing");
  if (documentRow.currentRevisionId === null) throw new Error("live document revision missing");

  await ensureTaskPlanCycleClaimTx(db, s.taskId, 1);
  const [claim] = await db
    .select()
    .from(taskPlanCycleClaims)
    .where(eq(taskPlanCycleClaims.taskId, s.taskId));
  if (!claim) throw new Error("plan claim fixture missing");
  await db.insert(plans).values([
    {
      id: `${tag}-plan-1`,
      taskId: s.taskId,
      content: "# Plan r1",
      approvalStatus: "rejected",
      cycle: claim.cycle,
      revision: 1,
      isCurrent: false,
    },
    {
      id: `${tag}-plan-2`,
      taskId: s.taskId,
      content: "# Plan r2",
      approvalStatus: "pending",
      cycle: claim.cycle,
      revision: 2,
      isCurrent: true,
    },
  ]);

  const result = await seedSubmittedResult(db, s.taskId, "Result summary");
  const [resultRow] = await db
    .select()
    .from(taskResults)
    .where(eq(taskResults.id, result.resultId));
  if (!resultRow) throw new Error("Result fixture missing");
  await db.insert(resultItems).values({
    id: `${tag}-item`,
    projectId: s.projectId,
    attemptId: result.attemptId,
    position: 0,
    registeredType: "task",
    role: "supporting",
    title: "Task item",
    displayMetadata: { task: formatTaskRef(s.projectSlug, s.taskNumber) },
    directTaskId: s.taskId,
  });

  await db.insert(validations).values({
    id: `${tag}-validation`,
    projectId: s.projectId,
    number: 7,
    taskId: s.taskId,
    kind: "result",
    status: "completed",
    result: "Validation body",
    commitSha: "a".repeat(40),
  });
  await db.insert(validationFindings).values({
    id: `${tag}-finding`,
    projectId: s.projectId,
    validationId: `${tag}-validation`,
    attemptId: result.attemptId,
    submittedHeadSha: "a".repeat(40),
    position: 0,
    severity: "MAJOR",
    title: "Finding title",
    detail: "Finding detail",
    path: "src/read.ts",
    artifactIds: [],
    status: "closed",
    closedReason: "resolved",
    lineageRootFindingId: `${tag}-finding`,
  });

  const slack = await seedSlackIntegration(db, s);
  const entityId = ulid();
  const bindingId = ulid();
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: s.accountId,
    providerScopeId: slack.providerScopeId,
    accountIntegrationId: slack.integration.id,
    entityKind: "document",
    externalId: `canvas-${tag}`,
  });
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: s.accountId,
    projectId: s.projectId,
    documentId: document.id,
    accountIntegrationId: slack.integration.id,
    providerScopeId: slack.providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: slack.binding.id,
    creationProvenance: "resolver_test",
    createdByUserId: s.userId,
  });
  await db.insert(documentObservations).values({
    id: ulid(),
    projectId: s.projectId,
    number: 9,
    bindingId,
    documentId: document.id,
    documentRevisionId: documentRow.currentRevisionId,
    providerRevisionToken: "canvas-v1",
    cause: "resolver_test",
    observedAt: new Date("2026-09-01T12:00:00.000Z"),
    availability: "available",
  });

  const uploads = await fs.mkdtemp(path.join(os.tmpdir(), "unc-resolve-"));
  onTestFinished(() => fs.rm(uploads, { recursive: true, force: true }));
  await db.insert(artifacts).values({
    id: `${tag}-artifact`,
    taskId: s.taskId,
    projectId: s.projectId,
    agentId: s.coordinator.id,
    type: "commit",
    title: "Commit artifact",
    seq: 42,
    refData: { sha: "b".repeat(40), branch: "main" },
  });
  await createWireframe({
    db,
    actor: { kind: "human", projectId: s.projectId, userId },
    document: createWireframeDocument(),
    command: { id: `resolver-${tag}`, requestHash: "a".repeat(64) },
    rationale: "Seed the resolver test.",
  });

  return {
    tag,
    s,
    caller: await callerFor(db, headers),
    headers,
    documentId: document.id,
    revisionId: documentRow.currentRevisionId,
    planNumber: claim.number,
    resultNumber: resultRow.number,
    resultId: result.resultId,
    attemptId: result.attemptId,
    observationNumber: 9,
    artifactSeq: 42,
    validationNumber: 7,
  };
}

describe("project.resolveUncRef", () => {
  it("resolves one target per kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedEverything(db, ulid().slice(0, 8).toLowerCase());
      const slug = f.s.projectSlug;
      const resolve = (ref: string) =>
        f.caller.project.resolveUncRef({ projectId: f.s.projectId, ref });

      expect(await resolve(formatTaskRef(slug, f.s.taskNumber))).toEqual({
        kind: "task",
        taskId: f.s.taskId,
      });
      expect(await resolve(formatTodoRef(slug, f.s.taskNumber, 3))).toEqual({
        kind: "todo",
        taskId: f.s.taskId,
        seq: 3,
      });
      expect(await resolve(formatDocumentRef(slug, 1))).toEqual({
        kind: "document",
        documentId: f.documentId,
        revisionId: null,
      });
      expect(await resolve(formatDocumentRevisionRef(slug, 1, 1))).toEqual({
        kind: "document",
        documentId: f.documentId,
        revisionId: f.revisionId,
      });
      expect(await resolve(formatWireframeRef(slug, 1))).toEqual({
        kind: "wireframe",
        wire: formatWireframeRef(slug, 1),
        ref: formatWireframeRevisionRef(slug, 1, 1),
      });
      expect(await resolve(formatWireframeRevisionRef(slug, 1, 1))).toEqual({
        kind: "wireframe",
        wire: formatWireframeRef(slug, 1),
        ref: formatWireframeRevisionRef(slug, 1, 1),
      });
      // A bare plan ref names the cycle, so it lands on the newest revision.
      expect(await resolve(formatPlanRef(slug, f.planNumber))).toEqual({
        kind: "plan",
        taskId: f.s.taskId,
        planId: `${f.tag}-plan-2`,
      });
      expect(await resolve(formatPlanRevisionRef(slug, f.planNumber, 1))).toEqual({
        kind: "plan",
        taskId: f.s.taskId,
        planId: `${f.tag}-plan-1`,
      });

      expect(await resolve(formatResultRef(slug, f.resultNumber))).toEqual({
        kind: "result",
        taskId: f.s.taskId,
        resultId: f.resultId,
        attemptId: null,
        itemRef: null,
      });
      expect(await resolve(formatResultAttemptRef(slug, f.resultNumber, 1))).toEqual({
        kind: "result",
        taskId: f.s.taskId,
        resultId: f.resultId,
        attemptId: f.attemptId,
        itemRef: null,
      });
      // The item's own ref, echoed back: `ResultPanel` matches on it, so the
      // client never redoes the position arithmetic.
      expect(await resolve(formatResultItemRef(slug, f.resultNumber, 1, 1))).toEqual({
        kind: "result",
        taskId: f.s.taskId,
        resultId: f.resultId,
        attemptId: f.attemptId,
        itemRef: formatResultItemRef(slug, f.resultNumber, 1, 1),
      });

      expect(await resolve(formatValidationRef(slug, f.validationNumber))).toMatchObject({
        kind: "validation",
        taskId: f.s.taskId,
        findingRef: null,
      });
      expect(await resolve(formatValidationFindingRef(slug, f.validationNumber, 1))).toMatchObject({
        kind: "validation",
        findingRef: formatValidationFindingRef(slug, f.validationNumber, 1),
      });

      expect(await resolve(formatObservationRef(slug, "slack", f.observationNumber))).toEqual({
        kind: "document",
        documentId: f.documentId,
        revisionId: f.revisionId,
      });

      expect(await resolve(formatArtifactRef(slug, f.artifactSeq))).toEqual({
        kind: "artifact",
        artifact: { id: `${f.tag}-artifact`, type: "commit", title: "Commit artifact", seq: 42 },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // Whether a finding is open is a presentation input the findings body reads
  // for itself. Carrying it here would be a two-hop race.
  it("says nothing about a finding's status", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedEverything(db, ulid().slice(0, 8).toLowerCase());
      const target = await f.caller.project.resolveUncRef({
        projectId: f.s.projectId,
        ref: formatValidationFindingRef(f.s.projectSlug, f.validationNumber, 1),
      });
      expect(target).not.toBeNull();
      expect(Object.keys(target ?? {}).sort()).toEqual([
        "findingRef",
        "kind",
        "taskId",
        "validationId",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // The Slack details panel links an item as `?ref=<item ref>`. Once a later
  // attempt is current, the ref still names its own attempt, never the current one.
  it("resolves an earlier attempt's item ref to that attempt after a resubmission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedEverything(db, ulid().slice(0, 8).toLowerCase());
      const [first] = await db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, f.attemptId));
      if (!first) throw new Error("attempt fixture missing");
      await db
        .update(resultAttempts)
        .set({ state: "changes_requested" })
        .where(eq(resultAttempts.id, first.id));
      const secondId = ulid();
      await db.insert(resultAttempts).values({
        id: secondId,
        projectId: first.projectId,
        taskId: first.taskId,
        resultId: first.resultId,
        cycle: first.cycle,
        attemptNumber: 2,
        coordinatorAgentId: first.coordinatorAgentId,
        commandId: `resubmit:${secondId}`,
        summary: "Second attempt",
        requestHash: "2".repeat(64),
        validationRequired: false,
        state: "submitted",
      });
      await db
        .update(taskResults)
        .set({ currentAttemptId: secondId })
        .where(eq(taskResults.id, f.resultId));
      const itemRef = formatResultItemRef(f.s.projectSlug, f.resultNumber, 1, 1);
      expect(
        await f.caller.project.resolveUncRef({ projectId: f.s.projectId, ref: itemRef }),
      ).toEqual({
        kind: "result",
        taskId: f.s.taskId,
        resultId: f.resultId,
        attemptId: f.attemptId,
        itemRef,
      });
      expect(
        await f.caller.project.resolveUncRef({
          projectId: f.s.projectId,
          ref: formatResultItemRef(f.s.projectSlug, f.resultNumber, 2, 1),
        }),
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns null for a number that does not exist, per kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedEverything(db, ulid().slice(0, 8).toLowerCase());
      const slug = f.s.projectSlug;
      const resolve = (ref: string) =>
        f.caller.project.resolveUncRef({ projectId: f.s.projectId, ref });
      expect(await resolve(formatTaskRef(slug, 9999))).toBeNull();
      expect(await resolve(formatTodoRef(slug, f.s.taskNumber, 999))).toBeNull();
      expect(await resolve(formatPlanRef(slug, 9999))).toBeNull();
      expect(await resolve(formatPlanRevisionRef(slug, f.planNumber, 99))).toBeNull();
      expect(await resolve(formatResultRef(slug, 9999))).toBeNull();
      expect(await resolve(formatResultAttemptRef(slug, f.resultNumber, 99))).toBeNull();
      expect(await resolve(formatResultItemRef(slug, f.resultNumber, 1, 99))).toBeNull();
      expect(await resolve(formatValidationRef(slug, 9999))).toBeNull();
      expect(await resolve(formatValidationFindingRef(slug, f.validationNumber, 99))).toBeNull();
      expect(await resolve(formatObservationRef(slug, "slack", 9999))).toBeNull();
      expect(await resolve(formatArtifactRef(slug, 9999))).toBeNull();
      expect(await resolve(formatDocumentRef(slug, 9999))).toBeNull();
      expect(await resolve(formatWireframeRef(slug, 9999))).toBeNull();
      expect(await resolve(formatWireframeRevisionRef(slug, 1, 99))).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a ref whose slug is not the passed project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedEverything(db, ulid().slice(0, 8).toLowerCase());
      expect(
        await f.caller.project.resolveUncRef({
          projectId: f.s.projectId,
          ref: formatArtifactRef("some-other-project", f.artifactSeq),
        }),
      ).toBeNull();
      expect(
        await f.caller.project.resolveUncRef({ projectId: f.s.projectId, ref: "not a ref" }),
      ).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a non-member with NOT_FOUND", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const tag = ulid().slice(0, 8).toLowerCase();
      const f = await seedEverything(db, tag);
      const auth = await getAuth();
      const outsider = await signUpAndCreateOrganization({
        auth,
        email: `ur-out-${tag}@example.com`,
        password: "password12345",
        handle: `uro${tag}`,
        organizationHandle: `ur-out-org-${tag}`,
      });
      const outsiderCaller = await callerFor(db, outsider.headers);
      await expect(
        outsiderCaller.project.resolveUncRef({
          projectId: f.s.projectId,
          ref: formatArtifactRef(f.s.projectSlug, f.artifactSeq),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
