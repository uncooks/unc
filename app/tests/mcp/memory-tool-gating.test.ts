import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { attachFixtureRepository } from "../helpers/fixtures";
import { seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it, beforeEach } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import {
  events,
  memories,
  memoryKinds,
  memoryStages,
  projectLinks,
  projects,
  userApiTokens,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, makeWorkerValidator, scaffoldTask } from "../helpers/fixtures";
import { renderToolResult } from "@/server/mcp/render";
import type { JsonObject } from "@/lib/json-value";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface ToolsListResponse {
  result?: { tools: { name: string }[] };
}

const MEMORY_CRUD = [
  "memory_search",
  "get_memory",
  "save_memory",
  "update_memory",
  "patch_memory",
  "delete_memory",
] as const;

async function listToolNames(token: string, asMem: boolean): Promise<Set<string>> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(asMem ? { "x-unc-client": "mem" } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  const body = (await res.json()) as ToolsListResponse;
  return new Set((body.result?.tools ?? []).map((t) => t.name));
}

async function listKinds(token: string, project?: string, asMem = false) {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(asMem ? { "x-unc-client": "mem" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_memory_kinds", arguments: project === undefined ? {} : { project } },
      }),
    }),
  );
  const body = (await res.json()) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
  return body.result;
}

async function tokenFor(
  s: Awaited<ReturnType<typeof scaffoldTask>>,
  wireName: string,
  role: "coordinator" | "worker",
  taskNumber: number,
): Promise<string> {
  return signMcpJwt(
    {
      sub: wireName,
      task: formatTaskSessionClaimForTest(taskNumber),
      projectId: s.projectId,
      role,
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

describe("memory tool visibility gating", () => {
  it("manager memory calls render text while mem calls retain JSON and version envelopes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 604, taskSlug: "task-604" });
      await db
        .update(projects)
        .set({ memorySettings: { search_mode: "lexical", chunk: { skipKinds: ["entity"] } } })
        .where(eq(projects.id, s.projectId));
      await db.insert(memoryKinds).values({
        id: ulid(),
        projectId: s.projectId,
        name: "entity",
        description: "Entity memories",
      });
      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const agent = await seedClientMcpAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: agent.id,
        label: "Text memory PAT",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      const call = async (name: string, args: JsonObject = {}, asMem = false) => {
        const res = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${pat.raw}`,
              "mcp-protocol-version": "2024-11-05",
              ...(asMem ? { "x-unc-client": "mem" } : {}),
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
        );
        const body = (await res.json()) as {
          result?: { isError?: boolean; content: { text: string }[] };
        };
        expect(body.result?.isError).not.toBe(true);
        return body.result?.content[0]?.text ?? "";
      };
      expect(await call("memory_search", { query: "quartz" })).toBe("none");
      const saved = await call("save_memory", {
        kind: "entity",
        description: "quartz memory",
        content: "Quartz body",
      });
      expect(saved).toMatch(/^\d+\nwarning: no_references$/u);
      const id = Number(saved.split("\n")[0]);
      expect(await call("memory_search", { query: "quartz" })).toBe(
        `${id}\t[entity]\tquartz memory`,
      );
      expect(await call("memory_search", { query: "quartz" }, true)).toBe(
        JSON.stringify({ memories: [{ id, description: "quartz memory", kind: "entity" }] }),
      );
      const machineSave = await call(
        "save_memory",
        { kind: "entity", description: "second memory", content: "Second body" },
        true,
      );
      expect(machineSave).toBe(
        `version: 1\n\n${JSON.stringify({ id: id + 1, warnings: ["no_references"] })}`,
      );
      const plainRead = await call("get_memory", { id });
      expect(plainRead).toContain("\n\nQuartz body");
      expect(await call("get_memory", { id }, true)).toBe(
        plainRead.replace("chars:", "version: 1\nchars:"),
      );
      expect(await call("list_memory_kinds")).toBe("entity\tEntity memories");
      expect(await call("list_memory_kinds", {}, true)).toBe(
        JSON.stringify({ kinds: [{ name: "entity", description: "Entity memories" }] }),
      );
      expect(await call("list_memory_projects")).toBe(`${s.projectSlug}\thost\tmemory on`);
      expect(
        await call("repair_memory_conflict", {
          task: `unc://${s.projectSlug}/task/604`,
          action: "list",
        }),
      ).toBe("none");

      // A read-only destination keeps its own description, whatever the repair asks for.
      const [shared] = await db
        .update(memories)
        .set({ readOnly: true, description: "Destination wording", version: 2 })
        .where(and(eq(memories.projectId, s.projectId), eq(memories.seq, id)))
        .returning();
      if (!shared) throw new Error("shared memory missing");
      const base = {
        description: "quartz memory",
        content: shared.content,
        kindId: shared.kindId,
        visibility: shared.visibility,
      };
      const proposed = { ...base, description: "Staged wording" };
      const stageId = ulid();
      await db.insert(memoryStages).values({
        ...proposed,
        id: stageId,
        projectId: s.projectId,
        ownerTaskId: s.taskId,
        cycle: 1,
        seq: id,
        memoryId: shared.id,
        op: "update",
        baseKind: "shared",
        baseVersion: 1,
        baseDescription: base.description,
        baseContent: base.content,
        baseKindId: base.kindId,
        baseVisibility: base.visibility,
        status: "conflict",
        revision: 2,
        conflict: {
          base: { ...base, version: "1" },
          current: { ...base, description: shared.description, version: "2" },
          proposed: { ...proposed, version: `s${stageId}.1` },
          markerContent: base.content,
          categories: ["description", "destination_immutable"],
        },
      });
      const repair = { task: `unc://${s.projectSlug}/task/604`, memory: id };
      await call("repair_memory_conflict", { ...repair, action: "get" });
      await call("repair_memory_conflict", {
        ...repair,
        action: "resolve",
        stage_version: `s${stageId}.2`,
        destination_version: "2",
        content: shared.content,
        description: "Requested wording",
      });
      const [written] = await db.select().from(memoryStages).where(eq(memoryStages.id, stageId));
      expect(written).toMatchObject({ status: "pending", description: "Destination wording" });
      const repairs = await db
        .select({ payload: events.payload })
        .from(events)
        .where(sql`${events.payload}->>'tool' = 'repair_memory_conflict'`)
        .orderBy(events.id);
      expect(
        repairs.map(({ payload }) => ("rowTarget" in payload ? payload.rowTarget : undefined)),
      ).toEqual([
        undefined,
        { name: "Staged wording", memory: { seq: id, stageId } },
        { name: written?.description, memory: { seq: id, stageId } },
      ]);

      const session = buildMcpSession(s, "coordinator");
      expect(
        renderToolResult(
          "memory_search",
          {
            memories: [
              {
                id: 7,
                ref: "linked#7",
                kind: "flow",
                description: "One\nline",
                matchedChunk: "Match\ttext",
              },
            ],
          },
          session,
        ),
      ).toBe("linked#7\t[flow]\tOne line\n      ↳ matched: Match text");
      for (const name of ["save_memory", "update_memory", "patch_memory", "delete_memory"]) {
        expect(
          renderToolResult(
            name,
            {
              ok: true,
              warnings: ["no_references"],
              suggestions: [{ id: 9, region: "Related\nregion" }],
            },
            session,
          ),
        ).toBe("ok\nwarning: no_references\npossible link: 9 — Related region");
      }
      expect(
        renderToolResult(
          "repair_memory_conflict",
          { heads: [{ seq: 7, version: "s1.2" }] },
          session,
        ),
      ).toBe("7\tversion s1.2");
      expect(
        renderToolResult(
          "repair_memory_conflict",
          {
            memory: 7,
            stage_version: "s1.2",
            destination_version: "3",
            description: "Draft",
            content: "Draft\nbody",
            current: { description: "Shared", visibility: 7, content: "Shared\nbody" },
          },
          session,
        ),
      ).toBe(
        "memory: 7\nstage_version: s1.2\ndestination_version: 3\ndescription: Draft\ncontent:\nDraft\nbody\ncurrent.description: Shared\ncurrent.visibility: 7\ncurrent.content:\nShared\nbody",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("coordinator: CRUD hidden on normal connection, present via mem; changelog always present", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 501, taskSlug: "task-501" });
      const token = await tokenFor(s, s.coordinator.wireName, "coordinator", 501);

      const normal = await listToolNames(token, false);
      for (const t of MEMORY_CRUD) expect(normal.has(t)).toBe(false);
      expect(normal.has("list_memory_kinds")).toBe(false);
      // Coordinator keeps interactive changelog access regardless of client.
      expect(normal.has("memory_changelog")).toBe(true);

      const viaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(viaMem.has(t)).toBe(true);
      expect(viaMem.has("list_memory_kinds")).toBe(true);
      expect(viaMem.has("memory_changelog")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("worker: no memory tools on normal connection, CRUD via mem, never changelog", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 502, taskSlug: "task-502" });
      if (!s.worker) throw new Error("expected worker");
      const token = await tokenFor(s, s.worker.wireName, "worker", 502);

      const normal = await listToolNames(token, false);
      for (const t of MEMORY_CRUD) expect(normal.has(t)).toBe(false);
      expect(normal.has("list_memory_kinds")).toBe(false);
      expect(normal.has("memory_changelog")).toBe(false);

      const viaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(viaMem.has(t)).toBe(true);
      expect(viaMem.has("list_memory_kinds")).toBe(true);
      // Workers never get the changelog tool.
      expect(viaMem.has("memory_changelog")).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("validator: changelog present on its normal connection to review memory changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 503, taskSlug: "task-503" });
      if (!s.worker) throw new Error("expected worker");
      await makeWorkerValidator(db, s.workerRoleId);
      const token = await tokenFor(s, s.worker.wireName, "worker", 503);

      const normal = await listToolNames(token, false);
      for (const t of MEMORY_CRUD) expect(normal.has(t)).toBe(false);
      expect(normal.has("memory_changelog")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memory off: coordinator loses CRUD via mem, and manager loses CRUD on its normal connection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // --- coordinator + mem client: everything present ON, everything gone OFF ---
      const s = await scaffoldTask(db, { taskNumber: 601, taskSlug: "task-601" });
      const token = await tokenFor(s, s.coordinator.wireName, "coordinator", 601);

      const onViaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(onViaMem.has(t)).toBe(true);
      expect(onViaMem.has("memory_changelog")).toBe(true);

      await db.update(projects).set({ memoryEnabled: false }).where(eq(projects.id, s.projectId));

      const offNormal = await listToolNames(token, false);
      for (const t of MEMORY_CRUD) expect(offNormal.has(t)).toBe(false);
      expect(offNormal.has("memory_changelog")).toBe(false);

      const offViaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(offViaMem.has(t)).toBe(false);
      expect(offViaMem.has("list_memory_kinds")).toBe(false);
      expect(offViaMem.has("memory_changelog")).toBe(false);

      // The manager retains the taxonomy, not memory-content tools.
      await db.insert(memoryKinds).values({
        id: ulid(),
        projectId: s.projectId,
        name: "host-kind",
        description: "Host taxonomy",
      });
      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const agent = await seedClientMcpAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: agent.id,
        label: "Test PAT",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });

      const managerRes = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${pat.raw}`,
            "mcp-protocol-version": "2024-11-05",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      const managerBody = (await managerRes.json()) as ToolsListResponse;
      const managerTools = new Set((managerBody.result?.tools ?? []).map((t) => t.name));
      for (const t of MEMORY_CRUD) expect(managerTools.has(t)).toBe(false);
      expect(managerTools.has("list_memory_kinds")).toBe(true);
      const kinds = await listKinds(pat.raw);
      expect(kinds?.isError).not.toBe(true);
      expect(kinds?.content[0]?.text).toContain("host-kind\tHost taxonomy");
      expect(managerTools.has("memory_changelog")).toBe(false);
      // Sanity: the connection itself still works.
      expect(managerTools.has("create_task")).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("memory off but a linked project is on: coordinator and manager both keep the full tool set", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskNumber: 602, taskSlug: "task-602" });
      const linkedId = ulid();
      await db.insert(projects).values({
        id: linkedId,
        accountId: s.accountId,
        slug: "linked-on",
      });
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: linkedId },
        { repoUrl: "https://github.com/x/linked-on", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: linkedId,
        plaintext: "t",
      });
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: s.accountId,
        sourceProjectId: s.projectId,
        targetProjectId: linkedId,
      });
      await db.update(projects).set({ memoryEnabled: false }).where(eq(projects.id, s.projectId));

      const token = await tokenFor(s, s.coordinator.wireName, "coordinator", 602);
      const viaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(viaMem.has(t)).toBe(true);
      expect(viaMem.has("list_memory_kinds")).toBe(true);
      expect(viaMem.has("memory_changelog")).toBe(true);
      // Normal (non-mem) connection stays hidden — only the CLI proxy surfaces these for a coordinator.
      const normal = await listToolNames(token, false);
      for (const t of MEMORY_CRUD) expect(normal.has(t)).toBe(false);

      const managerTask = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const agent = await seedClientMcpAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: agent.id,
        label: "Test PAT",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      const managerRes = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${pat.raw}`,
            "mcp-protocol-version": "2024-11-05",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      const managerBody = (await managerRes.json()) as ToolsListResponse;
      const managerTools = new Set((managerBody.result?.tools ?? []).map((t) => t.name));
      for (const t of MEMORY_CRUD) expect(managerTools.has(t)).toBe(true);
      expect(managerTools.has("list_memory_kinds")).toBe(true);
      expect(managerTools.has("memory_changelog")).toBe(true);
      await db.insert(memoryKinds).values({
        id: ulid(),
        projectId: linkedId,
        name: "remote-kind",
        description: "Remote taxonomy",
      });
      const mgrLinked = await listKinds(pat.raw, "linked-on");
      expect(mgrLinked?.isError).not.toBe(true);
      expect(mgrLinked?.content[0]?.text).toContain("remote-kind");
      const cliLinked = await listKinds(token, "linked-on", true);
      expect(cliLinked?.isError).not.toBe(true);
      expect(JSON.parse(cliLinked?.content[0]?.text ?? "{}")).toMatchObject({
        kinds: [{ name: "remote-kind", project: "linked-on", description: "Remote taxonomy" }],
      });
      await db.update(projects).set({ memoryEnabled: false }).where(eq(projects.id, linkedId));
      const disabledLink = await listKinds(pat.raw, "linked-on");
      expect(disabledLink?.isError).toBe(true);
      expect(disabledLink?.content[0]?.text).toContain('Memory is off for project "linked-on"');
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  /**
   * `list_memory_projects` answers "what can I read". Its whole point is being
   * available in the state where the CRUD family is NOT — a repo-less project with memory off
   * and no memory-enabled links — because that is the session that most needs
   * telling. Gating it with the others would make `mem projects` answer with an
   * unknown-tool error instead of "this project: memory off".
   */
  it("list_memory_projects survives where the CRUD family does not, and lists memory-off links", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskNumber: 603,
        taskSlug: "task-603",
        repository: false,
      });
      await db
        .update(projects)
        .set({
          memoryEnabled: false,
        })
        .where(eq(projects.id, s.projectId));
      const token = await tokenFor(s, s.coordinator.wireName, "coordinator", 603);

      const viaMem = await listToolNames(token, true);
      for (const t of MEMORY_CRUD) expect(viaMem.has(t)).toBe(false);
      expect(viaMem.has("list_memory_projects")).toBe(true);
      // Not on the normal connection: it is a `mem` CLI affordance, like CRUD.
      expect((await listToolNames(token, false)).has("list_memory_projects")).toBe(false);

      // A memory-OFF link is listed, not dropped — it is the answer to "why did
      // `mem --project fe` say the project was unavailable".
      const onId = ulid();
      const offId = ulid();
      await db.insert(projects).values([
        {
          id: onId,
          accountId: s.accountId,
          slug: "be",
        },
        {
          id: offId,
          accountId: s.accountId,
          slug: "fe",

          memoryEnabled: false,
        },
      ]);
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: onId },
        { repoUrl: "https://github.com/x/be", defaultBranch: "main", forgeRepoId: "123" },
      );
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: offId },
        { repoUrl: "https://github.com/x/fe", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: onId, plaintext: "t" });
      await seedProjectGitToken(db, { accountId: s.accountId, projectId: offId, plaintext: "t" });
      await db.insert(projectLinks).values([
        { id: ulid(), accountId: s.accountId, sourceProjectId: s.projectId, targetProjectId: onId },
        {
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: offId,
        },
      ]);

      const res = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            "x-unc-client": "mem",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "list_memory_projects", arguments: {} },
          }),
        }),
      );
      const body = (await res.json()) as { result?: { content?: { text: string }[] } };
      const payload = JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
        projects: { slug: string; host: boolean; memory: string }[];
      };
      expect(payload.projects).toEqual([
        { slug: s.projectSlug, host: true, memory: "off" },
        { slug: "be", host: false, memory: "on" },
        { slug: "fe", host: false, memory: "off" },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
