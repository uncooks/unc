import { completionTestReplicas } from "../helpers/replica";
import { completionStore, setCompletionStoreForTests } from "@/server/replica/completions";
import { testCompletionAuthority } from "../helpers/runtime-signal";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "@/server/auth/auth";
import {
  mintClientWireframePreviewUrl,
  mintRuntimeWireframeSourcePair,
  verifyWireframeSourceToken,
} from "@/server/engine/wireframe-source";
import {
  clearWireframePresentationWaitersForTest,
  pendingWireframePresentationCount,
  reserveWireframePresentationRequest,
  completeWireframePresentation,
  waitForWireframePresentation,
} from "@/server/runtime/wireframe-waiter";
import { createCompletionHints } from "@/server/runtime/completion-hints";
import { wireframeRevisions, agents, taskAttachments } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import {
  associateWireframeWithTask,
  createWireframe,
  getWireframeRevision,
  reviseWireframe,
} from "@/server/engine/wireframes";
import { createWireframe as neutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { resolveMcpWireframeReadAuthority } from "@/server/engine/wireframe-ref-ingress";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";

const incarnation = "11111111-1111-4111-8111-111111111111";
const exact = {
  accountId: "account-1",
  hostProjectId: "project-host",
  targetProjectId: "project-target",
  revisionId: "revision-1",
  contentHash: "a".repeat(64),
  taskId: "task-1",
  agentId: 7,
};

function token(url: string): string {
  const value = new URL(url).searchParams.get("token");
  if (!value) throw new Error("missing token");
  return value;
}

afterEach(() => {
  setCompletionStoreForTests(undefined);
  clearWireframePresentationWaitersForTest();
  vi.useRealTimers();
});

describe("wireframe source capabilities", () => {
  it("mints paired runtime URLs from one frozen revision and capability id", async () => {
    const pair = await mintRuntimeWireframeSourcePair({
      ...exact,
      runtimeId: "runtime-1",
      executionGeneration: 3,
      spawnIncarnationId: incarnation,
    });
    const json = await verifyWireframeSourceToken(token(pair.jsonUrl));
    const png = await verifyWireframeSourceToken(token(pair.pngUrl));
    expect(json).toMatchObject({
      family: "runtime",
      representation: "json",
      revisionId: "revision-1",
      contentHash: exact.contentHash,
    });
    expect(png).toMatchObject({
      family: "runtime",
      representation: "png",
      revisionId: "revision-1",
      contentHash: exact.contentHash,
    });
    expect(json?.capabilityId).toBe(png?.capabilityId);
  });

  it("uses a distinct runtime-free client preview family", async () => {
    const url = await mintClientWireframePreviewUrl(exact);
    const capability = await verifyWireframeSourceToken(token(url));
    expect(capability).toMatchObject({ family: "client", representation: "png" });
    expect(capability).not.toHaveProperty("runtimeId");
  });

  it("keeps both source URLs on the revision frozen from a bare ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const owner = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "wireframe-freeze@example.com",
        password: "password12345",
        handle: "wireframe-freeze",
        organizationHandle: "wireframe-freeze-org",
      });
      const scaffold = await scaffoldTask(db, {
        accountId: owner.organizationId,
        userId: owner.userId,
        taskNumber: 41,
      });
      const root = neutralElements();
      const document = wireframeCopy(root);
      const base = await createWireframe({
        db,
        actor: { kind: "human", projectId: scaffold.projectId, userId: owner.userId },
        document,
        command: { id: "freeze-create", requestHash: "b".repeat(64) },
        rationale: "Create",
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          ref: base.ref,
        }),
      );
      const session = buildMcpSession(scaffold, "coordinator");
      const frozenAuthority = await resolveMcpWireframeReadAuthority(db, session, base.wire);
      const frozen = await getWireframeRevision(db, {
        projectId: scaffold.projectId,
        ref: frozenAuthority.exactRef,
      });

      const revisedDocument = structuredClone(document);
      revisedDocument.title = "Advanced head";
      const rootElement = revisedDocument.elements.find(
        (element) => element.id === revisedDocument.rootId,
      );
      if (!rootElement) throw new Error("missing root");
      rootElement.name = revisedDocument.title;
      const advanced = await reviseWireframe({
        db,
        actor: { kind: "human", projectId: scaffold.projectId, userId: owner.userId },
        baseRef: base.ref,
        document: revisedDocument,
        command: { id: "freeze-advance", requestHash: "c".repeat(64) },
        rationale: "Advance",
      });
      expect(advanced.id).not.toBe(frozen.id);
      await expect(
        resolveMcpWireframeReadAuthority(db, session, base.wire, frozenAuthority.readAuthority),
      ).rejects.toThrow();

      const pair = await mintRuntimeWireframeSourcePair({
        readScope: frozenAuthority.readScope,
        accountId: scaffold.accountId,
        hostProjectId: scaffold.projectId,
        targetProjectId: scaffold.projectId,
        revisionId: frozen.id,
        contentHash: frozen.contentHash,
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        runtimeId: "runtime-1",
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
      });
      const json = await verifyWireframeSourceToken(token(pair.jsonUrl));
      const png = await verifyWireframeSourceToken(token(pair.pngUrl));
      expect(json?.revisionId).toBe(base.id);
      expect(png?.revisionId).toBe(base.id);
      expect(json?.revisionId).not.toBe(advanced.id);
      expect(png?.revisionId).not.toBe(advanced.id);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("transient wireframe presentation", () => {
  it.each(["success", "invalid"] as const)(
    "observes remote %s with independent hints and atomic replay",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      const replicas = await completionTestReplicas();
      setCompletionStoreForTests(replicas.a);
      const a = createCompletionHints(),
        b = createCompletionHints();
      try {
        const task = await scaffoldTask(db, { taskNumber: 997, withWorker: false });
        const runtime = await createTestRuntime(db, {
          accountId: task.accountId,
        });
        await db
          .update(agents)
          .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
          .where(eq(agents.id, task.coordinator.id));
        const input = {
          id: crypto.randomUUID(),
          projectId: task.projectId,
          taskId: task.taskId,
          agentId: task.coordinator.id,
          runtimeId: runtime.runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          commandId: "present-command",
          path: "/scratch/ui.wireframe.json",
          baseRef: null,
          rationale: "Test remote completion",
        };
        const request = await reserveWireframePresentationRequest(db, input);
        expect(
          (await reserveWireframePresentationRequest(db, { ...input, id: crypto.randomUUID() })).id,
        ).toBe(request.id);
        await expect(
          reserveWireframePresentationRequest(db, { ...input, rationale: "changed" }),
        ).rejects.toThrow("different input");
        const hint = a.register(request.id, 5_000);
        const pending = Promise.withResolvers<undefined>();
        const result = waitForWireframePresentation(
          db,
          request,
          hint.settled,
          Date.now() + 5_000,
          () => {
            pending.resolve(undefined);
          },
        ).then(
          (revision) => ({ ref: revision.ref }),
          (error: Error) => ({ error: error.message }),
        );
        await pending.promise;
        setCompletionStoreForTests(replicas.b);
        const document = wireframeCopy(neutralElements());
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
        const signal = {
          type: "WireframePresented" as const,
          agentId: String(input.agentId),
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          presentId: request.id,
          contents: outcome === "success" ? JSON.stringify(document) : "invalid json",
        };
        setCompletionStoreForTests(replicas.b);
        await completeWireframePresentation(
          db,
          "wrong-runtime",
          signal,
          testCompletionAuthority(input.runtimeId),
        );
        setCompletionStoreForTests(replicas.b);
        await completeWireframePresentation(
          db,
          input.runtimeId,
          { ...signal, executionGeneration: 1 },
          testCompletionAuthority(input.runtimeId),
        );
        expect((await completionStore().read("wireframe", request.id))?.outcome.state).toBe(
          "pending",
        );
        setCompletionStoreForTests(replicas.b);
        if (outcome === "success") {
          const engine = await import("@/server/engine/wireframes");
          const commit = engine.commitPresentedWireframe;
          const committing = vi
            .spyOn(engine, "commitPresentedWireframe")
            .mockImplementationOnce(async (...args) => {
              await commit(...args);
              throw new Error("rollback after revision insertion");
            });
          await expect(
            completeWireframePresentation(
              db,
              input.runtimeId,
              signal,
              testCompletionAuthority(input.runtimeId),
            ),
          ).rejects.toThrow("rollback after revision");
          committing.mockRestore();
          expect(await db.select().from(wireframeRevisions)).toHaveLength(0);
          expect((await replicas.a.read("wireframe", request.id))?.outcome.state).toBe("pending");
          vi.spyOn(replicas.b, "finish").mockRejectedValueOnce(
            new Error("Redis reply lost after commit"),
          );
          await expect(
            completeWireframePresentation(
              db,
              input.runtimeId,
              signal,
              testCompletionAuthority(input.runtimeId),
            ),
          ).rejects.toThrow("Redis reply lost");
          expect(await db.select().from(wireframeRevisions)).toHaveLength(1);
          expect((await replicas.a.read("wireframe", request.id))?.outcome.state).toBe("pending");
        }
        await completeWireframePresentation(
          db,
          input.runtimeId,
          signal,
          testCompletionAuthority(input.runtimeId),
        );
        b.wake(request.id);
        expect(a.count()).toBe(1);
        const observed = await result;
        if (outcome === "success") expect(observed).toHaveProperty("ref");
        else expect(observed).toEqual({ error: "Wireframe file is not valid JSON" });
        setCompletionStoreForTests(replicas.b);
        await completeWireframePresentation(
          db,
          input.runtimeId,
          signal,
          testCompletionAuthority(input.runtimeId),
        );
        expect(await db.select().from(wireframeRevisions)).toHaveLength(
          outcome === "success" ? 1 : 0,
        );
        expect(await db.select().from(taskAttachments)).toHaveLength(outcome === "success" ? 1 : 0);
        hint.release();
        expect(a.count()).toBe(0);
      } finally {
        a.clear();
        b.clear();
        await replicas.close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("commits a valid late signal after caller timeout without retaining a closure", async () => {
    const { db, pglite } = await createTestDatabase();
    const replicas = await completionTestReplicas();
    setCompletionStoreForTests(replicas.a);
    const a = createCompletionHints();
    try {
      const task = await scaffoldTask(db, { taskNumber: 998, withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, task.coordinator.id));
      const request = await reserveWireframePresentationRequest(db, {
        id: crypto.randomUUID(),
        projectId: task.projectId,
        taskId: task.taskId,
        agentId: task.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        commandId: "late",
        path: "/scratch/ui.wireframe.json",
        baseRef: null,
        rationale: "Late completion",
      });
      const hint = a.register(request.id, 5_000);
      await expect(
        waitForWireframePresentation(db, request, hint.settled, Date.now() - 1),
      ).rejects.toThrow("timed out");
      hint.release();
      expect(a.count()).toBe(0);
      const document = wireframeCopy(neutralElements());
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
      setCompletionStoreForTests(replicas.b);
      await completeWireframePresentation(
        db,
        request.runtimeId,
        {
          type: "WireframePresented",
          agentId: String(request.agentId),
          presentId: request.id,
          executionGeneration: 0,
          spawnIncarnationId: incarnation,
          contents: JSON.stringify(document),
        },
        testCompletionAuthority(request.runtimeId),
      );
      await expect(
        waitForWireframePresentation(db, request, hint.settled, Date.now() - 1),
      ).resolves.toHaveProperty("ref");
      expect(pendingWireframePresentationCount()).toBe(0);
      const expired = await reserveWireframePresentationRequest(db, {
        ...request,
        commandId: "expired",
      });
      const delayed = {
        type: "WireframePresented" as const,
        agentId: String(request.agentId),
        presentId: expired.id,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        contents: JSON.stringify(document),
      };
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600_001);
      try {
        await completeWireframePresentation(
          db,
          request.runtimeId,
          delayed,
          testCompletionAuthority(request.runtimeId),
        );
        const replacement = await reserveWireframePresentationRequest(db, {
          ...request,
          commandId: "expired",
        });
        expect(replacement.id).not.toBe(expired.id);
        await completeWireframePresentation(
          db,
          request.runtimeId,
          delayed,
          testCompletionAuthority(request.runtimeId),
        );
        expect((await replicas.b.read("wireframe", replacement.id))?.outcome.state).toBe("pending");
        await db
          .update(agents)
          .set({ executionGeneration: 1 })
          .where(eq(agents.id, request.agentId));
        await completeWireframePresentation(
          db,
          request.runtimeId,
          { ...delayed, presentId: replacement.id },
          testCompletionAuthority(request.runtimeId),
        );
        expect((await replicas.b.read("wireframe", replacement.id))?.outcome).toMatchObject({
          state: "failed",
          errorType: "stale-owner",
        });
        expect(await db.select().from(wireframeRevisions)).toHaveLength(1);
      } finally {
        now.mockRestore();
      }
    } finally {
      a.clear();
      await replicas.close();
      await destroyTestDatabase(pglite);
    }
  });
});
