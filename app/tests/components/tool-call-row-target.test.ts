import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  hashKey,
  QueriesObserver,
  QueryClient,
  type QueryObserverResult,
} from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DescriptionBatch,
  DescriptionBatchResult,
} from "@/components/chat/memory-descriptions";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { must } from "../helpers/assert";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/contexts/project-slugs", () => ({
  useProjectSlugs: () =>
    new Map([
      ["p1", { accountSlug: "acme", projectSlug: "unc" }],
      ["p2", { accountSlug: "acme", projectSlug: "be" }],
    ]),
}));

// The drawer stacks the rows open, recorded instead of mounted.
type DrawerArg = string | number | object;
const drawers = vi.hoisted(() => ({ calls: [] as DrawerArg[][] }));
vi.mock("@/contexts/unc-link", () => ({
  useUncLink: () => ({
    open: (...args: DrawerArg[]) => drawers.calls.push(["open", ...args]),
    openUncRef: (...args: DrawerArg[]) => drawers.calls.push(["openUncRef", ...args]),
  }),
}));
// The link stack's state, seeded per test; the real transitions are imported below.
const memoryLink = vi.hoisted(() => ({
  stack: [] as { seq: number; projectId?: string; stageId?: string }[],
}));
vi.mock("@/contexts/memory-link", () => ({
  useMemoryLinkContext: () => ({
    stack: memoryLink.stack,
    searchState: null,
    closeTop: () => undefined,
    openMemoryLink: (...args: DrawerArg[]) => drawers.calls.push(["openMemoryLink", ...args]),
    openMemorySearch: (...args: DrawerArg[]) => drawers.calls.push(["openMemorySearch", ...args]),
  }),
}));
const settingsTabs = vi.hoisted(() => ({ opened: [] as string[][] }));
vi.mock("@/contexts/settings-modal", () => ({
  useSettingsModal: () => ({ openProjectSettings: () => undefined }),
  useSettingsModalOptional: () => ({
    openProjectSettings: (...args: string[]) => settingsTabs.opened.push(args),
  }),
}));
vi.mock("@/components/memory-changelog", () => ({ MemoryChangelog: () => null }));
const toasts = vi.hoisted(() => ({ errors: [] as string[] }));
vi.mock("sonner", () => ({
  toast: {
    error: (message: string) => toasts.errors.push(message),
  },
}));

const opened = vi.hoisted(() => ({ calls: [] as { kind: string; href: string }[] }));
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useOpenCustomLink: () => ({
    openCustomLink: (link: { kind: string }, _modifiers: object, href: string) => {
      opened.calls.push({ kind: link.kind, href });
    },
  }),
}));

vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) => createElement("div", null, value),
}));

interface RowProps {
  lead?: string;
  label: ReactNode;
  detail?: ReactNode;
  onClick?: () => void;
  href?: string;
  newTab?: boolean;
}

// The static render cannot click, so the test reads the row's props.
const rows = vi.hoisted(() => ({ props: [] as RowProps[] }));
vi.mock("@/components/chat/transcript-meta-row", () => ({
  TranscriptMetaRow: (props: RowProps) => {
    rows.props.push(props);
    return createElement(
      props.href ? "a" : "div",
      props.href ? { href: props.href, target: props.newTab ? "_blank" : undefined } : null,
      props.lead,
      " ",
      props.label,
      " ",
      props.detail,
    );
  },
}));

// The replay drawer's query, recorded instead of fetched.
interface ReplayHit {
  id: number;
  description: string;
  kindName: string;
  matchedChunk: string | null;
  staged: boolean;
  stageId: string | null;
}
const searches = vi.hoisted(() => ({
  inputs: [] as { projectId: string }[],
  memories: [] as ReplayHit[],
}));
// Preview reads: which ran (enabled) and with what input.
const previews = vi.hoisted(() => ({ reads: [] as { path: string; input: object }[] }));
const channelRoster = vi.hoisted(() => ({
  channels: [] as { id: string; label: string; url: string | null }[],
}));
const loopList = vi.hoisted(() => ({
  answer: { data: undefined, isPending: true } as {
    data?: { id: string; name: string }[];
    isPending: boolean;
  },
  reads: [] as { input: { projectId: string }; options: { staleTime?: number } }[],
}));
const readWhenEnabled =
  <T>(path: string, data: T) =>
  (input: object, opts?: { enabled?: boolean }) => {
    if (opts?.enabled === false) return { data: undefined, isLoading: false };
    previews.reads.push({ path, input });
    return { data, isLoading: false };
  };
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({}),
    memory: {
      searchAsAgent: {
        useQuery: (input: { projectId: string }) => {
          searches.inputs.push(input);
          return { data: { memories: searches.memories }, isLoading: false };
        },
      },
      getBySeq: {
        useQuery: readWhenEnabled("getBySeq", {
          id: "m-2",
          seq: 2,
          kindId: "k-1",
          description: "shared description",
          content: "shared body",
          readOnly: false,
          visibility: 15,
        }),
      },
      getStage: {
        useQuery: readWhenEnabled("getStage", {
          stageId: "stage-2",
          seq: 2,
          op: "update",
          status: "pending",
          kindId: "k-1",
          description: "staged description",
          content: "staged body",
          visibility: 15,
        }),
      },
      kinds: { useQuery: () => ({ data: [{ id: "k-1", name: "entity" }] }) },
    },
    project: { get: { useQuery: () => ({ data: undefined }) } },
    loop: {
      list: {
        useQuery: (input: { projectId: string }, options: { staleTime?: number }) => {
          loopList.reads.push({ input, options });
          return loopList.answer;
        },
      },
    },
    task: {
      channels: { list: { useQuery: () => ({ data: { channels: channelRoster.channels } }) } },
    },
  },
}));
// The drawer portals out of a static render; its body renders in place here.
vi.mock("@/components/ui/drawer", () => {
  const passthrough = ({ children }: { children?: ReactNode }) =>
    createElement("div", null, children);
  return {
    Drawer: passthrough,
    DrawerClose: passthrough,
    DrawerContent: passthrough,
    DrawerDescription: passthrough,
    DrawerHeader: passthrough,
    DrawerTitle: passthrough,
  };
});
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({ projectId: "p-route", projectSlug: "route" }),
}));

