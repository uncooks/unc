import { WIREFRAME_RENDERER_BUILD } from "@/server/engine/wireframe-source";
import { afterEach, describe, expect, it } from "vitest";
import { GET as getJson } from "@/app/api/wireframe-source/json/route";
import { GET as getPng } from "@/app/api/wireframe-source/png/route";
import { eq } from "drizzle-orm";
import { agents, members, projectLinks, projects, taskAttachments } from "@/server/db/schema";
import {
  associateWireframeWithTask,
  createWireframe,
  reviseWireframe,
} from "@/server/engine/wireframes";
import { resolveMcpWireframeReadAuthority } from "@/server/engine/wireframe-ref-ingress";
import { createWireframe as neutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { signWireframeSourceToken } from "@/server/engine/wireframe-source";
import {
  resetWireframeCaptureForTests,
  setWireframeCaptureRendererForTests,
  WireframeCaptureError,
} from "@/server/wireframes/capture";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

afterEach(async () => {
  await resetWireframeCaptureForTests();
});

describe("wireframe private source routes", () => {
  it.each([
    ["json", getJson],
    ["png", getPng],
  ])("returns no-store on unauthorized %s requests", async (kind, handler) => {
    const response = await handler(new Request(`http://localhost/api/wireframe-source/${kind}`));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("serves exact runtime JSON and both runtime/client PNG families with live authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskNumber: 88, withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({
          runtimeId: runtime.runtimeId,
          executionGeneration: 3,
          turnIncarnationId: incarnation,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      const revision = await createWireframe({
        db,
        actor: {
          kind: "human",
          projectId: scaffold.projectId,
          userId: scaffold.userId,
        },
        document: wireframeCopy(neutralElements()),
        command: { id: "source-route-create", requestHash: "d".repeat(64) },
        rationale: "Create source fixture",
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          ref: revision.ref,
        }),
      );
      const common = {
        capabilityId: "capability-1",
        accountId: scaffold.accountId,
        hostProjectId: scaffold.projectId,
        targetProjectId: scaffold.projectId,
        revisionId: revision.id,
        contentHash: revision.contentHash,
        rendererBuild: WIREFRAME_RENDERER_BUILD,
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        readScope: { branch: "host" as const, managerAuthority: false, userId: scaffold.userId },
      };
      const runtimeJson = await signWireframeSourceToken({
        ...common,
        family: "runtime",
        representation: "json",
        runtimeId: runtime.runtimeId,
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
      });
      const jsonResponse = await getJson(
        new Request(
          `http://localhost/api/wireframe-source/json?token=${encodeURIComponent(runtimeJson)}`,
        ),
      );
      expect(jsonResponse.status).toBe(200);
      expect(jsonResponse.headers.get("cache-control")).toBe("private, no-store");
      await expect(jsonResponse.text()).resolves.toBe(revision.canonicalJson);

      const pngBytes = Buffer.from([137, 80, 78, 71]);
      const runtimePngAuthority = {
        ...common,
        family: "runtime" as const,
        representation: "png" as const,
        runtimeId: runtime.runtimeId,
        executionGeneration: 3,
        spawnIncarnationId: incarnation,
      };
      const runtimePngToken = await signWireframeSourceToken(runtimePngAuthority);
      const pngRequest = () =>
        new Request(
          `http://localhost/api/wireframe-source/png?token=${encodeURIComponent(runtimePngToken)}`,
        );
      setWireframeCaptureRendererForTests(() =>
        Promise.reject(new WireframeCaptureError("capture unavailable", 503, 1, "unavailable")),
      );
      const unavailable = await getPng(pngRequest());
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get("cache-control")).toBe("private, no-store");
      expect(unavailable.headers.get("retry-after")).toBe("1");

      await resetWireframeCaptureForTests();
      setWireframeCaptureRendererForTests(() =>
        Promise.reject(new WireframeCaptureError("capture queue full", 429, 3, "queue_full")),
      );
      const bounded = await getPng(pngRequest());
      expect(bounded.status).toBe(429);
      expect(bounded.headers.get("cache-control")).toBe("private, no-store");
      expect(bounded.headers.get("retry-after")).toBe("3");

      await resetWireframeCaptureForTests();
      setWireframeCaptureRendererForTests(() => Promise.reject(new Error("browser crashed")));
      const crashed = await getPng(pngRequest());
      expect(crashed.status).toBe(503);
      expect(crashed.headers.get("cache-control")).toBe("private, no-store");

      await resetWireframeCaptureForTests();
      setWireframeCaptureRendererForTests(() => Promise.resolve(pngBytes));
      const [client] = await db
        .insert(agents)
        .values({
          taskId: scaffold.taskId,
          roleId: scaffold.coordinatorRoleId,
          instanceIndex: 2,
          source: "client_mcp",
          wireName: "client",
          worktreePath: "",
          branchName: "",
          state: "working",
          agentConfig: { type: "claude", model: "sonnet" },
        })
        .returning({ id: agents.id });
      if (!client) throw new Error("missing client agent");
      for (const authority of [
        runtimePngAuthority,
        {
          ...common,
          agentId: client.id,
          readScope: { ...common.readScope, managerAuthority: true },
          family: "client" as const,
          representation: "png" as const,
        },
      ]) {
        const pngToken = await signWireframeSourceToken(authority);
        const pngResponse = await getPng(
          new Request(
            `http://localhost/api/wireframe-source/png?token=${encodeURIComponent(pngToken)}`,
          ),
        );
        expect(pngResponse.status).toBe(200);
        expect(pngResponse.headers.get("cache-control")).toBe("private, no-store");
        expect(Buffer.from(await pngResponse.arrayBuffer())).toEqual(pngBytes);
      }

      await db
        .update(agents)
        .set({ executionGeneration: 4 })
        .where(eq(agents.id, scaffold.coordinator.id));
      const denied = await getJson(
        new Request(
          `http://localhost/api/wireframe-source/json?token=${encodeURIComponent(runtimeJson)}`,
        ),
      );
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks a directed linked-project grant on every source request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const target = await scaffoldTask(db, {
        taskNumber: 89,
        taskSlug: "wireframe-source-target",
        withWorker: false,
      });
      const host = await scaffoldTask(db, {
        accountId: target.accountId,
        userId: target.userId,
        taskNumber: 90,
        taskSlug: "wireframe-source-host",
        withWorker: false,
      });
      const linkId = crypto.randomUUID();
      await db.insert(projectLinks).values({
        id: linkId,
        accountId: host.accountId,
        sourceProjectId: host.projectId,
        targetProjectId: target.projectId,
      });
      const runtime = await createTestRuntime(db, {
        accountId: host.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, host.coordinator.id));
      const revision = await createWireframe({
        db,
        actor: { kind: "human", projectId: target.projectId, userId: target.userId },
        document: wireframeCopy(neutralElements()),
        command: { id: "linked-source-create", requestHash: "e".repeat(64) },
        rationale: "Create linked source fixture",
      });
      await db.transaction((tx) =>
        associateWireframeWithTask(tx, {
          projectId: target.projectId,
          taskId: target.taskId,
          ref: revision.ref,
        }),
      );
      const token = await signWireframeSourceToken({
        family: "runtime",
        representation: "json",
        capabilityId: "linked-capability",
        accountId: host.accountId,
        hostProjectId: host.projectId,
        targetProjectId: target.projectId,
        revisionId: revision.id,
        contentHash: revision.contentHash,
        rendererBuild: WIREFRAME_RENDERER_BUILD,
        taskId: host.taskId,
        agentId: host.coordinator.id,
        runtimeId: runtime.runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        readScope: { branch: "link", managerAuthority: false, userId: host.userId },
      });
      const request = () =>
        new Request(
          `http://localhost/api/wireframe-source/json?token=${encodeURIComponent(token)}`,
        );
      expect((await getJson(request())).status).toBe(200);

      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, target.projectId));
      expect((await getJson(request())).status).toBe(404);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: null })
        .where(eq(projects.id, target.projectId));
      await db.delete(projectLinks).where(eq(projectLinks.id, linkId));
      const denied = await getJson(request());
      expect(denied.status).toBe(404);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("binds an unlinked Manager PNG to the exact attachment, revision and recipient", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const target = await scaffoldTask(db, { taskNumber: 92, withWorker: false });
      const host = await scaffoldTask(db, {
        accountId: target.accountId,
        userId: target.userId,
        taskNumber: 93,
      });
      await db
        .update(agents)
        .set({ source: "client_mcp" })
        .where(eq(agents.id, host.coordinator.id));
      const actor = { kind: "human" as const, projectId: target.projectId, userId: target.userId };
      const revision = await createWireframe({
        db,
        actor,
        document: wireframeCopy(neutralElements()),
        command: { id: "manager-source-create", requestHash: "e".repeat(64) },
        rationale: "Create attachment source",
      });
      const [participation] = await db.transaction(async (tx) => {
        await associateWireframeWithTask(tx, {
          projectId: target.projectId,
          taskId: target.taskId,
          ref: revision.ref,
        });
        return tx
          .select({ id: taskAttachments.id })
          .from(taskAttachments)
          .where(eq(taskAttachments.wireframeId, revision.wireframeId));
      });
      if (!participation) throw new Error("missing target participation");
      const revisedElements = neutralElements();
      const root = revisedElements[0];
      if (!root) throw new Error("missing root element");
      root.name = "Different revision";
      const advanced = await reviseWireframe({
        db,
        actor,
        baseRef: revision.ref,
        document: wireframeCopy(revisedElements),
        command: { id: "manager-source-revise", requestHash: "f".repeat(64) },
        rationale: "Advance attachment source",
      });
      const grantId = crypto.randomUUID();
      const grant = {
        id: grantId,
        taskId: host.taskId,
        accountId: host.accountId,
        taskProjectId: host.projectId,
        sourceProjectId: target.projectId,
        wireframeId: revision.wireframeId,
        wireframeRevisionId: revision.id,
        kind: "wireframeRevision" as const,
        wireframeRole: "citation" as const,
        independent: true,
      };
      await db.insert(taskAttachments).values(grant);
      const session = buildMcpSession(host, "coordinator", { source: "client_mcp" });
      const resolved = await resolveMcpWireframeReadAuthority(db, session, revision.ref);
      expect(resolved.readScope).toEqual({
        branch: "attachment",
        attachmentId: grantId,
        managerAuthority: true,
        userId: host.userId,
      });
      await expect(resolveMcpWireframeReadAuthority(db, session, revision.wire)).rejects.toThrow();
      await expect(resolveMcpWireframeReadAuthority(db, session, advanced.ref)).rejects.toThrow();
      const authority = {
        family: "client" as const,
        representation: "png" as const,
        readScope: resolved.readScope,
        capabilityId: "manager-capability",
        accountId: host.accountId,
        hostProjectId: host.projectId,
        targetProjectId: target.projectId,
        revisionId: revision.id,
        contentHash: revision.contentHash,
        rendererBuild: WIREFRAME_RENDERER_BUILD,
        taskId: host.taskId,
        agentId: host.coordinator.id,
      };
      async function png(claims = authority) {
        const signed = await signWireframeSourceToken(claims);
        return getPng(
          new Request(
            `http://localhost/api/wireframe-source/png?token=${encodeURIComponent(signed)}`,
          ),
        );
      }
      setWireframeCaptureRendererForTests(() => Promise.resolve(Buffer.from("png")));
      expect((await png()).status).toBe(200);
      expect((await png({ ...authority, agentId: target.coordinator.id })).status).toBe(404);
      expect((await png({ ...authority, taskId: target.taskId })).status).toBe(404);
      expect(
        (
          await png({
            ...authority,
            revisionId: advanced.id,
            contentHash: advanced.contentHash,
          })
        ).status,
      ).toBe(404);
      await db.delete(taskAttachments).where(eq(taskAttachments.id, participation.id));
      expect((await png()).status).toBe(200);
      await db.insert(taskAttachments).values({
        ...grant,
        id: participation.id,
        taskId: target.taskId,
        taskProjectId: target.projectId,
        kind: "wireframe",
        wireframeRole: "participation",
        wireframeRevisionId: null,
      });
      await db.insert(projectLinks).values({
        id: crypto.randomUUID(),
        accountId: host.accountId,
        sourceProjectId: host.projectId,
        targetProjectId: target.projectId,
      });
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: new Date() })
        .where(eq(projects.id, target.projectId));
      expect((await png()).status).toBe(404);
      await db
        .update(projects)
        .set({ canvasDeletionStartedAt: null })
        .where(eq(projects.id, target.projectId));
      await db.delete(taskAttachments).where(eq(taskAttachments.id, grantId));
      const replacementId = crypto.randomUUID();
      await db.insert(taskAttachments).values({ ...grant, id: replacementId });
      await expect(
        resolveMcpWireframeReadAuthority(db, session, revision.ref, resolved.readAuthority),
      ).rejects.toThrow();
      expect((await png()).status).toBe(404);
      const replacement = await resolveMcpWireframeReadAuthority(db, session, revision.ref);
      const newAuthority = {
        ...authority,
        capabilityId: "replacement-manager-capability",
        readScope: replacement.readScope,
      };
      await resetWireframeCaptureForTests();
      setWireframeCaptureRendererForTests(() => Promise.resolve(Buffer.from("png")));
      expect((await png(newAuthority)).status).toBe(200);
      await db.delete(members).where(eq(members.id, host.membershipId));
      expect((await png(newAuthority)).status).toBe(404);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
