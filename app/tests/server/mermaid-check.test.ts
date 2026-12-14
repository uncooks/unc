import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertMarkdownDiagrams,
  diagramErrorMessage,
  findDiagramErrors,
} from "@/server/diagrams/mermaid-check";
import type { ParseRequest } from "@/server/diagrams/mermaid-parse-worker.mts";
import type { JsonValue } from "@/lib/json-value";
import { MCP_DIAGRAM_TOOL_POLICIES, mcpDiagramToolPolicy } from "@/server/mcp/diagram-gate";
import { MCP_PAUSE_TOOL_POLICIES } from "@/server/mcp/pause-gate";

const fence = (source: string) => ["```mermaid", source, "```"].join("\n");

/** One valid source per diagram type the renderer configures. */
const VALID_DIAGRAMS: Record<string, string> = {
  flowchart: "flowchart TD\n  A[Start]:::active --> B{Choice}\n  B -->|yes| C:::done",
  sequence: "sequenceDiagram\n  autonumber\n  A->>B: hello\n  B-->>A: hi",
  state: "stateDiagram-v2\n  [*] --> Draft\n  Draft --> Done: submit\n  Done --> [*]",
  class: "classDiagram\n  Animal <|-- Duck\n  Animal : +int age",
  er: "erDiagram\n  TASK ||--o{ TODO : has",
  gantt: "gantt\n  title Plan\n  section A\n  Task :a1, 2024-01-01, 3d",
  journey: "journey\n  title Day\n  section Work\n  Code: 5: Me",
  pie: 'pie\n  "a": 1\n  "b": 2',
  mindmap: "mindmap\n  root\n    child",
  timeline: "timeline\n  title History\n  2020 : start",
  requirement: "requirementDiagram\n  requirement r {\n    id: 1\n  }",
  gitGraph: "gitGraph\n  commit\n  branch dev\n  commit",
  quadrant: "quadrantChart\n  title Q\n  x-axis Low --> High\n  y-axis Low --> High",
  xychart: "xychart-beta\n  x-axis [a, b]\n  bar [1, 2]",
  architecture: "architecture-beta\n  service api(server)[API]",
  kanban: "kanban\n  todo\n    a[Write]",
  c4: 'C4Context\n  Person(user, "User")',
  sankey: "sankey-beta\n  a,b,1",
  packet: 'packet-beta\n  0-15: "Source"',
  block: "block-beta\n  a b",
  radar: "radar-beta\n  axis a, b, c\n  curve x{1, 2, 3}",
};

describe("findDiagramErrors", () => {
  it("never parses markdown without a mermaid fence", async () => {
    expect(await findDiagramErrors("# Plan\n\n```ts\nconst a = 1;\n```\n")).toEqual([]);
  });

  it.each(Object.entries(VALID_DIAGRAMS))("accepts a valid %s diagram", async (_, source) => {
    expect(await findDiagramErrors(fence(source))).toEqual([]);
  });

  it("reports each failing diagram with its position and fence line", async () => {
    const markdown = [
      "# Plan",
      "",
      fence("flowchart TD\n  A --> B"),
      "",
      "```ts",
      "flowchart TD\n  A -->",
      "```",
      "",
      fence("flowchart TD\n  A -->"),
      "",
      fence("stateDiagram-v2\n  [*] --> A -->"),
    ].join("\n");
    const errors = await findDiagramErrors(markdown);
    expect(errors.map(({ index, line }) => ({ index, line }))).toEqual([
      { index: 2, line: 13 },
      { index: 3, line: 18 },
    ]);
    expect(errors[0]?.message).toContain("Parse error");
  });

  it("refuses text with no diagram type", async () => {
    const [error] = await findDiagramErrors(fence("not a diagram"));
    expect(error?.message).toContain("No diagram type detected");
  });
});