const { ToolCallRow, toolTarget, memorySearchState, toolEntityScope } =
  await import("@/components/chat/tool-rows");
const { batchDescriptions, descriptionBatchResult, nextDescriptionBatches, retryRepeatedBatches } =
  await import("@/components/chat/memory-descriptions");
const { UncoverTitlesContext } = await import("@/components/uncover/uncover-transcript-row");

type ToolEvent = Extract<ChatTranscriptEvent, { kind: "tool" }>;

function tool(name: string, args: object, over: Partial<ToolEvent> = {}): ToolEvent {
  return {
    id: "ev-1",
    kind: "tool",
    tool: name,
    args: JSON.stringify(args),
    createdAt: "2026-10-15T10:00:00.000Z",
    agentId: 1,
    ...over,
  };
}

function render(
  ev: ToolEvent,
  taskId?: string,
): { html: string; onClick?: () => void; href?: string } {
  rows.props = [];
  const html = renderToStaticMarkup(
    createElement(ToolCallRow, { tool: ev, projectId: "p1", taskId }),
  );
  const row = rows.props.at(-1);
  return { html, onClick: row?.onClick, href: row?.href };
}

beforeEach(() => {
  opened.calls = [];
  drawers.calls = [];
  toasts.errors = [];
  channelRoster.channels = [];
  settingsTabs.opened = [];
  loopList.answer = { data: undefined, isPending: true };
  loopList.reads = [];
});

describe("toolTarget", () => {
  it("names the entity from prod arg shapes", () => {
    expect(toolTarget(tool("read", { ref: "unc://novels/task/2" }))).toEqual({
      label: "task/2",
      href: "unc://novels/task/2",
    });
    expect(toolTarget(tool("get_todo", { id: 4 }))).toEqual({ label: "todo #4" });
    expect(
      toolTarget(tool("get_todo", { id: 4 }, { entityRef: { kind: "todo", todoSeq: 9 } })),
    ).toEqual({ label: "todo #9" });
    expect(
      toolTarget(tool("finding_decision", { ref: "unc://unc/validation/23/1", decision: "fixed" })),
    ).toEqual({ label: "validation/23/1 · fixed", href: "unc://unc/validation/23/1" });
    expect(
      toolTarget(tool("update_finding", { ref: "unc://unc/validation/25/1", outcome: "resolved" })),
    ).toMatchObject({ label: "validation/25/1 · resolved" });
    expect(toolTarget(tool("stop_agent", { agent_id: "backoffice_dev" }))).toEqual({
      label: "backoffice_dev",
      href: "agent://backoffice_dev",
    });
    expect(toolTarget(tool("ask_user", { user: "user_joe", questions: [] }))).toEqual({
      label: "user_joe",
    });
    expect(toolTarget(tool("cancel_task", { task_id: "task_12" }), "unc")).toEqual({
      label: "task/12",
      href: "unc://unc/task/12",
    });
    expect(toolTarget(tool("submit_plan", { current_plan: null }))).toBeNull();
    expect(
      toolTarget(tool("present_wireframe", { base_ref: "unc://unc/wireframe/2-1", path: "/x" })),
    ).toMatchObject({ label: "wireframe/2-1" });
    expect(
      toolTarget(tool("get_documents", { refs: ["unc://unc/document/1", "unc://unc/document/2"] })),
    ).toEqual({ label: "document/1, document/2" });
    expect(toolTarget(tool("get_memory", { id: 12 }))).toBeNull();
  });
});

describe("ToolCallRow target", () => {
  it("shows the target after the tool name and opens it", () => {
    const { html, onClick } = render(tool("read", { ref: "unc://novels/task/2" }));
    expect(html).toContain("read");
    expect(html).toContain("task/2");
    onClick?.();
    expect(opened.calls).toEqual([{ kind: "unc", href: "unc://novels/task/2" }]);
  });

  it("opens a finding and an agent through the shared link opener", () => {
    const finding = render(
      tool("finding_decision", { ref: "unc://unc/validation/23/1", decision: "fixed" }),
    );
    expect(finding.html).toContain("validation/23/1 · fixed");
    finding.onClick?.();
    const agent = render(tool("stop_agent", { agent_id: "backoffice_dev" }));
    expect(agent.html).toContain("backoffice_dev");
    agent.onClick?.();
    expect(opened.calls).toEqual([
      { kind: "unc", href: "unc://unc/validation/23/1" },
      { kind: "agent", href: "agent://backoffice_dev" },
    ]);
  });

  it("names the task a lifecycle call acted on by its unc ref", () => {
    const cancelled = render(tool("cancel_task", { task_id: "unc://unc/task/1205" }));
    expect(cancelled.html).toContain("cancelled a task");
    expect(cancelled.html).toContain("task/1205");
    cancelled.onClick?.();
    expect(opened.calls).toEqual([{ kind: "unc", href: "unc://unc/task/1205" }]);

    const accepted = render(tool("accept", { ref: "unc://unc/plan/371-7" }));
    expect(accepted.html).toContain("accepted a result");
    expect(accepted.html).toContain("plan/371-7");
  });

  it("shows the plan ref on submit_plan and request_changes", () => {
    expect(render(tool("submit_plan", { current_plan: "unc://unc/plan/597-1" })).html).toContain(
      "plan/597-1",
    );
    const changes = render(
      tool("request_changes", { ref: "unc://unc/plan/371-2", assignment: "Fix the deploy step." }),
    ).html;
    expect(changes).toContain("plan/371-2");
    expect(changes).toContain("Fix the deploy step.");
  });

  it("opens the finding report_finding created, never its evidence refs", () => {
    const evidence = { title: "Leak", refs: ["unc://unc/artifact/46743"] };
    const reported = render(
      tool("report_finding", evidence, {
        entityRef: { kind: "validation", validationId: "v1", ref: "unc://unc/validation/41/2" },
      }),
    );
    expect(reported.html).toContain("validation/41/2");
    expect(reported.html).not.toContain("artifact/46743");
    reported.onClick?.();
    expect(opened.calls).toEqual([{ kind: "unc", href: "unc://unc/validation/41/2" }]);

    // A validation entity without a finding ref has no click target.
    const legacy = render(
      tool("report_finding", evidence, { entityRef: { kind: "validation", validationId: "v1" } }),
    );
    expect(legacy.html).not.toContain("artifact/46743");
    expect(legacy.onClick).toBeUndefined();
  });

  it("opens the pass complete_validation finished", () => {
    const completed = render(
      tool(
        "complete_validation",
        { summary: "Done" },
        { entityRef: { kind: "validation", validationId: "v1", ref: "unc://unc/validation/41" } },
      ),
    );
    expect(completed.html).toContain("validation/41");
    completed.onClick?.();
    expect(opened.calls).toEqual([{ kind: "unc", href: "unc://unc/validation/41" }]);
  });

  it("leaves a row with no target inert", () => {
    expect(render(tool("list_tasks", {})).onClick).toBeUndefined();
  });
});

