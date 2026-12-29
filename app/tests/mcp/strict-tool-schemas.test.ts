import { promoteToManagerTask, updateTaskPolicy } from "../helpers/fixtures";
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
import { createMcpServer, handleMcpRequest } from "@/server/mcp/handler";
import { closeToolSchemas, registerMcpTools } from "@/server/mcp/register-tools";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import MarkdownIt from "markdown-it";
import { ulid } from "ulid";
import { type JsonObject, type JsonValue, jsonValueSchema } from "@/lib/json-value";
import { renderMarkdownToHtml } from "@/lib/markdown-render";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { agents, documents, tasks, todos } from "@/server/db/schema";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  assertFamilyTitles,
  assertSourceCoverage,
  assertToggleHidesOnly,
  assertToolFields,
  type CatalogueTool,
  generateMcpToolCatalogue,
  hidesLinkSyntax,
  listServerTools,
  listSessionTools,
} from "../../scripts/render-mcp-tools";
import {
  assertTableCells,
  markdownTable,
  parameterTable,
  rowCells,
} from "../../scripts/mcp-tools/schema-table";
import { SESSION_ARCHETYPES } from "../../scripts/mcp-tools/sessions";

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
    _meta?: { "unc/refusal"?: boolean };
  };
  error?: { message: string };
}

type ToolArgs = Record<string, JsonValue | undefined>;

async function rpc(
  token: string,
  method: string,
  params: Record<string, string | ToolArgs>,
  client: "doc" | "mem" | "agent" | "workers" | "todos" = "doc",
): Promise<McpResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(client !== "agent" ? { "x-unc-client": client } : {}),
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

const WORKERS_TOOLS = ["add_worker", "fork_agent", "get_agent", "list_agents", "stop_agent"];
const SHARED_TODO_TOOLS = [
  "answer_question",
  "ask_agent",
  "complete_todo",
  "create_todo",
  "finish_assignment",
  "get_todo",
  "list_todos",
];
const CLI_TOOLS = new Set([
  ...WORKERS_TOOLS,
  ...SHARED_TODO_TOOLS,
  "assign",
  "raise_blocker",
  "resolve_blocker",
]);

const isCliTool = (name: JsonValue | undefined) => typeof name === "string" && CLI_TOOLS.has(name);