describe("assertMarkdownDiagrams", () => {
  it("names every failing field in one refusal", async () => {
    const broken = fence("flowchart TD\n  A -->");
    await expect(
      assertMarkdownDiagrams(
        [
          { field: "brief", markdown: broken },
          { field: "content", markdown: fence("flowchart TD\n  A --> B") },
          { field: "body", markdown: undefined },
          { field: "questions[1].content", markdown: `intro\n\n${broken}` },
        ],
        (message) => new Error(message),
      ),
    ).rejects.toThrow(
      /^`brief` has mermaid diagrams that do not parse:\n- diagram 1 \(line 1\): Parse error[\s\S]*\n\n`questions\[1\]\.content` has mermaid diagrams that do not parse:\n- diagram 1 \(line 3\): /,
    );
  });

  it("passes valid and diagram-free fields", async () => {
    await expect(
      assertMarkdownDiagrams(
        [
          { field: "content", markdown: fence(VALID_DIAGRAMS.state ?? "") },
          { field: "brief", markdown: "plain" },
        ],
        (message) => new Error(message),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("parser dispatch", () => {
  /** Stands in for the parse worker thread; the test answers for it. */
  class FakeWorker extends EventEmitter {
    readonly posted: ParseRequest[] = [];
    terminated = false;
    postMessage(request: ParseRequest) {
      this.posted.push(request);
    }
    terminate() {
      this.terminated = true;
      return Promise.resolve(1);
    }
    unref() {
      return this;
    }
    ready() {
      this.emit("message", { ready: true });
    }
    reply(index: number) {
      const request = this.posted[index];
      if (!request) throw new Error(`nothing posted at ${String(index)}`);
      this.emit("message", { id: request.id, errors: request.sources.map(() => null) });
    }
  }

  let workers: FakeWorker[] = [];
  const toError = (message: string) => new Error(message);
  const check = (
    module: typeof import("@/server/diagrams/mermaid-check"),
    field: string,
  ): Promise<Error | undefined> =>
    module
      .assertMarkdownDiagrams(
        [{ field, markdown: fence(`flowchart TD\n  ${field} --> B`) }],
        toError,
      )
      .then(
        () => undefined,
        (error: Error) => error,
      );

  async function loadChecker() {
    vi.resetModules();
    workers = [];
    vi.doMock("node:worker_threads", () => ({
      Worker: class extends FakeWorker {
        constructor() {
          super();
          workers.push(this);
        }
      },
    }));
    return import("@/server/diagrams/mermaid-check");
  }

  function workerAt(index: number): FakeWorker {
    const worker = workers[index];
    if (!worker) throw new Error(`no worker ${String(index)}`);
    return worker;
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("node:worker_threads");
    vi.resetModules();
  });

  it("fails only the timed-out check; the next one runs on a fresh worker", async () => {
    const checker = await loadChecker();
    const first = check(checker, "a");
    const second = check(checker, "b");
    await vi.advanceTimersByTimeAsync(0);
    workerAt(0).ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(workerAt(0).posted).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(checker.MERMAID_PARSE_TIMEOUT_MS);
    expect((await first)?.message).toBe("`a`: mermaid diagrams could not be checked within 10s");
    expect(workerAt(0).terminated).toBe(true);
    expect(workerAt(0).posted).toHaveLength(1);
    expect(workers).toHaveLength(2);
    expect(workerAt(1).posted).toHaveLength(0);

    workerAt(1).ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(workerAt(1).posted).toHaveLength(1);
    workerAt(1).reply(0);
    expect(await second).toBeUndefined();
  });

  it("refuses every waiting check when the parser thread cannot be created", async () => {
    vi.resetModules();
    vi.doMock("node:worker_threads", () => ({
      Worker: vi.fn(function failingWorker() {
        throw new Error("ERR_WORKER_INIT_FAILED");
      }),
    }));
    const checker = await import("@/server/diagrams/mermaid-check");
    const outcomes = await Promise.all([check(checker, "a"), check(checker, "b")]);
    expect(outcomes.map((error) => error?.message)).toEqual([
      "`a`: mermaid diagrams could not be checked: ERR_WORKER_INIT_FAILED",
      "`b`: mermaid diagrams could not be checked: ERR_WORKER_INIT_FAILED",
    ]);
  });

  it("gives a cold worker its start budget, not the queue wait", async () => {
    const checker = await loadChecker();
    const lone = check(checker, "a");
    await vi.advanceTimersByTimeAsync(checker.MERMAID_QUEUE_WAIT_TIMEOUT_MS + 5_000);
    expect(workerAt(0).posted).toHaveLength(0);
    workerAt(0).ready();
    await vi.advanceTimersByTimeAsync(0);
    workerAt(0).reply(0);
    expect(await lone).toBeUndefined();
  });

  it("refuses a check queued past the wait budget without touching the one in flight", async () => {
    const checker = await loadChecker();
    const checks = ["a", "b", "c", "d", "e"].map((field) => check(checker, field));
    await vi.advanceTimersByTimeAsync(0);
    const parser = workerAt(0);
    parser.ready();
    await vi.advanceTimersByTimeAsync(0);
    // Each batch answers just inside its own parse budget.
    const answerAfter = checker.MERMAID_PARSE_TIMEOUT_MS - 1_000;
    for (let index = 0; index < 3; index += 1) {
      await vi.advanceTimersByTimeAsync(answerAfter);
      parser.reply(index);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(parser.posted).toHaveLength(4);

    await vi.advanceTimersByTimeAsync(checker.MERMAID_QUEUE_WAIT_TIMEOUT_MS - 3 * answerAfter);
    expect((await checks[4])?.message).toBe(
      "`e`: mermaid diagrams could not be checked: parser busy for 30s",
    );

    await vi.advanceTimersByTimeAsync(answerAfter - 3_000);
    parser.reply(3);
    expect(await Promise.all(checks.slice(0, 4))).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(workers).toHaveLength(1);
    expect(parser.terminated).toBe(false);
    expect(parser.posted).toHaveLength(4);
  });
});

describe("diagramErrorMessage", () => {
  it("indents multi-line parser messages under their item", () => {
    expect(
      diagramErrorMessage("path", [{ index: 2, line: 7, message: "Parse error\n---^\nExpecting" }]),
    ).toBe(
      "`path` has mermaid diagrams that do not parse:\n- diagram 2 (line 7): Parse error\n  ---^\n  Expecting",
    );
  });
});

describe("MCP diagram tool policies", () => {
  const fieldsOf = (tool: string, input: Record<string, JsonValue>) => {
    const policy = mcpDiagramToolPolicy(tool);
    return policy === "none" ? "none" : policy(input).map(({ field }) => field);
  };

  it("checks the normalized text of tools that store normalizeMarkdown(value)", async () => {
    // `&#34;` closes the quoted label once decoded: valid as typed, broken as stored.
    const brief = '```mermaid\nflowchart TD\n  A["a&#34;b"] --> B\n```';
    await expect(findDiagramErrors(brief)).resolves.toEqual([]);
    for (const tool of ["update_task", "update_child", "create_child", "fill_task_details"]) {
      const policy = mcpDiagramToolPolicy(tool);
      if (policy === "none") throw new Error(`${tool} is not gated`);
      const input = { task_id: "t", title: "t", brief, content: brief, assignment: brief };
      for (const { markdown } of policy(input)) {
        expect(await findDiagramErrors(markdown ?? "")).toHaveLength(1);
      }
    }
  });

  it("names the markdown fields each tool stores", () => {
    expect(fieldsOf("submit_plan", { path: "plan", current_plan: null })).toEqual(["path"]);
    expect(fieldsOf("update_task", { task_id: "t", brief: "b" })).toEqual(["content", "brief"]);
    expect(fieldsOf("update_child", { task_id: "t" })).toEqual(["content", "brief"]);
    expect(fieldsOf("create_child", { title: "t", content: "c" })).toEqual([
      "assignment",
      "content",
    ]);
    expect(
      fieldsOf("ask_user", { user: "u", questions: [{ content: "a" }, { content: "b" }] }),
    ).toEqual(["questions[0].content", "questions[1].content"]);
    expect(
      fieldsOf("request_validation", {
        ref: "r",
        assignment: "a",
        validations: [{ assignment: "v" }],
      }),
    ).toEqual(["assignment", "validations[0].assignment"]);
    expect(fieldsOf("fork_agent", { source: "w", n: 2, assignments: ["a", "b"] })).toEqual([
      "assignments[0]",
      "assignments[1]",
      "source_assignment",
    ]);
    expect(fieldsOf("add_worker", { role: "r", n: 1, assignments: ["a"] })).toEqual([
      "assignments[0]",
    ]);
    expect(fieldsOf("repair_memory_conflict", { action: "resolve", content: "c" })).toEqual([
      "content",
    ]);
    expect(fieldsOf("repair_memory_conflict", { action: "get", content: "c" })).toEqual([]);
    expect(fieldsOf("finding_decision", { ref: "r", decision: "fixed", comment: "c" })).toEqual([
      "comment",
    ]);
    expect(fieldsOf("create_role", { system_prompt: "p" })).toEqual(["system_prompt"]);
    expect(fieldsOf("patch_memory", { old_string: "a", new_string: "b" })).toBe("none");
    expect(fieldsOf("read", { ref: "r" })).toBe("none");
  });

  it("classifies exactly the tools the pause policy classifies, and refuses an unknown one", () => {
    expect(Object.keys(MCP_DIAGRAM_TOOL_POLICIES).sort()).toEqual(
      Object.keys(MCP_PAUSE_TOOL_POLICIES).sort(),
    );
    expect(() => mcpDiagramToolPolicy("brand_new_tool")).toThrow(
      "Unclassified MCP diagram policy: brand_new_tool",
    );
  });
});