describe("rows whose arguments name something specific", () => {
  it.each(["ts", "@ts"])("opens the worker a fork copied, given as %s", (source) => {
    const fork = render(tool("fork_agent", { source_agent_id: source, n: 1, assignments: ["x"] }));
    expect(fork.html).toContain(">ts<");
    fork.onClick?.();
    expect(opened.calls).toEqual([{ kind: "agent", href: "agent://ts" }]);
  });

  it("shows a progress report's percentage and note", () => {
    const progress = render(tool("set_task_progress", { pct: 45, note: "API is done" }));
    expect(progress.html).toContain("45% · API is done");
    expect(progress.onClick).toBeUndefined();
  });

  it.each(["create_model_compaction", "update_model_compaction", "delete_model_compaction"])(
    "names the models %s matches and opens their settings",
    (name) => {
      const row = render(tool(name, { model_match: "opus, sonnet" }));
      expect(row.html).toContain("opus, sonnet");
      row.onClick?.();
      expect(settingsTabs.opened).toEqual([["p1", "models"]]);
      expect(render(tool(name, { model_match: "" })).html).toContain("all models");
    },
  );

  it("names a deleted prompt rule from the event, and opens settings without a name", () => {
    const named = render(
      tool("delete_prompt_rule", { id: "rule-1" }, { rowTarget: { name: "Quiet" } }),
    );
    expect(named.html).toContain("Quiet");
    named.onClick?.();
    const legacy = render(tool("delete_prompt_rule", { id: "rule-1" }));
    expect(legacy.html).not.toContain("rule-1");
    legacy.onClick?.();
    expect(settingsTabs.opened).toEqual([
      ["p1", "models"],
      ["p1", "models"],
    ]);
  });

  it("opens the artifact present_file created", () => {
    const row = render(
      tool(
        "present_file",
        { path: "/x.png", title: "Login page" },
        { rowTarget: { ref: "unc://unc/artifact/7" } },
      ),
    );
    expect(row.html).toContain("Login page");
    row.onClick?.();
    expect(drawers.calls).toEqual([["openUncRef", "unc://unc/artifact/7", { projectId: "p1" }]]);
    expect(render(tool("present_file", { path: "/x.png", title: "Old" })).onClick).toBeUndefined();
  });

  it("shows and opens the staged memory a conflict repair acted on, else its task", () => {
    const args = { action: "get", task: "unc://unc/task/12", memory: 2 };
    const staged = render(
      tool("repair_memory_conflict", args, {
        rowTarget: { name: "staged description", memory: { seq: 2, stageId: "stage-2" } },
      }),
    );
    expect(staged.html).toContain("task/12");
    expect(staged.html).toContain("#2");
    expect(staged.html).toContain("staged description");
    staged.onClick?.();
    expect(drawers.calls).toEqual([["openMemoryLink", 2, { projectId: "p1", stageId: "stage-2" }]]);

    render(tool("repair_memory_conflict", args)).onClick?.();
    expect(opened.calls).toEqual([{ kind: "unc", href: "unc://unc/task/12" }]);
  });

  it("names an attached channel from the viewer's roster only", () => {
    const id = "0f0e0d0c-0b0a-4908-8706-050403020100";
    const read = tool("read_channel", { channel: id });
    channelRoster.channels = [{ id, label: "PR #4", url: "https://git.test/pr/4" }];
    const listed = render(read, "task-1");
    expect(listed.html).toContain("PR #4");
    expect(listed.href).toBe("https://git.test/pr/4");
    const uppercase = render(tool("read_channel", { channel: id.toUpperCase() }), "task-1");
    expect(uppercase.html).toContain("PR #4");
    expect(uppercase.href).toBe("https://git.test/pr/4");
    channelRoster.channels = [];
    const hidden = render({ ...read, rowTarget: { url: "https://git.test/secret" } }, "task-1");
    expect(hidden.html).toContain("a channel");
    expect(hidden.html).not.toContain(id);
    expect(hidden.href).toBeUndefined();
  });

  it("opens the page a directly read forge item resolved to", () => {
    const url = "https://git.test/issues/13";
    const short = render(tool("read_channel", { channel: "issue/13" }, { rowTarget: { url } }));
    expect(short.html).toContain("issue/13");
    expect(short.href).toBe(url);
    expect(render(tool("read_channel", { channel: url })).href).toBe(url);
    expect(render(tool("read_channel", { channel: "issue/13" })).href).toBeUndefined();
  });
});

