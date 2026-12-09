import { updateTaskPolicy } from "../helpers/fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/**
 * Every MCP tool input schema is closed.
 *
 * `McpServer.registerTool` builds a plain `z.object()` from the raw shape it is
 * handed, and zod's default mode DISCARDS keys the shape does not name. That
 * turned a misnamed parameter into silent data loss: a `create_document` call
 * carrying the whole document under `content` — the field is `body` — returned
 * `{"id":"doc_7","version":1,"sections":[]}`, and the agent read the success and
 * moved on. `closeToolSchemas` in `register-tools.ts` re-registers every shape
 * as `z.strictObject`, which is what these pin:
 *
 *  - the misnamed key comes back as a JSON-RPC error naming it, not as a
 *    write that dropped the body;
 *  - the correct key still round-trips, so closing the schema cost nothing;
 *  - `additionalProperties: false` reaches `tools/list`, so a client can refuse
 *    the call before it is made;
 *  - a schema built loose is rejected at registration, since zod v4 gives
 *    `$strict` and `$strip` the same type and no compiler can catch it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as uncoverMode from "@/server/uncover/mode";
import { eq } from "drizzle-orm";
import * as z from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { closeToolSchemas } from "@/server/mcp/register-tools";
import { documents } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpResponse {
  result?: {
    content?: { type: string; text: string }[];
    tools?: {
      name: string;
      description?: string;
      inputSchema: {
        additionalProperties?: boolean;
        properties?: Record<string, { description?: string }>;
        required?: string[];
      };
    }[];
    isError?: boolean;
  };
  error?: { message: string };
}

type ToolArgs = Record<string, string | number | boolean | null | undefined>;

async function rpc(
  token: string,
  method: string,
  params: Record<string, string | ToolArgs>,
  client: "doc" | "agent" = "doc",
): Promise<McpResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        // The document CLI adds its private schema family.
        ...(client === "doc" ? { "x-unc-client": "doc" } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return res.json() as Promise<McpResponse>;
}

const callTool = (token: string, name: string, args: ToolArgs) =>
  rpc(token, "tools/call", { name, arguments: args });