describe("coordination CLI dialects", () => {
  it("adds exactly the permitted CLI tools for each role and client", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      for (const { id, session } of SESSION_ARCHETYPES) {
        const ordinary = await listSessionTools(session);
        const listed = (tools: typeof ordinary.tools) =>
          tools
            .map(({ name }) => name)
            .filter(isCliTool)
            .sort();
        expect(listed(ordinary.tools), id).toEqual([]);

        const workerCommands =
          session.source !== "runtime" || session.role !== "coordinator"
            ? []
            : session.taskKind === "manager"
              ? ["get_agent", "list_agents", "stop_agent"]
              : WORKERS_TOOLS;
        const todoCommands =
          session.source !== "runtime"
            ? []
            : session.isValidator
              ? ["ask_agent", "raise_blocker"]
              : session.role === "coordinator"
                ? [...SHARED_TODO_TOOLS, "assign", "resolve_blocker"]
                : [...SHARED_TODO_TOOLS, "raise_blocker"];

        for (const [coordinationClient, expected] of [
          ["workers", workerCommands],
          ["todos", todoCommands],
        ] as const) {
          const label = `${id} / ${coordinationClient}`;
          const server = createMcpServer(session);
          await registerMcpTools(server, db, session, undefined, { coordinationClient });
          const { tools } = await listServerTools(server);
          expect(listed(tools), label).toEqual([...expected].sort());
          expect(
            tools.filter(({ name }) => !isCliTool(name)),
            label,
          ).toEqual(ordinary.tools);
        }
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses legacy and wrong-family calls with the right CLI hint and no todo write", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, token } = await answerTaskToken(db, {
        taskNumber: 725,
        taskSlug: "coordination-no-fallback",
      });
      const calls = [
        ["create_todo", { content: "Must not write" }, "agent", "todos", undefined],
        ["create_todo", { content: "Must not write" }, "workers", "todos", true],
        ["list_agents", {}, "agent", "workers", undefined],
        ["list_agents", {}, "todos", "workers", true],
      ] as const;
      for (const [name, args, client, cli, marker] of calls) {
        const denied = await rpc(token, "tools/call", { name, arguments: args }, client);
        expect(denied.error).toBeUndefined();
        expect(denied.result?.isError).toBe(true);
        expect(denied.result?._meta?.["unc/refusal"]).toBe(marker);
        expect(textOf(denied)).toContain(`through the \`${cli}\` CLI`);
        expect(textOf(denied)).toContain(`\`${cli} --help\``);
      }

      for (const client of ["mem", "doc"] as const) {
        const denied = await rpc(
          token,
          "tools/call",
          { name: "create_todo", arguments: { content: "Must not write" } },
          client,
        );
        expect(denied.result?.isError, client).toBe(true);
        expect(denied.result?._meta?.["unc/refusal"], client).toBeUndefined();
        expect(textOf(denied), client).toBe("MCP error -32602: Tool create_todo not found");
      }

      const wrongRole = await rpc(
        token,
        "tools/call",
        { name: "raise_blocker", arguments: { content: "Must not escalate" } },
        "todos",
      );
      expect(wrongRole.result?.isError).toBe(true);
      expect(wrongRole.result?._meta?.["unc/refusal"]).toBe(true);
      expect(textOf(wrongRole)).toBe(
        "error: invalid arguments for raise_blocker\ntool: Tool raise_blocker not found",
      );
      expect(await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId))).toEqual([]);

      for (const [client, name] of [
        ["workers", "list_agents"],
        ["todos", "list_todos"],
      ] as const) {
        const tagged = await rpc(token, "tools/call", { name, arguments: {} }, client);
        expect(tagged.error).toBeUndefined();
        expect(tagged.result?.isError).toBeUndefined();
        expect(textOf(tagged)).toBeTruthy();
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns marked text refusals for removed path arguments and a busy fork source", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { scaffold, token } = await answerTaskToken(db, {
        taskNumber: 726,
        taskSlug: "workers-refusals",
      });
      const worker = scaffold.worker;
      if (!worker) throw new Error("worker fixture missing");
      await db.update(agents).set({ state: "working" }).where(eq(agents.id, worker.id));
      const assignment = { agent_id: worker.wireName, content: "Do work" };
      const add = { agent_id: worker.wireName, n: 1, assignments: ["Do work"] };
      const fork = { source_agent_id: worker.wireName, n: 1, assignments: ["Do work"] };
      const cases: ["workers" | "todos", string, ToolArgs, string][] = [
        ["todos", "assign", { ...assignment, content_path: "/tmp/work.md" }, "content_path"],
        [
          "todos",
          "answer_question",
          { id: 1, answer: "Answer", answer_path: "/tmp/answer.md" },
          "answer_path",
        ],
        [
          "todos",
          "resolve_blocker",
          { id: 1, resolution: "Resolved", resolution_path: "/tmp/resolution.md" },
          "resolution_path",
        ],
        [
          "todos",
          "finish_assignment",
          { id: 1, outcome: "Finished", outcome_path: "/tmp/outcome.md" },
          "outcome_path",
        ],
        [
          "workers",
          "add_worker",
          { ...add, assignment_paths: ["/tmp/work.md"] },
          "assignment_paths",
        ],
        [
          "workers",
          "fork_agent",
          { ...fork, assignment_paths: ["/tmp/work.md"] },
          "assignment_paths",
        ],
        [
          "workers",
          "fork_agent",
          { ...fork, source_assignment_path: "/tmp/work.md" },
          "source_assignment_path",
        ],
      ];
      for (const [client, name, args, removedField] of cases) {
        const response = await rpc(token, "tools/call", { name, arguments: args }, client);
        expect(response.error).toBeUndefined();
        expect(response.result?.isError, name).toBe(true);
        expect(response.result?._meta?.["unc/refusal"], name).toBe(true);
        expect(textOf(response)).toMatch(/^error: invalid arguments for /);
        expect(textOf(response)).toContain("Unrecognized key");
        expect(textOf(response)).toContain(removedField);
      }

      const busy = await rpc(
        token,
        "tools/call",
        { name: "fork_agent", arguments: fork },
        "workers",
      );
      expect(busy.result).toMatchObject({
        isError: true,
        _meta: { "unc/refusal": true },
        content: [
          {
            type: "text",
            text: "error: source agent must be idle to fork (or an eligible stopped worker)",
          },
        ],
      });
      expect(await db.select().from(todos).where(eq(todos.taskId, scaffold.taskId))).toEqual([]);
      expect(await db.select().from(agents).where(eq(agents.taskId, scaffold.taskId))).toHaveLength(
        2,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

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

  it("advertises and validates solution on the three Uncover writes", async () => {
    const { db, pglite } = await createTestDatabase();
    const resolve = vi.spyOn(uncoverMode, "resolveTaskUncoverMode").mockResolvedValue("full");
    try {
      const { token } = await answerTaskToken(db, {
        taskNumber: 723,
        taskSlug: "uncover-solution",
      });
      const tools = (await rpc(token, "tools/list", {}, "agent")).result?.tools ?? [];
      const cases = [
        [
          "uncover_create_topic",
          { hub_ref: "/npm/example", board: "issues", title: "Finding", post: "Details" },
        ],
        ["uncover_create_post", { topic_ref: "/npm/example/1", post: "Details" }],
        ["uncover_propose", { topic_ref: "/npm/example/1", post: "Details" }],
      ] as const;
      for (const [name, input] of cases) {
        const tool = tools.find((entry) => entry.name === name);
        expect(tool?.inputSchema.properties?.solution, name).toBeDefined();
        const denied = await rpc(
          token,
          "tools/call",
          { name, arguments: { ...input, solution: "  " } },
          "agent",
        );
        expect(denied.result?.isError, name).toBe(true);
        expect(textOf(denied), name).toMatch(/Solution must not be blank/);
      }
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
        "Read one canonical unc:// ref. Runtime agents receive absolute agent-directory paths for task bodies, exact Plan revisions, filed todos, documents, artifacts, and wireframes. External MCP clients receive body text inline. Container refs list their child refs. Reads may target this project, a directly linked project while its grant is active, task, Plan, Result, todo, and validation refs of a linked child directly owned by this task, or refs covered by a task attachment. Attachments can allow reads across projects in the same account without granting access to the project itself.",
      );
      expect(descriptions.get("create_document")).toBe("Create a document.");
      expect(descriptions.get("update_document")).toBe(
        "Update the document revision or proposal named by ref.",
      );
      expect(descriptions.get("diff_document")).toBe(
        "Show a document diff in a file for runtime sessions or inline for client MCP.",
      );
      expect(descriptions.get("ask_user")).toContain("same user (same `parent_id`)");
      expect(descriptions.get("ask_user")).toContain("Questions routed to a goalie never merge.");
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

const catalogueToolsSchema = z.object({
  result: z.object({ tools: z.array(z.record(z.string(), jsonValueSchema)) }),
});

/** The raw `tools/list` reply an agent connection gets, every field kept. */
async function agentToolList(
  s: Pick<ScaffoldResult, "projectId" | "taskNumber">,
  agent: { wireName: string },
  role: "coordinator" | "worker",
): Promise<JsonObject[]> {
  const token = await signMcpJwt(
    {
      sub: agent.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role,
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  return catalogueToolsSchema.parse(await res.json()).result.tools;
}

function archetypeSession(id: string): ResolvedMcpSession {
  const archetype = SESSION_ARCHETYPES.find((candidate) => candidate.id === id);
  if (!archetype) throw new Error(`no session archetype ${id}`);
  return archetype.session;
}

async function archetypeTools(id: string): Promise<JsonObject[]> {
  return (await listSessionTools(archetypeSession(id))).tools;
}

function catalogueTool(tools: readonly JsonObject[], name: string): CatalogueTool {
  const tool = assertToolFields(tools).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} is not listed`);
  return tool;
}

/** Cells of every body row of the first table in `markdown`, as markdown-it parses them. */
function parsedRows(markdown: string): string[][] {
  const rows: string[][] = [];
  let row: string[] | null = null;
  for (const token of new MarkdownIt().parse(markdown, {})) {
    if (token.type === "tr_open") row = [];
    else if (token.type === "tr_close" && row !== null) rows.push(row);
    else if (token.type === "inline" && row !== null) row.push(token.content);
  }
  return rows.slice(1);
}

describe("MCP tool catalogue", () => {
  it("generates a document body covering every listed tool", async () => {
    const { body, tools } = await generateMcpToolCatalogue();
    expect(body.match(/^### /gm)).toHaveLength(tools);
    expect(body).toContain("## Availability");
    expect(body).toContain("### ask_user");
    expect(body).toContain("## Server instructions");

    // The generated ask_user rows, closed item object and bounds included.
    const askUser = body.slice(body.indexOf("### ask_user"));
    for (const row of [
      "| `questions`\\* | array (1–20 items) of object | Your questions |",
      "| `questions[].content`\\* | string (1–32768 chars) | Question text (markdown) |",
      "| `questions[].choices` | array (≤20 items) of string (1–512 chars) | Selectable options — rendered as buttons, do not add free-text option |",
    ])
      expect(askUser.slice(0, askUser.indexOf("\n### ", 1))).toContain(row);

    const updateRule = body.slice(body.indexOf("### update_prompt_rule\n"));
    const audienceRow = parsedRows(updateRule.split("\n### ", 1)[0] ?? "").find(
      ([name]) => name === "`audiences`",
    );
    expect(audienceRow).toEqual([
      "`audiences`",
      'array (≥1 items) of (`"manager"` | `"coordinator"` | `"worker"` | `"validator"` | `"goalie"` | `"collab"`) | null',
      "Agents the rule applies to. Null resets to every agent",
    ]);

    // A description teaching link syntax keeps it visible once rendered.
    const saveMemory = body.slice(body.indexOf("### save_memory"));
    const section = saveMemory.slice(0, saveMemory.indexOf("\n### ", 1));
    expect(section).toContain("[text](memory://N)");
    expect(renderMarkdownToHtml(section)).toContain("[text](memory://N)");
    expect(hidesLinkSyntax("> Link with [text](memory://N).")).toBe(true);

    // Indented, tab-separated example output keeps its layout once rendered.
    const loopOptions = body.slice(body.indexOf("### list_loop_options"));
    const loopSection = loopOptions.slice(0, loopOptions.indexOf("\n### ", 1));
    expect(loopSection).toContain("\n  schedule\ttick\n");
    expect(renderMarkdownToHtml(loopSection)).toContain("\n  schedule\ttick\n");
    expect(hidesLinkSyntax("> Fetch https://unc.sh/lib/skills/unc/SKILL.md.")).toBe(false);
  });

  it("lists for each archetype exactly what the endpoint serves a scaffolded session", async () => {
    const { db, pglite } = await createTestDatabase();
    const resolve = vi.spyOn(uncoverMode, "resolveTaskUncoverMode").mockResolvedValue("full");
    try {
      const s = await scaffoldTask(db, { taskNumber: 730, taskSlug: "catalogue-regular" });
      if (!s.worker) throw new Error("scaffold has no worker");
      expect(await agentToolList(s, s.coordinator, "coordinator")).toEqual(
        await archetypeTools("coordinator"),
      );
      expect(await agentToolList(s, s.worker, "worker")).toEqual(await archetypeTools("worker"));

      const manager = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 731,
        taskSlug: "catalogue-manager",
      });
      await promoteToManagerTask(db, manager);
      expect(await agentToolList(manager, manager.coordinator, "coordinator")).toEqual(
        await archetypeTools("manager"),
      );

      const goal = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 732,
        taskSlug: "catalogue-goalie",
      });
      await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
      expect(await agentToolList(goal, goal.coordinator, "coordinator")).toEqual(
        await archetypeTools("goalie"),
      );

      const child = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 733,
        taskSlug: "catalogue-goal-child",
      });
      const goalId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: goalId,
          projectId: child.projectId,
          number: 734,
          slug: "catalogue-goal",
          title: "Goal",
          content: "",
          createdBy: child.userId,
          kind: "goal",
          workflowId: child.workflowId,
          deliveryCode: "not_required",
          resultRequirement: "required",
        }),
        commandId: ulid(),
        ingress: "browser",
        receipt: { scope: "project", scopeId: child.projectId },
      });
      await db
        .update(tasks)
        .set({
          relatedTaskId: goalId,
          goalTaskId: goalId,
          parentTaskId: goalId,
          userManaged: false,
        })
        .where(eq(tasks.id, child.taskId));
      expect(await agentToolList(child, child.coordinator, "coordinator")).toEqual(
        await archetypeTools("goal-child-parent"),
      );
      await db.update(tasks).set({ userManaged: true }).where(eq(tasks.id, child.taskId));
      expect(await agentToolList(child, child.coordinator, "coordinator")).toEqual(
        await archetypeTools("goal-child-member"),
      );
    } finally {
      resolve.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("renders nested ask_user rows with required markers", async () => {
    const tool = catalogueTool(await archetypeTools("coordinator"), "ask_user");
    const rows = parameterTable(tool.inputSchema).rows.filter(({ name }) =>
      name.startsWith("questions"),
    );
    expect(rows.map(({ name, required }) => ({ name, required }))).toEqual([
      { name: "questions", required: true },
      { name: "questions[].content", required: true },
      { name: "questions[].choices", required: false },
    ]);
    expect(rows.map(rowCells).map(([name]) => name)).toEqual([
      "`questions`\\*",
      "`questions[].content`\\*",
      "`questions[].choices`",
    ]);
  });

  it("keeps a pattern with alternations inside its cell", async () => {
    const tool = catalogueTool(await archetypeTools("coordinator"), "list_participants");
    const property = z
      .object({ channel: z.object({ pattern: z.string(), description: z.string().optional() }) })
      .parse(tool.inputSchema.properties).channel;
    const { pattern, description } = property;
    expect(pattern).toContain("|");
    const rows = parameterTable(tool.inputSchema).rows;
    const table = markdownTable([["Parameter", "Type", "Description"], ...rows.map(rowCells)]);
    const [cells] = parsedRows(table).filter(([name]) => name === "`channel`\\*");
    expect(cells).toHaveLength(3);
    expect(cells?.[1]).toContain(`pattern \`${pattern}\``);
    expect(cells?.[2]).toBe(description ?? "");
    expect(renderMarkdownToHtml(table)).toContain(`<code>${pattern}</code>`);
  });

  it("refuses what the catalogue cannot render faithfully", async () => {
    expect(() =>
      parameterTable({
        type: "object",
        properties: { blob: { type: "string", contentEncoding: "base64" } },
      }),
    ).toThrow(/unsupported keyword `contentEncoding`/);
    expect(() =>
      parameterTable({
        type: "object",
        properties: { target: { anyOf: [{ type: "string" }, { type: "object" }] } },
      }),
    ).toThrow(/anyOf/);
    expect(() =>
      parameterTable({
        type: "object",
        properties: {
          targets: {
            anyOf: [
              { type: "array", items: { type: "string", description: "Target name" } },
              { type: "null" },
            ],
          },
        },
      }),
    ).toThrow(/an `anyOf` member has child rows/);
    expect(() => parameterTable({ type: "object", required: ["message"] })).toThrow(
      /`required` without `properties`/,
    );
    expect(() =>
      parameterTable({
        type: "object",
        properties: {
          byId: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
              additionalProperties: false,
            },
          },
        },
      }),
    ).toThrow(/a map whose values have properties/);

    expect(() => {
      assertSourceCoverage(new Set(["ghost"]), new Map(), {});
    }).toThrow(/ghost is listed but no scanned module registers it/);
    expect(() => {
      assertSourceCoverage(new Set(), new Map([["orphan", ["tools/orphan.ts"]]]), {});
    }).toThrow(/orphan is registered but no session archetype lists it/);
    expect(() => {
      assertSourceCoverage(new Set(), new Map(), { gone: "CLI only" });
    }).toThrow(/CLI_ONLY_TOOLS names gone/);
    expect(() => {
      assertFamilyTitles(new Map([["tool", ["tools/untitled.ts"]]]), []);
    }).toThrow(/tools\/untitled\.ts registers tools but has no family title/);
    expect(() => {
      assertFamilyTitles(new Map(), [["tools/stale.ts", "Stale"]]);
    }).toThrow(/family title for tools\/stale\.ts/);

    const base = assertToolFields(await archetypeTools("worker"));
    const [first] = base;
    if (!first) throw new Error("worker lists no tools");
    const extra: CatalogueTool = { ...first, name: "extra_tool" };
    expect(() => assertToggleHidesOnly(base, [...base, extra], "seeded toggle")).toThrow(
      /seeded toggle adds extra_tool/,
    );
    expect(() =>
      assertToggleHidesOnly(base, [{ ...first, description: "changed" }], "seeded toggle"),
    ).toThrow(new RegExp(`seeded toggle changes ${first.name}`));

    const server = new McpServer({ name: "seeded", version: "0" });
    server.registerTool(
      "annotated",
      { description: "Annotated.", annotations: { readOnlyHint: true } },
      () => ({ content: [] }),
    );
    const listing = await listServerTools(server);
    expect(() => assertToolFields(listing.tools)).toThrow(
      /annotated: unrendered field\(s\) annotations/,
    );

    expect(() => {
      assertTableCells("| a | b |\n| --- | --- |\n| `x|y` | z |", [
        ["a", "b"],
        ["`x|y`", "z"],
      ]);
    }).toThrow(/table cells changed/);
  });
});