describe("loop rows", () => {
  const loopRow = () => render(tool("get_loop", { loop_id: "loop-1" }));

  it("shows the loop's name, or its id once the list lacks it, and opens the Loops tab", () => {
    expect(loopRow().html).not.toContain("loop-1");
    loopList.answer = { data: [{ id: "loop-1", name: "Nightly triage" }], isPending: false };
    const named = loopRow();
    expect(named.html).toContain("Nightly triage");
    named.onClick?.();
    expect(settingsTabs.opened).toEqual([["p1", "loops"]]);
    expect(render(tool("update_loop", { loop_id: "loop-1", definition: "{}" })).html).toContain(
      "Nightly triage",
    );
    const uppercase = () => render(tool("get_loop", { loop_id: "LOOP-1" })).html;
    expect(uppercase()).toContain("Nightly triage");
    for (const data of [[], undefined]) {
      loopList.answer = { data, isPending: false };
      expect(loopRow().html).toContain("loop-1");
      expect(uppercase()).toContain("LOOP-1");
    }
  });

  it("names a created loop from the event, and opens the Loops tab without a name", () => {
    // The definition can arrive as a file, so the row reads the recorded name only.
    const args = { definition_path: "/work/loop.json" };
    const named = render(tool("create_loop", args, { rowTarget: { name: "Nightly triage" } }));
    expect(named.html).toContain("Nightly triage");
    named.onClick?.();
    render(tool("create_loop", args)).onClick?.();
    expect(settingsTabs.opened).toEqual([
      ["p1", "loops"],
      ["p1", "loops"],
    ]);
  });

  it("shares one request with rows mounted much later, until a loop changes", async () => {
    vi.useFakeTimers();
    // The app's default freshness, which the row's own options must outlast.
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
    const stops: (() => void)[] = [];
    try {
      const fetchList = vi.fn(() => Promise.resolve([]));
      const mountRow = async () => {
        loopRow();
        const { input, options } = must(loopList.reads.at(-1), "loop.list read");
        const observer = new QueriesObserver(client, [
          { queryKey: ["loop.list", input], queryFn: fetchList, ...options },
        ]);
        stops.push(observer.subscribe(() => undefined));
        await vi.advanceTimersByTimeAsync(0);
      };
      await mountRow();
      await vi.advanceTimersByTimeAsync(60_000);
      await mountRow();
      expect(fetchList).toHaveBeenCalledTimes(1);
      await client.invalidateQueries({ queryKey: ["loop.list"] });
      expect(fetchList).toHaveBeenCalledTimes(2);
    } finally {
      for (const stop of stops) stop();
      client.clear();
      vi.useRealTimers();
    }
  });
});

it("renders the real core post_to_channel audit without provider-ledger rows", () => {
  const audit = tool("post_to_channel", { channel: "core-channel", fileCount: 0 });
  channelRoster.channels = [{ id: "core-channel", label: "#support", url: null }];
  expect(render(audit, "task-1").html).toContain("posted to #support");
  channelRoster.channels = [];
  expect(render(audit, "task-1").html).toContain("posted to a channel");
});