async function answerTaskToken(db: TestDb, opts: { taskNumber: number; taskSlug: string }) {
  const s: ScaffoldResult = await scaffoldTask(db, opts);
  await updateTaskPolicy(db, s.taskId, {
    deliveryCode: "not_required",
    resultRequirement: "optional",
  });
  const token = await signMcpJwt(
    {
      sub: s.coordinator.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
  return { scaffold: s, token };
}

describe("MCP tool input schemas are closed", () => {
  it("rejects a misnamed body instead of writing an empty document", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, token } = await answerTaskToken(db, {
        taskNumber: 720,
        taskSlug: "strict-schema-misnamed-key",
      });

      // `content` is what a model guesses; the parameter is `body`.
      const misnamed = await callTool(token, "create_document", {
        title: "Что осталось сделать",
        content: "## Открытые вопросы\n\nПервый пункт.",
        rationale: "Зафиксировать список задач.",
      });
      expect(misnamed.result?.isError).toBe(true);
      const complaint = misnamed.result?.content?.[0]?.text ?? "";
      expect(complaint).toContain("Unrecognized key");
      expect(complaint).toContain("content");

      // Nothing was written — the old behaviour created a title-only document.
      const orphans = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, scaffold.projectId));
      expect(orphans).toHaveLength(0);

      // The correct key still round-trips into the stored body.
      const accepted = await callTool(token, "create_document", {
        title: "Что осталось сделать",
        body: "## Открытые вопросы\n\nПервый пункт.",
        rationale: "Зафиксировать список задач.",
      });
      expect(accepted.error).toBeUndefined();
      const [created] = await db
        .select()
        .from(documents)
        .where(eq(documents.projectId, scaffold.projectId));
      if (!created) throw new Error("create_document wrote no document");
      expect(created.body).toBe("## Открытые вопросы\n\nПервый пункт.");

      // update_document accepts one exact ref, never a numeric version or
      // placement field. Removed patch/delete tools must stay unregistered.
      expect(textOf(await callTool(token, "patch_document", {}))).toContain("not found");
      expect(textOf(await callTool(token, "delete_document", {}))).toContain("not found");
      const staleUpdate = await callTool(token, "update_document", {
        ref: "unc://strict-schema-misnamed-key/document/1-1",
        body: "x",
        task_id: "task_1",
        version: 1,
        rationale: "Unknown key.",
      });
      expect(staleUpdate.result?.isError).toBe(true);
      expect(staleUpdate.result?.content?.[0]?.text ?? "").toContain("Unrecognized key");
      expect(created.version).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("advertises closed uncover schemas on the agent connection only", async () => {
    const { db, pglite } = await createTestDatabase();
    const resolve = vi.spyOn(uncoverMode, "resolveTaskUncoverMode").mockResolvedValue("full");
    try {
      const { token } = await answerTaskToken(db, { taskNumber: 722, taskSlug: "uncover-schemas" });
      const listed = (await rpc(token, "tools/list", {}, "agent")).result?.tools ?? [];
      const tools = listed.filter(({ name }) => name.startsWith("uncover_"));
      expect(tools.map(({ name }) => name).sort()).toEqual([
        "uncover_create_post",
        "uncover_create_topic",
        "uncover_feedback",
        "uncover_propose",
        "uncover_read",
        "uncover_search",
      ]);
      expect(tools.every(({ inputSchema }) => inputSchema.additionalProperties === false)).toBe(
        true,
      );
      expect(
        tools.find(({ name }) => name === "uncover_create_topic")?.inputSchema.properties?.board
          ?.description,
      ).toContain("security:");
      const bad = await rpc(
        token,
        "tools/call",
        {
          name: "uncover_feedback",
          arguments: { topic_ref: "/topic/example", target: "head", kind: "confirmed", typo: "x" },
        },
        "agent",
      );
      expect(bad.result?.isError).toBe(true);
      expect(textOf(bad)).toContain("Unrecognized key");
      const cli = (await rpc(token, "tools/list", {})).result?.tools ?? [];
      expect(cli.some(({ name }) => name.startsWith("uncover_"))).toBe(false);

      resolve.mockResolvedValue("read");
      const reads = (await rpc(token, "tools/list", {}, "agent")).result?.tools ?? [];
      expect(
        reads
          .filter(({ name }) => name.startsWith("uncover_"))
          .map(({ name }) => name)
          .sort(),
      ).toEqual(["uncover_read", "uncover_search"]);
    } finally {
      resolve.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("advertises additionalProperties: false on every tool", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { token } = await answerTaskToken(db, {
        taskNumber: 721,
        taskSlug: "strict-schema-advertised",
      });
      const listed = (await rpc(token, "tools/list", {})).result?.tools ?? [];
      expect(listed.length).toBeGreaterThan(0);
      for (const name of [
        "list_loop_options",
        "list_loops",
        "get_loop",
        "create_loop",
        "update_loop",
        "list_template_options",
        "list_templates",
        "get_template",
        "create_template",
        "update_template",
      ]) {
        expect(listed.map((tool) => tool.name)).not.toContain(name);
        const denied = await rpc(token, "tools/call", { name, arguments: {} });
        expect(textOf(denied)).toContain("not found");
      }
      const open = listed
        .filter((tool) => Object.keys(tool.inputSchema.properties ?? {}).length > 0)
        .filter((tool) => tool.inputSchema.additionalProperties !== false)
        .map((tool) => tool.name);
      expect(open).toEqual([]);

      const create = listed.find((tool) => tool.name === "create_document")?.inputSchema;
      const update = listed.find((tool) => tool.name === "update_document")?.inputSchema;
      const diff = listed.find((tool) => tool.name === "diff_document")?.inputSchema;
      expect(Object.keys(create?.properties ?? {}).sort()).toEqual([
        "body",
        "body_path",
        "kind",
        "rationale",
        "title",
      ]);
      expect(create?.required?.sort()).toEqual(["rationale", "title"]);
      expect(Object.keys(update?.properties ?? {}).sort()).toEqual([
        "body",
        "body_path",
        "kind",
        "rationale",
        "ref",
        "title",
      ]);
      expect(update?.required?.sort()).toEqual(["rationale", "ref"]);
      expect(Object.keys(diff?.properties ?? {}).sort()).toEqual(["against", "ref"]);
      expect(diff?.required).toEqual(["ref"]);

      const descriptions = new Map(listed.map((tool) => [tool.name, tool.description]));
      expect(descriptions.get("list_documents")).toBe(
        "List documents available to this task. Search the task or current project, including explicitly attached documents.",
      );
      expect(descriptions.get("list_document_kinds")).toBe(
        "List document kinds for the current project.",
      );
      expect(descriptions.get("read")).toBe(
        "Read one canonical unc:// ref. Runtime agents receive absolute agent-directory paths for task bodies, exact Plan revisions, filed todos, documents, artifacts, and wireframes. External MCP clients receive body text inline. Container refs list their child refs. Reads may target this project, a directly linked project while its grant is active, or task, Plan, Result, todo, and validation refs of a linked child directly owned by this task.",
      );
      expect(descriptions.get("create_document")).toBe("Create a document.");
      expect(descriptions.get("update_document")).toBe(
        "Update the document revision or proposal named by ref.",
      );
      expect(descriptions.get("diff_document")).toBe(
        "Materialize a document diff to a local file.",
      );
      expect(descriptions.get("submit_result")).toBe(
        "Submit an immutable Result attempt. A resubmission keeps the previous attempt's documents; list a document in `exclude` to drop it.",
      );
      const submit = listed.find((tool) => tool.name === "submit_result")?.inputSchema;
      expect(submit?.properties?.include?.description).toBe(
        "Exact refs to include in the Result, in manifest order.",
      );
      expect(submit?.properties?.exclude?.description).toBe(
        "Resubmission only: refs of documents from the previous attempt to leave out (document, revision, proposal or Slack observation ref). Every other document of the previous attempt carries forward.",
      );

      for (const forbidden of [
        "command_id",
        "document_id",
        "invocation_id",
        "parent_id",
        "placement",
        "task_id",
        "token",
        "version",
      ]) {
        expect(create?.properties).not.toHaveProperty(forbidden);
        expect(update?.properties).not.toHaveProperty(forbidden);
        expect(diff?.properties).not.toHaveProperty(forbidden);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses at registration a schema a module built loose", () => {
    const registrar = closeToolSchemas(new McpServer({ name: "test", version: "0" }));
    const ok = { content: [{ type: "text" as const, text: "{}" }] };

    // A raw shape is closed here, so it registers.
    expect(() => {
      registrar.registerTool("raw_shape", { inputSchema: { body: z.string() } }, () => ok);
    }).not.toThrow();

    // So does a schema the module already closed itself.
    expect(() => {
      registrar.registerTool(
        "strict_schema",
        { inputSchema: z.strictObject({ body: z.string() }) },
        () => ok,
      );
    }).not.toThrow();

    // A `z.object` is indistinguishable from `z.strictObject` to the compiler,
    // so the probe is what stops it — at build time, not per call.
    expect(() => {
      registrar.registerTool(
        "loose_schema",
        { inputSchema: z.object({ body: z.string() }) },
        () => ok,
      );
    }).toThrow(/loose_schema[\s\S]*z\.strictObject/);
  });
});

function textOf(response: McpResponse): string {
  return response.result?.content?.[0]?.text ?? "";
}