describe("ToolCallRow linked-project scope", () => {
  const click = (ev: ToolEvent, taskId?: string) => {
    const { onClick } = render(ev, taskId);
    expect(onClick).toBeDefined();
    onClick?.();
  };

  it("opens a recorded linked entity in its own project, not the host's same number", () => {
    click(
      tool(
        "read",
        { ref: "unc://be/wireframe/1-1" },
        {
          entityRef: {
            kind: "wireframe",
            wireframeSeq: 1,
            sourceRef: "unc://be/wireframe/1-1",
            projectId: "p2",
          },
          targetProjectId: "p2",
        },
      ),
    );
    click(
      tool(
        "get_memory",
        { id: 1, project: "be" },
        { entityRef: { kind: "memory", memoryId: 1, projectId: "p2" } },
      ),
    );
    click(
      tool(
        "update_child",
        { task_id: "unc://be/task/7" },
        { entityRef: { kind: "task", taskDbId: "t7", projectId: "p2" }, targetProjectId: "p2" },
      ),
    );
    expect(drawers.calls).toEqual([
      ["openUncRef", "unc://be/wireframe/1-1", { projectId: "p2" }],
      ["openMemoryLink", 1, { projectId: "p2" }],
      ["open", { kind: "task", taskId: "t7" }, { projectId: "p2" }],
    ]);
  });

  it("opens a recorded argument ref in its project and keeps a question todo on the host", () => {
    click(tool("read", { ref: "unc://be/task/2" }, { targetProjectId: "p2" }));
    click(
      tool(
        "ask_child",
        { ref: "unc://be/task/7", content: "Why?" },
        { entityRef: { kind: "todo", todoSeq: 3 }, targetProjectId: "p2" },
      ),
      "task-1",
    );
    expect(drawers.calls).toEqual([
      ["openUncRef", "unc://be/task/2", { projectId: "p2" }],
      ["open", { kind: "todo", taskId: "task-1", seq: 3 }, { projectId: "p1" }],
    ]);
    expect(opened.calls).toEqual([]);
  });

  it("recovers a legacy row's linked project from its own selector", () => {
    click(
      tool(
        "read",
        { ref: "unc://be/wireframe/1-1" },
        {
          entityRef: { kind: "wireframe", wireframeSeq: 1, sourceRef: "unc://be/wireframe/1-1" },
        },
      ),
    );
    click(
      tool("get_memory", { id: 1, project: "be" }, { entityRef: { kind: "memory", memoryId: 1 } }),
    );
    click(
      tool(
        "update_child",
        { task_id: "unc://be/task/7" },
        { entityRef: { kind: "task", taskDbId: "t7" } },
      ),
    );
    click(tool("get_memory", { id: 4 }, { entityRef: { kind: "memory", memoryId: 4 } }));
    // Review rows name the child through its Plan revision or Result attempt.
    click(
      tool(
        "accept",
        { ref: "unc://be/result/3-1" },
        { entityRef: { kind: "task", taskDbId: "t7" } },
      ),
    );
    expect(drawers.calls).toEqual([
      ["openUncRef", "unc://be/wireframe/1-1", { projectId: "p2" }],
      ["openMemoryLink", 1, { projectId: "p2" }],
      ["open", { kind: "task", taskId: "t7" }, { projectId: "p2" }],
      ["openMemoryLink", 4, { projectId: "p1" }],
      ["open", { kind: "task", taskId: "t7" }, { projectId: "p2" }],
    ]);
    // A legacy proposal row keeps the host scope: `document.proposalContext`
    // places it server-side, so a directory miss must not refuse it.
    expect(
      toolEntityScope(
        tool(
          "create_document_proposal",
          {},
          {
            entityRef: {
              kind: "document",
              documentSeq: 3,
              sourceRef: "unc://gone/document/3/proposal/2",
            },
          },
        ),
        "p1",
        (slug) => ({ be: "p2" })[slug],
      ),
    ).toEqual({ projectId: "p1" });
    // `request_changes` renders as the goalie's brief, opening the same scope.
    expect(
      toolEntityScope(
        tool(
          "request_changes",
          { ref: "unc://be/plan/2-4", assignment: "Tighten it" },
          { entityRef: { kind: "task", taskDbId: "t7" } },
        ),
        "p1",
        (slug) => ({ be: "p2" })[slug],
      ),
    ).toEqual({ projectId: "p2" });
  });

  it("refuses a legacy linked selector the directory cannot place instead of opening the host", () => {
    click(
      tool(
        "get_memory",
        { id: 1, project: "gone" },
        { entityRef: { kind: "memory", memoryId: 1 } },
      ),
    );
    click(
      tool(
        "update_child",
        { task_id: "unc://gone/task/7" },
        { entityRef: { kind: "task", taskDbId: "t7" } },
      ),
    );
    click(
      tool(
        "accept",
        { ref: "unc://gone/plan/2-4" },
        { entityRef: { kind: "task", taskDbId: "t7" } },
      ),
    );
    click(
      tool(
        "read",
        { ref: "unc://gone/wireframe/1-1" },
        {
          entityRef: { kind: "wireframe", wireframeSeq: 1, sourceRef: "unc://gone/wireframe/1-1" },
        },
      ),
    );
    expect(drawers.calls).toEqual([]);
    expect(toasts.errors).toEqual([
      "Project gone is not one you can open from here",
      "Project gone is not one you can open from here",
      "Project gone is not one you can open from here",
      "Project gone is not one you can open from here",
    ]);
  });

  it("opens memory searches as recorded, unrecorded, or replayed in the transcript project", () => {
    const resolve = (slug: string) => ({ unc: "p1", be: "p2" })[slug];
    const hits = [
      { projectId: "p2", seq: 1, description: "target one", staged: false },
      { projectId: "p1", seq: 1, description: "host staged", staged: true },
    ];
    expect(
      memorySearchState(
        tool("memory_search", { query: "alpha" }, { resultHits: hits }),
        1,
        "p1",
        resolve,
      ),
    ).toEqual({ agentId: 1, hostProjectId: "p1", query: "alpha", recorded: hits });
    expect(
      memorySearchState(
        tool("memory_search", { project: "be", query: "none" }, { resultHits: [] }),
        1,
        "p1",
        resolve,
      ),
    ).toEqual({ agentId: 1, hostProjectId: "p1", query: "none", recorded: [] });
    for (const project of ["be", "gone"]) {
      expect(
        memorySearchState(tool("memory_search", { project, query: "alpha" }), 1, "p1", resolve),
      ).toEqual({
        agentId: 1,
        hostProjectId: "p1",
        query: "alpha",
        unrecordedProjectSlug: project,
      });
    }
    expect(
      memorySearchState(tool("memory_search", { project: "unc", kind: "arch" }), 1, "p1", resolve),
    ).toEqual({ agentId: 1, hostProjectId: "p1", kind: "arch" });

    click(tool("memory_search", { query: "alpha" }, { resultHits: hits }));
    expect(drawers.calls).toEqual([
      ["openMemorySearch", { agentId: 1, hostProjectId: "p1", query: "alpha", recorded: hits }],
    ]);
  });
});

describe("linked memory descriptions and recorded search hits", () => {
  type Rows = [number, string][];
  /** A transcript's description batches on real queries, each answered by the test. */
  function descriptionBatches() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const shown = new Map<string, number[]>();
    const asked = new WeakSet<DescriptionBatch>();
    const requests: { batch: (string | number)[]; open: PromiseWithResolvers<Rows> }[] = [];
    let batches: readonly DescriptionBatch[] = [];
    const list = () => batches.map(({ projectId, seqs }) => [projectId, ...seqs]);
    const queries = () =>
      list().map((batch) => ({
        queryKey: batch,
        queryFn: async () => {
          const open = Promise.withResolvers<Rows>();
          requests.push({ batch, open });
          return (await open.promise).map(([seq, description]) => ({ seq, description }));
        },
      }));
    const observer = new QueriesObserver(client, []);
    cleanups.push(observer.subscribe(() => undefined));
    const results = () =>
      (observer.getCurrentResult() as QueryObserverResult<DescriptionBatchResult["rows"]>[]).map(
        descriptionBatchResult,
      );
    /** Renders the provider until its batches stop changing, then runs its effect. */
    const render = () => {
      for (;;) {
        const next = nextDescriptionBatches(shown, batches, results());
        if (next === batches) break;
        batches = next;
        observer.setQueries(queries());
      }
      retryRepeatedBatches(batches, results(), asked);
      return list();
    };
    const end = async (index: number, finish: (open: PromiseWithResolvers<Rows>) => void) => {
      const batch = must(list()[index], "batch");
      const request = requests.findLast((sent) => hashKey(sent.batch) === hashKey(batch));
      finish(must(request, "request").open);
      await vi.advanceTimersByTimeAsync(0);
      return render();
    };
    return {
      /** Rows of one commit; returns the batches held after it. */
      show: (projectId: string, ...seqs: number[]) => {
        shown.set(projectId, [...(shown.get(projectId) ?? []), ...seqs]);
        return render();
      },
      answer: (index: number, ...rows: Rows) =>
        end(index, ({ resolve }) => {
          resolve(rows);
        }),
      fail: (index: number) =>
        end(index, ({ reject }) => {
          reject(new Error("no answer"));
        }),
      /** The refresh a changed memory causes. */
      refresh: async (index: number) => {
        void client.invalidateQueries({ queryKey: must(list()[index], "batch"), exact: true });
        await vi.advanceTimersByTimeAsync(0);
      },
      batches: () => batches,
      requests: () => requests.map(({ batch }) => batch),
      descriptions: () => Object.fromEntries(batchDescriptions(batches, results())),
    };
  }
  const cleanups: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
  });

  it("asks once for rows shown together, and once for all rows added while that request runs", async () => {
    const transcript = descriptionBatches();
    expect(transcript.show("p1", 4, 1)).toEqual([["p1", 1, 4]]);
    const [first] = transcript.batches();
    transcript.show("p1", 9);
    expect(transcript.show("p1", 7)).toEqual([["p1", 1, 4]]);
    expect(await transcript.answer(0, [1, "one"], [4, "four"])).toEqual([
      ["p1", 1, 4],
      ["p1", 7, 9],
    ]);
    expect(transcript.batches()[0]).toBe(first);
    await transcript.answer(1, [7, "seven"]);
    const settled = transcript.batches();
    transcript.show("p1");
    expect(transcript.batches()).toBe(settled);
    expect(transcript.requests()).toEqual([
      ["p1", 1, 4],
      ["p1", 7, 9],
    ]);
    expect(transcript.descriptions()).toEqual({
      "p1:1": "one",
      "p1:4": "four",
      "p1:7": "seven",
    });
  });

  it("asks again for a failed first request together with the next new row", async () => {
    const transcript = descriptionBatches();
    transcript.show("p1", 1);
    await transcript.answer(0, [1, "one"]);
    transcript.show("p1", 5, 6);
    expect(await transcript.fail(1)).toEqual([
      ["p1", 1],
      ["p1", 5, 6],
    ]);
    expect(transcript.show("p1", 2)).toEqual([
      ["p1", 1],
      ["p1", 2, 5, 6],
    ]);
    // Rows that waited for the failed request are new rows once it has failed.
    transcript.show("p1", 3);
    expect(await transcript.fail(1)).toEqual([
      ["p1", 1],
      ["p1", 2, 3, 5, 6],
    ]);
    expect(transcript.requests()).toEqual([
      ["p1", 1],
      ["p1", 5, 6],
      ["p1", 2, 5, 6],
      ["p1", 2, 3, 5, 6],
    ]);
  });

  it("asks again for a failed full batch, whose numbers stay together, with each new row", async () => {
    const transcript = descriptionBatches();
    const full = Array.from({ length: 500 }, (_, index) => index + 1);
    transcript.show("p1", ...full);
    await transcript.fail(0);
    expect(transcript.requests()).toHaveLength(1);
    expect(transcript.show("p1", 501)).toEqual([
      ["p1", ...full],
      ["p1", 501],
    ]);
    const twice = [
      ["p1", ...full],
      ["p1", 501],
      ["p1", ...full],
    ];
    expect(transcript.requests().toSorted((a, b) => a.length - b.length)).toEqual(
      twice.toSorted((a, b) => a.length - b.length),
    );
    // The repeated request is waited for like a first one, and only sent once.
    await transcript.answer(1, [501, "last"]);
    expect(transcript.show("p1", 502)).toHaveLength(2);
    await transcript.fail(0);
    expect(transcript.requests()).toHaveLength(5);
    await transcript.answer(2, [502, "later"]);
    await transcript.answer(1, [1, "one"]);
    expect(transcript.requests()).toHaveLength(5);
    expect(transcript.descriptions()).toEqual({
      "p1:1": "one",
      "p1:501": "last",
      "p1:502": "later",
    });
  });

  it("keeps an answered batch, without a deleted memory, when a later refresh fails", async () => {
    const transcript = descriptionBatches();
    transcript.show("p1", 1, 2);
    await transcript.answer(0, [1, "kept"], [2, "deleted later"]);
    await transcript.refresh(0);
    await transcript.answer(0, [1, "kept"]);
    await transcript.refresh(0);
    await transcript.fail(0);
    expect(transcript.show("p1", 3)).toEqual([
      ["p1", 1, 2],
      ["p1", 3],
    ]);
    await transcript.answer(1, [3, "three"]);
    expect(transcript.requests()).toHaveLength(4);
    expect(transcript.descriptions()).toEqual({ "p1:1": "kept", "p1:3": "three" });
  });

  it("splits at the API's limit and keeps projects apart", async () => {
    const transcript = descriptionBatches();
    const many = Array.from({ length: 501 }, (_, index) => index + 1);
    transcript.show("p1", 1, 4);
    expect(transcript.show("p2", ...many)).toEqual([
      ["p1", 1, 4],
      ["p2", ...many.slice(0, 500)],
      ["p2", 501],
    ]);
    transcript.show("p1", 5);
    // Another project's answer does not end this project's wait.
    await transcript.answer(1, [1, "linked"]);
    transcript.show("p2", 502);
    expect(await transcript.answer(0, [1, "own"])).toEqual([
      ["p1", 1, 4],
      ["p2", ...many.slice(0, 500)],
      ["p2", 501],
      ["p1", 5],
    ]);
    expect(transcript.descriptions()).toEqual({ "p1:1": "own", "p2:1": "linked" });
    expect(await transcript.answer(2)).toHaveLength(5);
  });

  it("replays an unrecorded search in the transcript's project, not the route's", async () => {
    const { MemorySearchDrawer } = await import("@/components/memory-link-stack");
    searches.inputs = [];
    renderToStaticMarkup(
      createElement(MemorySearchDrawer, {
        state: { agentId: 1, hostProjectId: "p1", query: "alpha" },
        routeProjectId: "p-route",
        onOpenMemory: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(searches.inputs.map((input) => input.projectId)).toEqual(["p1"]);
    const unrecorded = renderToStaticMarkup(
      createElement(MemorySearchDrawer, {
        state: { agentId: 1, hostProjectId: "p1", unrecordedProjectSlug: "be" },
        routeProjectId: "p-route",
        onOpenMemory: vi.fn(),
        onClose: vi.fn(),
      }),
    );
    expect(searches.inputs).toHaveLength(1);
    expect(unrecorded).toContain("Results of this search in be weren&#x27;t recorded.");
  });

  it("lists a recorded page as received, naming linked hits and staged overlays", async () => {
    const { RecordedMemorySearchResults } = await import("@/components/memory-link-stack");
    const html = renderToStaticMarkup(
      createElement(RecordedMemorySearchResults, {
        hits: [
          { projectId: "p2", seq: 1, description: "target one", staged: false },
          { projectId: "p1", seq: 1, description: "host staged", staged: true },
        ],
        hostProjectId: "p1",
        onOpenMemory: vi.fn(),
      }),
    );
    expect(html).toContain("be#1");
    expect(html).toContain("target one");
    expect(html).toContain("#1");
    expect(html).toContain("staged");
    expect(html).toContain("host staged");
    expect(
      renderToStaticMarkup(
        createElement(RecordedMemorySearchResults, { hits: [], onOpenMemory: vi.fn() }),
      ),
    ).toContain("No results.");
  });
});

/** Host elements with `data-testid` in a returned tree, function components left unexpanded. */
function testIdElements(node: ReactNode, testId: string): ReactElement<{ onClick: () => void }>[] {
  if (Array.isArray(node)) return node.flatMap((child: ReactNode) => testIdElements(child, testId));
  if (!isValidElement<{ children?: ReactNode; "data-testid"?: string }>(node)) return [];
  const own =
    node.props["data-testid"] === testId ? [node as ReactElement<{ onClick: () => void }>] : [];
  return [...own, ...testIdElements(node.props.children, testId)];
}

describe("staged search hits open their staged content", () => {
  it("opens recorded staged-new and staged-edit hits with their stage", async () => {
    const { RecordedMemorySearchResults } = await import("@/components/memory-link-stack");
    const onOpenMemory = vi.fn();
    const tree = RecordedMemorySearchResults({
      hits: [
        { projectId: "p1", seq: 1, description: "shared", staged: false },
        { projectId: "p1", seq: 2, description: "edit", staged: true, stageId: "stage-2" },
        { projectId: "p1", seq: 3, description: "new", staged: true, stageId: "stage-3" },
      ],
      hostProjectId: "p1",
      onOpenMemory,
    });
    for (const hit of testIdElements(tree, "memory-search-recorded-hit")) hit.props.onClick();
    expect(onOpenMemory.mock.calls).toEqual([
      [1, { projectId: "p1" }],
      [2, { projectId: "p1", stageId: "stage-2" }],
      [3, { projectId: "p1", stageId: "stage-3" }],
    ]);
  });

  it("opens replayed staged hits with their stage and badges them", async () => {
    const { MemorySearchDrawer } = await import("@/components/memory-link-stack");
    searches.memories = [
      {
        id: 1,
        description: "shared",
        kindName: "entity",
        matchedChunk: null,
        staged: false,
        stageId: null,
      },
      {
        id: 3,
        description: "new",
        kindName: "entity",
        matchedChunk: null,
        staged: true,
        stageId: "stage-3",
      },
    ];
    try {
      const onOpenMemory = vi.fn();
      const drawer = MemorySearchDrawer({
        state: { agentId: 1, hostProjectId: "p1", query: "alpha" },
        onOpenMemory,
        onClose: vi.fn(),
      });
      if (!isValidElement<object>(drawer) || typeof drawer.type !== "function") {
        throw new Error("expected the replay component");
      }
      const replay = (drawer.type as (props: object) => ReactNode)(drawer.props);
      for (const hit of testIdElements(replay, "memory-search-replayed-hit")) hit.props.onClick();
      expect(onOpenMemory.mock.calls).toEqual([
        [1, { projectId: "p1" }],
        [3, { projectId: "p1", stageId: "stage-3" }],
      ]);
      expect(renderToStaticMarkup(createElement(() => replay))).toContain("staged");
    } finally {
      searches.memories = [];
    }
  });

  it("pushes the stage through the real provider transition and previews the staged body", async () => {
    const actual =
      await vi.importActual<typeof import("@/contexts/memory-link")>("@/contexts/memory-link");
    const { MemoryLinkStack } = await import("@/components/memory-link-stack");
    memoryLink.stack = actual.pushMemoryLinkTarget([], 2, { projectId: "p1", stageId: "stage-2" });
    previews.reads = [];
    try {
      expect(memoryLink.stack).toEqual([{ seq: 2, projectId: "p1", stageId: "stage-2" }]);
      const staged = renderToStaticMarkup(createElement(MemoryLinkStack));
      expect(staged).toContain("staged body");
      expect(staged).toContain("staged description");
      expect(staged).toContain("Staged edit");
      expect(staged).not.toContain("shared body");
      expect(staged).not.toContain("Edit in settings");
      expect(previews.reads).toEqual([
        { path: "getStage", input: { projectId: "p1", stageId: "stage-2" } },
      ]);

      memoryLink.stack = actual.pushMemoryLinkTarget([], 2, { projectId: "p1" });
      previews.reads = [];
      const shared = renderToStaticMarkup(createElement(MemoryLinkStack));
      expect(shared).toContain("shared body");
      expect(shared).not.toContain("staged body");
      expect(previews.reads).toEqual([{ path: "getBySeq", input: { projectId: "p1", seq: 2 } }]);
      // A memory ref names no project: another project's memory shows none.
      expect(shared).not.toContain("memory://");

      memoryLink.stack = actual.pushMemoryLinkTarget([], 2, { projectId: "p-route" });
      expect(renderToStaticMarkup(createElement(MemoryLinkStack))).toContain("memory://2");
      // A pending stage is not an applied memory, in the reader's project too.
      memoryLink.stack = actual.pushMemoryLinkTarget([], 2, {
        projectId: "p-route",
        stageId: "stage-2",
      });
      expect(renderToStaticMarkup(createElement(MemoryLinkStack))).not.toContain("memory://");
    } finally {
      memoryLink.stack = [];
    }
  });
});

describe("uncover tool rows", () => {
  const scope = { taskScope: { projectId: "p1", taskId: "t1" } };
  const open = (ev: ToolEvent) => {
    const { onClick } = render(ev, "t1");
    drawers.calls = [];
    onClick?.();
    return drawers.calls;
  };

  it("uses a topic title recorded in the task and opens the whole row in the topic drawer", () => {
    const call = tool(
      "uncover_feedback",
      {},
      {
        uncover: {
          op: "feedback",
          outcome: "ok",
          private: false,
          target: "3",
          feedback: "refuted",
          ref: "/unc/12/3",
          targetRef: "/unc/12/3",
          topicRef: "/unc/12",
          url: "https://unc.sh/over/unc/12/3",
        },
      },
    );
    const html = renderToStaticMarkup(
      createElement(
        UncoverTitlesContext,
        {
          value: new Map([["/unc/12", "Runtime stalls after reconnect"]]),
        },
        createElement(ToolCallRow, { tool: call, projectId: "p1" }),
      ),
    );
    expect(html).toContain("Refuted a reply on “Runtime stalls after reconnect”");
    expect(html).not.toMatch(/uncover_feedback|href=/);
    expect(open(call)).toEqual([
      [
        "open",
        {
          kind: "uncover",
          item: {
            op: "feedback",
            ref: "/unc/12/3",
            topicRef: "/unc/12",
            target: "3",
            url: "https://unc.sh/over/unc/12/3",
            title: undefined,
            board: undefined,
            retractable: false,
          },
          ...scope,
        },
      ],
    ]);
  });

  it("runs a search again, and opens a hub read or a failed read as a scoped search", () => {
    expect(
      open(
        tool(
          "uncover_search",
          { ref: "unc.sh/over/npm/react", query: "hydration" },
          { uncover: { op: "search", outcome: "ok", private: false } },
        ),
      ),
    ).toEqual([
      [
        "open",
        { kind: "uncoverSearch", search: { ref: "/npm/react", query: "hydration" }, ...scope },
      ],
    ]);
    expect(
      open(
        tool(
          "uncover_read",
          { ref: "/npm/react/issues" },
          { uncover: { op: "read", outcome: "ok", private: false, ref: "/npm/react/issues" } },
        ),
      ),
    ).toEqual([
      ["open", { kind: "uncoverSearch", search: { ref: "/npm/react/issues" }, ...scope }],
    ]);
    expect(
      open(
        tool(
          "uncover_read",
          { ref: "/npm/react/4" },
          { uncover: { op: "read", outcome: "failed", private: false } },
        ),
      ),
    ).toEqual([["open", { kind: "uncoverSearch", search: { ref: "/npm/react/4" }, ...scope }]]);
  });

  it("opens a read reply and a published proposal focused in their topic", () => {
    expect(
      open(
        tool(
          "uncover_read",
          { ref: "/npm/react/4/2" },
          {
            uncover: {
              op: "read",
              outcome: "ok",
              private: false,
              ref: "/npm/react/4/2",
              topicRef: "/npm/react/4",
              title: "Hydration mismatch",
            },
          },
        ),
      ),
    ).toMatchObject([
      [
        "open",
        {
          item: {
            op: "post",
            ref: "/npm/react/4/2",
            topicRef: "/npm/react/4",
            retractable: false,
          },
        },
      ],
    ]);
    expect(
      open(
        tool(
          "uncover_propose",
          {},
          {
            uncover: {
              op: "proposal",
              outcome: "queued",
              private: false,
              ref: "/npm/react/4/p1",
              topicRef: "/npm/react/4",
            },
          },
        ),
      ),
    ).toMatchObject([
      [
        "open",
        {
          item: {
            op: "proposal",
            ref: "/npm/react/4/p1",
            topicRef: "/npm/react/4",
          },
        },
      ],
    ]);
  });

  it("never uses submitted text or a protocol rule in a rejected write's label, and opens its scope", () => {
    const rejected = tool(
      "uncover_create_topic",
      { title: "Non-public draft" },
      {
        uncover: {
          op: "topic",
          outcome: "rejected",
          rule: "specificity",
          hint: "Describe what went wrong.",
          hubRef: "/unc",
          board: "issues",
        },
      },
    );
    const { html } = render(rejected);
    expect(html).toContain("Tried to open an issue");
    expect(html).toContain("rejected: Describe what went wrong.");
    expect(html).not.toMatch(/Non-public draft|specificity|href=/);
    expect(open(rejected)).toEqual([
      ["open", { kind: "uncoverSearch", search: { ref: "/unc/issues" }, ...scope }],
    ]);
    expect(
      open(
        tool(
          "uncover_create_post",
          {},
          {
            uncover: { op: "post", outcome: "rejected", hint: "Be specific.", topicRef: "/unc/7" },
          },
        ),
      ),
    ).toEqual([
      [
        "open",
        {
          kind: "uncover",
          item: { op: "topic", ref: "/unc/7", topicRef: "/unc/7", retractable: false },
          ...scope,
        },
      ],
    ]);
    // A failed write with no public ref opens an unscoped search.
    expect(
      open(tool("uncover_create_post", {}, { uncover: { op: "post", outcome: "failed" } })),
    ).toEqual([["open", { kind: "uncoverSearch", search: {}, ...scope }]]);
  });

  it("keeps a private reply static and shows only the safe operation label", () => {
    const { html, onClick } = render(
      tool(
        "uncover_create_post",
        { post: "Security report body" },
        {
          uncover: {
            op: "post",
            outcome: "published",
            private: true,
          },
        },
      ),
      "t1",
    );
    expect(html).toContain("Replied to a security report");
    expect(html).not.toMatch(/Security report body|queued|href=/);
    expect(onClick).toBeUndefined();
  });
});
