import {
  Children,
  createElement,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { derivePrStatus } from "@/lib/pr-status";
import { ciCheckKey, deriveCiProgress } from "@/lib/ci-status";
import { createEntityUrls } from "@/lib/entity-urls";
import { formatBytes } from "@/lib/format-bytes";
import {
  formatCpuPercent,
  shownResourceUsage,
  sumResourceUsage,
  type AgentResourceUsageRow,
} from "@/lib/agent-resource-usage";
import type { ArtifactRefData } from "@/server/db/json-types";
import type { ValidationRowSummary } from "@/lib/validation-row-summary";
import { taskEntityFixture } from "../helpers/task-entity";
import type { UiEventWire } from "@/lib/ui-event-wire";
import { latestWorktreeChangedFromUiEvents } from "@/lib/working-activity-from-ui-events";

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useParams: () => ({}),
}));
const branchOpen = vi.hoisted(() => ({
  calls: [] as { item: object | null; projectId: string }[],
  pending: false,
  open: () => undefined,
}));
vi.mock("@/hooks/use-historical-branch-open", () => ({
  useHistoricalBranchOpen: (item: object | null, projectId: string) => {
    branchOpen.calls.push({ item, projectId });
    return { open: item ? branchOpen.open : null, pending: branchOpen.pending };
  },
}));
import {
  goalPlanRowPolicy,
  agentSlotWaitText,
  agentTooltipHasBody,
  ArtifactRow,
  taskSidebarGitSection,
  SidebarCommitRows,
  ChildTaskRow,
  childTaskArtifactTargetId,
  childTaskLink,
  CiProgressTooltip,
  PrArtifactTooltip,
  prCiHandoff,
  ciRunHref,
  partitionArtifacts,
  visibleSidebarArtifacts,
  type SidebarArtifact,
  archiveDialogOptions,
  duplicateDialogOptions,
  retainedAttemptFor,
  sourceTaskKey,
  closeConversationDescription,
  isTaskRightSidebarAvailable,
  taskReviewAvailable,
  isAmbiguousSidebarTransportFailure,
  resolveSidebarTerminalActionAttempt,
  SidebarResultRow,
  SidebarAgentsHeading,
  SidebarTaskProgress,
  SidebarWorkflowRuntimeSection,
  type SidebarWorkflowRuntimeData,
  sidebarTerminalActionAfterFailure,
  sortSidebarAgents,
  TokenUsageTooltip,
  type SidebarTerminalActionAttempt,
  type SortableSidebarAgent,
  TaskSettingsControls,
} from "@/components/app-sidebar-right";
import { TaskRowTooltipContent } from "@/components/related-task-chain";

type Agent = SortableSidebarAgent & { label: string };

const agent = (overrides: Partial<Agent> & Pick<Agent, "id" | "label">): Agent => ({
  roleId: `role-${String(overrides.id)}`,
  wireName: `worker-${overrides.id}`,
  state: "idle",
  ...overrides,
});

describe("sortSidebarAgents", () => {
  it("pins the coordinator ahead of a working agent", () => {
    const rows = [
      agent({ id: 2, label: "Reviewer", state: "working" }),
      agent({
        id: 1,
        label: "Coordinator",
        roleId: "former-coord",
        wireName: "coordinator",
        state: "idle",
      }),
    ];

    expect(sortSidebarAgents(rows).map((row) => row.id)).toEqual([1, 2]);
  });

  it("leads with running agents, then falls back to spawn order", () => {
    const rows = [
      agent({ id: 1, label: "Idle" }),
      agent({ id: 2, label: "Stopped", state: "unknown" }),
      agent({ id: 3, label: "Working", state: "working" }),
      agent({ id: 4, label: "Errored", state: "errored" }),
      agent({ id: 5, label: "Dreaming", state: "dreaming" }),
    ];

    expect(sortSidebarAgents(rows).map((row) => row.id)).toEqual([3, 5, 1, 2, 4]);
    expect(rows.map((row) => row.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it("keeps agents in the same bucket still when one of them changes state", () => {
    const rows = [
      agent({ id: 1, label: "A", state: "working" }),
      agent({ id: 2, label: "B", state: "working" }),
      agent({ id: 3, label: "C", state: "working" }),
    ];
    const before = sortSidebarAgents(rows).map((row) => row.id);
    // #3 finishes a turn and goes idle; #1 and #2 must not swap under the pointer.
    const after = sortSidebarAgents(
      rows.map((row) => (row.id === 3 ? { ...row, state: "idle" as const } : row)),
    ).map((row) => row.id);

    expect(before).toEqual([1, 2, 3]);
    expect(after).toEqual([1, 2, 3]);
  });
});

describe("sidebar terminal action retry identity", () => {
  const abandon = (): TaskAvailableAction => ({
    kind: "abandon",
    ownerKind: "task",
    ownerId: null,
  });
  const ids = (): (() => string) => {
    let next = 0;
    return () => `command-${String(++next)}`;
  };

  it("drops a rejected attempt and creates a fresh command", () => {
    const createCommandId = ids();
    let attempt: SidebarTerminalActionAttempt | null = resolveSidebarTerminalActionAttempt(
      null,
      abandon(),
      createCommandId,
    );
    attempt = sidebarTerminalActionAfterFailure(attempt, { code: "CONFLICT" }, {});
    expect(attempt).toBeNull();
    expect(resolveSidebarTerminalActionAttempt(attempt, abandon(), createCommandId)).toEqual({
      action: abandon(),
      commandId: "command-2",
    });
  });

  it("reuses an ambiguous retry only for the exact abandon identity", () => {
    const createCommandId = ids();
    const first = resolveSidebarTerminalActionAttempt(null, abandon(), createCommandId);
    expect(isAmbiguousSidebarTransportFailure(undefined, undefined)).toBe(true);
    expect(sidebarTerminalActionAfterFailure(first, undefined, undefined)).toBe(first);
    expect(resolveSidebarTerminalActionAttempt(first, abandon(), createCommandId)).toBe(first);

    const changed = { kind: "approve_plan", ownerKind: "plan", ownerId: "plan-2" } as const;
    expect(() => resolveSidebarTerminalActionAttempt(first, changed, createCommandId)).toThrow(
      "Expected an exact abandon action",
    );
  });
});

describe("sidebar Result row", () => {
  const props = (
    overrides: Partial<ComponentProps<typeof SidebarResultRow>> = {},
  ): ComponentProps<typeof SidebarResultRow> => ({
    resultId: "goal-result-2",
    targetMark: { mark: "amber", label: "Awaiting review" },
    summary: null,
    onOpenResult: vi.fn(),
    onOpenFindings: vi.fn(),
    ...overrides,
  });

  const actions = (input: ComponentProps<typeof SidebarResultRow>) => {
    const row = SidebarResultRow(input);
    if (row === null) throw new Error("Result row missing");
    return row.props as {
      onOpenTarget?: () => void;
      onOpenFindings: () => void;
    };
  };

  it("renders the shared submitted Result target and status", () => {
    const html = renderToStaticMarkup(createElement(SidebarResultRow, props()));
    expect(html).toMatch(/<button[^>]*data-testid="sidebar-result-open"/);
    expect(html).toContain('data-testid="sidebar-result-findings"');
    expect(html).toContain('aria-label="Awaiting review"');
    expect(html).toContain("Result");
  });

  it("opens the supplied latest Result and keeps findings on their own action", () => {
    const onOpenResult = vi.fn();
    const onOpenFindings = vi.fn();
    const row = actions(props({ onOpenResult, onOpenFindings }));
    row.onOpenTarget?.();
    expect(onOpenResult).toHaveBeenCalledExactlyOnceWith("goal-result-2");
    expect(onOpenFindings).not.toHaveBeenCalled();
    row.onOpenFindings();
    expect(onOpenFindings).toHaveBeenCalledOnce();
  });

  it("omits the row when neither a Result nor a review is available", () => {
    expect(SidebarResultRow(props({ resultId: null, targetMark: null }))).toBeNull();
  });

  it("keeps a scheduled review status visible without an empty Result action", () => {
    const scheduled = props({
      resultId: null,
      targetMark: { mark: "gray", label: "Not submitted yet" },
    });
    expect(actions(scheduled).onOpenTarget).toBeUndefined();
    const html = renderToStaticMarkup(createElement(SidebarResultRow, scheduled));
    expect(html).toMatch(/<span[^>]*data-testid="sidebar-result-open"/);
    expect(html).toContain('aria-label="Not submitted yet"');
  });

  it("drops the row's pointer when there is nothing to open", () => {
    const withTarget = renderToStaticMarkup(createElement(SidebarResultRow, props()));
    expect(withTarget).not.toMatch(/data-testid="sidebar-result-row"[^>]*cursor-default/);
    const withoutTarget = renderToStaticMarkup(
      createElement(
        SidebarResultRow,
        props({ resultId: null, targetMark: { mark: "gray", label: "Not submitted yet" } }),
      ),
    );
    expect(withoutTarget).toMatch(/data-testid="sidebar-result-row"[^>]*cursor-default/);
  });

  it("gives a findings dot its own hover box and leaves a status-only dot plain", () => {
    const summary: ValidationRowSummary = {
      primary: { text: "1 open", tone: "error" },
      rows: [{ label: "BLOCKER", value: "1" }],
      notes: [],
    };
    const clickable = renderToStaticMarkup(createElement(SidebarResultRow, props({ summary })));
    expect(clickable).toMatch(/<button[^>]*data-testid="sidebar-result-findings"[^>]*iconbtn/);
    const plain = renderToStaticMarkup(createElement(SidebarResultRow, props()));
    expect(plain).toMatch(/<span[^>]*data-testid="sidebar-result-findings"/);
    expect(plain).not.toMatch(/data-testid="sidebar-result-findings"[^>]*iconbtn/);
  });
});

describe("duplicateDialogOptions", () => {
  it("describes only the copy when Reopen is not offered", () => {
    expect(duplicateDialogOptions({ reopen: false, hasAliveAgents: true })).toEqual({
      title: "Duplicate as new task?",
      description:
        "A new task will be created with the same configuration. This task and its agents will be left unchanged.",
    });
  });

  it("explains that Reopen also archives, and stops running agents", () => {
    expect(duplicateDialogOptions({ reopen: true, hasAliveAgents: false }).description).toBe(
      "Create new task copies this task's configuration and leaves this task unchanged. Reopen as new task also archives this task.",
    );
    expect(duplicateDialogOptions({ reopen: true, hasAliveAgents: true }).description).toBe(
      "Create new task copies this task's configuration and leaves this task unchanged. Reopen as new task also archives this task. Its running agents will be stopped.",
    );
  });
});

describe("retainedAttemptFor", () => {
  it("returns only the identity retained for the same source", () => {
    const retained = new Map([[sourceTaskKey("p1", "a"), "command-a"]]);
    expect(retainedAttemptFor(retained, sourceTaskKey("p1", "a"))).toBe("command-a");
    expect(retainedAttemptFor(retained, sourceTaskKey("p1", "b"))).toBeNull();
    expect(retainedAttemptFor(retained, sourceTaskKey("p2", "a"))).toBeNull();
  });
});

describe("archiveDialogOptions", () => {
  const options = (overrides: Partial<Parameters<typeof archiveDialogOptions>[0]> = {}) =>
    archiveDialogOptions({
      abandon: true,
      close: false,
      hasAliveAgents: false,
      hasExternalThreads: false,
      ...overrides,
    });

  it("is the single archive confirmation without an accepted Result to close on", () => {
    expect(options()).toEqual({
      title: "Archive task?",
      description: "The task will be archived.",
      close: null,
      cancel: "Archive task",
    });
    expect(options({ hasAliveAgents: true }).description).toBe(
      "All running agents will be stopped and the task will be archived.",
    );
  });

  it("offers Close and Cancel when both actions are rendered", () => {
    expect(options({ close: true })).toEqual({
      title: "Close or cancel task?",
      description:
        "Close completes the task: the latest accepted Result, if any, becomes final and is posted to the task's Result channels. Cancel archives it without a final Result.",
      close: "Close task",
      cancel: "Cancel task",
    });
    expect(
      options({ close: true, hasAliveAgents: true, hasExternalThreads: true }).description,
    ).toBe(
      "Close completes the task: the latest accepted Result, if any, becomes final and is posted to the task's Result channels. Replies in its threads can reopen it for a limited time. Cancel archives it without a final Result. Running agents will be stopped.",
    );
  });

  it("offers only Close when abandon is not rendered", () => {
    expect(options({ abandon: false, close: true })).toEqual({
      title: "Close task?",
      description:
        "The latest accepted Result, if any, becomes final and is posted to the task's Result channels.",
      close: "Close task",
      cancel: null,
    });
  });

  it("describes final Result delivery without promising threads on web-only tasks", () => {
    expect(closeConversationDescription(false)).toBe(
      "The latest accepted Result, if any, becomes final and is posted to the task's Result channels.",
    );
    expect(closeConversationDescription(true)).toBe(
      "The latest accepted Result, if any, becomes final and is posted to the task's Result channels. Replies in its threads can reopen it for a limited time.",
    );
    for (const external of [false, true]) {
      expect(closeConversationDescription(external)).not.toMatch(/TTL|Slack|forge|Publish/);
    }
  });
});

describe("TokenUsageTooltip", () => {
  const render = (props: Parameters<typeof TokenUsageTooltip>[0]) =>
    renderToStaticMarkup(createElement(TokenUsageTooltip, props));

  const base = {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  it("puts the reasoning effort after the model", () => {
    expect(
      render({ ...base, agentLabel: { type: "claude", model: "opus", effort: "high" } }),
    ).toContain("claude · opus · high");
  });

  it("names type and model alone when the model has no effort setting", () => {
    const markup = render({ ...base, agentLabel: { type: "claude", model: "opus" } });
    expect(markup).toContain("claude · opus");
    expect(markup).not.toContain("· ·");
  });

  it("reports compactions once there has been one", () => {
    expect(render({ ...base, compactions: 3 })).toContain("compactions");
    expect(render({ ...base, compactions: 3 })).toContain(">3<");
  });

  it("says nothing about compactions at zero", () => {
    expect(render({ ...base, compactions: 0 })).not.toContain("compactions");
    expect(render(base)).not.toContain("compactions");
  });

  it("shows cpu followed by ram after execution", () => {
    const markup = render({
      ...base,
      executionMs: 2000,
      resourceUsage: { rssBytes: 412 * 1024 ** 2, cpuPercent: 36.8 },
    });
    expect(markup).toMatch(/>execution<.*>cpu<.*>37%<.*>ram<.*>412\.0 MB</);
  });

  it("shows measured zero for both resources", () => {
    const markup = render({ ...base, resourceUsage: { rssBytes: 0, cpuPercent: 0 } });
    expect(markup).toMatch(/>cpu<.*>0%<.*>ram<.*>0 B</);
  });

  it("shows ram without a cpu reading", () => {
    const markup = render({ ...base, resourceUsage: { rssBytes: 1024 ** 3, cpuPercent: null } });
    expect(markup).toMatch(/>ram<.*>1\.0 GB</);
    expect(markup).not.toContain(">cpu<");
  });
});

describe("Agents header tooltip", () => {
  function findUsage(node: ReactNode): ReactElement | undefined {
    if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
    if (node.type === TokenUsageTooltip) return node;
    for (const child of Children.toArray(node.props.children)) {
      const found = findUsage(child);
      if (found) return found;
    }
    return undefined;
  }

  function renderBody(agents: readonly AgentResourceUsageRow[], usageTotal = 0) {
    // Render the configured body alone; the tooltip portal is closed in SSR.
    const body = findUsage(
      SidebarAgentsHeading({
        agents,
        usageTotal,
        inputTokens: usageTotal,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        executionMs: 0,
      }),
    );
    return body ? renderToStaticMarkup(body) : "";
  }

  it("adds all live samples, including those past the visible head, before rounding", () => {
    const mib = 1024 ** 2;
    const rows = [
      { hasProcess: true, resourceUsage: { rssBytes: 200 * mib, cpuPercent: 14.3 } },
      { hasProcess: false, resourceUsage: { rssBytes: 200 * mib, cpuPercent: 100 } },
      ...Array.from({ length: 10 }, () => ({ hasProcess: true, resourceUsage: null })),
      { hasProcess: true, resourceUsage: { rssBytes: 300 * mib, cpuPercent: 22.3 } },
      { hasProcess: true, resourceUsage: { rssBytes: 400 * mib, cpuPercent: null } },
    ];
    expect(renderBody(rows)).toMatch(/>cpu<.*>37%<.*>ram<.*>900\.0 MB</);
  });

  it("has no resource rows when no process has a sample", () => {
    const rows = [
      { hasProcess: true, resourceUsage: null },
      { hasProcess: false, resourceUsage: { rssBytes: 700, cpuPercent: 10 } },
    ];
    expect(renderBody(rows)).toBe("");
    const body = renderBody(rows, 1);
    expect(body).toContain("↓ input");
    expect(body).not.toMatch(/>(?:cpu|ram)</);
  });

  it("renders both tooltips without resource rows for a live agent whose slice omits the field", () => {
    const legacyRow = { hasProcess: true };
    const resourceUsage = shownResourceUsage(legacyRow);
    expect(resourceUsage).toBeNull();
    const agentBody = renderToStaticMarkup(
      createElement(TokenUsageTooltip, {
        inputTokens: 1,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        resourceUsage: resourceUsage ?? undefined,
      }),
    );
    const headerBody = renderBody([legacyRow], 1);
    for (const body of [agentBody, headerBody]) {
      expect(body).toContain("↓ input");
      expect(body).not.toMatch(/>(?:cpu|ram)</);
    }
    expect(renderBody([legacyRow])).toBe("");
  });

  it("only shows total ram when no live sample has cpu", () => {
    const body = renderBody([
      { hasProcess: false, resourceUsage: { rssBytes: 400, cpuPercent: 17 } },
      { hasProcess: true, resourceUsage: { rssBytes: 900, cpuPercent: null } },
    ]);
    expect(body).toMatch(/>ram<.*>900 B</);
    expect(body).not.toContain(">cpu<");
  });

  it("shows 0% even when the only live agent is idle", () => {
    const idle = { state: "idle", hasProcess: true, resourceUsage: { rssBytes: 0, cpuPercent: 0 } };
    expect(renderBody([idle])).toMatch(/>cpu<.*>0%<.*>ram<.*>0 B</);
  });
});

describe("resource formatting and selection", () => {
  it("gates the sample on process presence", () => {
    const resourceUsage = { rssBytes: 0, cpuPercent: 0 };
    expect(shownResourceUsage({ hasProcess: true, resourceUsage })).toBe(resourceUsage);
    expect(shownResourceUsage({ hasProcess: false, resourceUsage })).toBeNull();
    expect(shownResourceUsage({ hasProcess: true, resourceUsage: null })).toBeNull();
  });

  it("returns no total for an empty set and preserves missing cpu separately from zero", () => {
    expect(sumResourceUsage([])).toBeNull();
    expect(sumResourceUsage([null, undefined])).toBeNull();
    const ramOnly = { rssBytes: 5, cpuPercent: null };
    expect(sumResourceUsage([null, undefined, ramOnly])).toEqual(ramOnly);
    expect(sumResourceUsage([ramOnly, { rssBytes: 4, cpuPercent: 0 }])).toEqual({
      rssBytes: 9,
      cpuPercent: 0,
    });
  });

  it("rounds cpu to an integer without capping it at one core", () => {
    expect(formatCpuPercent(0)).toBe("0%");
    expect(formatCpuPercent(36.5)).toBe("37%");
    expect(formatCpuPercent(123.8)).toBe("124%");
  });

  it("starts the one-decimal GB tier at 1024 MB", () => {
    const mib = 1024 ** 2;
    expect(formatBytes(1023 * mib)).toBe("1023.0 MB");
    expect(formatBytes(1024 * mib)).toBe("1.0 GB");
    expect(formatBytes(1434 * mib)).toBe("1.4 GB");
  });
});

describe("agentSlotWaitText", () => {
  const waiting = { runtimeId: "runtime", runtimeName: "Old name" } as const;

  it("names the runtime from the live slot read over the agent projection", () => {
    const usage = { inUse: 3, limit: 3, name: "Renamed" };
    expect(agentSlotWaitText({ ...waiting, reason: "capacity" }, usage)).toBe(
      "Waiting for a free agent slot on Renamed (3/3 in use)",
    );
    expect(agentSlotWaitText({ ...waiting, reason: "limit_too_small" }, usage)).toBe(
      "Fork needs 2 agent slots on Renamed (limit 1)",
    );
  });

  it("uses the projected name until the slot read lands", () => {
    expect(agentSlotWaitText({ ...waiting, reason: "capacity" }, undefined)).toBe(
      "Waiting for a free agent slot on Old name",
    );
  });
});

describe("agentTooltipHasBody", () => {
  it("counts a sample on its own as a body", () => {
    expect(agentTooltipHasBody({ hasResourceUsage: true })).toBe(true);
  });

  /** An agent that compacted before its first usage frame landed. */
  it("counts a compaction on its own as a body", () => {
    expect(
      agentTooltipHasBody({
        usageTotal: 0,
        subagentRuns: 0,
        executionMs: 0,
        compactions: 1,
      }),
    ).toBe(true);
  });

  it("stays empty when nothing has happened", () => {
    expect(
      agentTooltipHasBody({
        usageTotal: 0,
        subagentRuns: 0,
        executionMs: 0,
        compactions: 0,
      }),
    ).toBe(false);
    expect(agentTooltipHasBody({})).toBe(false);
  });
});

describe("partitionArtifacts", () => {
  const artifact = (over: Partial<SidebarArtifact> & Pick<SidebarArtifact, "id" | "type">) => ({
    title: over.id,
    prNumber: null,
    prUrl: null,
    refData: {},
    seq: 1,
    agentId: 1,
    createdAt: new Date("2026-09-17T10:00:00Z"),
    ...over,
  });

  it("lists a diff and an HTML snippet under Files, beside the plain files", () => {
    // One Files section, not a fourth one-row section next to it.
    const partitioned = partitionArtifacts([
      artifact({ id: "a-diff", type: "diff" }),
      artifact({ id: "a-file", type: "file" }),
      artifact({ id: "a-markdown", type: "markdown" }),
      artifact({ id: "a-text", type: "text" }),
      artifact({ id: "a-pdf", type: "pdf" }),
      artifact({ id: "a-video", type: "video" }),
      artifact({ id: "a-audio", type: "audio" }),
      artifact({ id: "a-shot", type: "screenshot" }),
      artifact({ id: "a-snippet", type: "html-snippet" }),
    ]);
    expect(partitioned.files.map((a) => a.id)).toEqual([
      "a-diff",
      "a-file",
      "a-markdown",
      "a-text",
      "a-pdf",
      "a-video",
      "a-audio",
      "a-snippet",
    ]);
    expect(partitioned.screenshots.map((a) => a.id)).toEqual(["a-shot"]);
    expect(partitioned).not.toHaveProperty("snippets");
  });

  it("omits memory artifacts from the sidebar partition", () => {
    const partitioned = partitionArtifacts([
      artifact({ id: "memory-new", type: "memory-created" }),
      artifact({ id: "memory-edit", type: "memory-updated" }),
      artifact({ id: "memory-delete", type: "memory-deleted" }),
    ]);
    expect(partitioned).not.toHaveProperty("memories");
    expect(partitioned.files).toEqual([]);
    expect(partitioned.childTasks).toEqual([]);
  });

  it("hides withdrawn commits before the sha dedupe picks a row", () => {
    const commit = (id: string, sha: string, withdrawn: boolean) =>
      artifact({
        id,
        type: "commit",
        refData: { sha, branch: "b", message: "m", ...(withdrawn ? { rewriteRetired: true } : {}) },
      });
    const visible = visibleSidebarArtifacts([
      // An amend: the pre-amend commit is withdrawn, the amended one is live.
      commit("pre-amend", "aaa", true),
      commit("amended", "bbb", false),
      // A withdrawn row ahead of a live row for the same sha.
      commit("dup-withdrawn", "ccc", true),
      commit("dup-live", "ccc", false),
      commit("dup-live-again", "ccc", false),
    ]);
    expect(visible.map((a) => a.id)).toEqual(["amended", "dup-live"]);
    expect(partitionArtifacts(visible).git.commits.map((a) => a.id)).toEqual([
      "amended",
      "dup-live",
    ]);
  });

  it("keeps a diff out of the git, memory and child-task sections", () => {
    const partitioned = partitionArtifacts([artifact({ id: "a-diff", type: "diff" })]);
    expect(partitioned.git).toEqual({ pr: null, branch: null, commits: [] });
    expect(partitioned).not.toHaveProperty("memories");
    expect(partitioned.childTasks).toEqual([]);
  });
});

describe("isTaskRightSidebarAvailable", () => {
  const at = (phase: string) => ({ taskState: { phase } });

  it("stays unmounted for a setup task whose slices have not landed", () => {
    expect(isTaskRightSidebarAvailable(true, at("setup"), null)).toBe(false);
  });

  it("trusts the snapshot phase over retained slice data", () => {
    expect(isTaskRightSidebarAvailable(true, at("setup"), at("executing"))).toBe(false);
    expect(isTaskRightSidebarAvailable(true, at("executing"), at("setup"))).toBe(true);
  });

  it("mounts while the phase is still unknown, so the skeletons show", () => {
    expect(isTaskRightSidebarAvailable(true, undefined, null)).toBe(true);
  });

  it("falls back to the slice data phase when there is no snapshot", () => {
    expect(isTaskRightSidebarAvailable(true, null, at("setup"))).toBe(false);
  });

  it("never mounts off a task route", () => {
    expect(isTaskRightSidebarAvailable(false, at("executing"), at("executing"))).toBe(false);
  });
});

describe("taskReviewAvailable", () => {
  const COORDINATOR = 1;
  const WORKER = 2;
  const dirtyEvent = (agentId: number): UiEventWire => ({
    id: `worktree-${String(agentId)}`,
    taskId: "task-1",
    agentId,
    source: "runtime",
    eventType: "WorktreeChanged",
    payload: {
      type: "WorktreeChanged",
      agentId: String(agentId),
      dirty: true,
      changedFiles: [{ path: "src/a.ts", kind: "modified" }],
      uncommittedOnly: true,
    },
    createdAt: "2026-08-11T10:00:00.000Z",
  });
  const coordinatorChanges = (events: UiEventWire[]) =>
    latestWorktreeChangedFromUiEvents(events, COORDINATOR);

  it("opens Task when the coordinator is ahead or its worktree is dirty", () => {
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: { ahead: 2 },
        coordinatorChanges: null,
        hasCommits: false,
      }),
    ).toBe(true);
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: { ahead: 0 },
        coordinatorChanges: coordinatorChanges([dirtyEvent(COORDINATOR)]),
        hasCommits: false,
      }),
    ).toBe(true);
  });

  it("opens Task for a merged or stopped task that has commits, clean and not ahead", () => {
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: { ahead: 0 },
        coordinatorChanges: null,
        hasCommits: true,
      }),
    ).toBe(true);
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: null,
        coordinatorChanges: null,
        hasCommits: true,
      }),
    ).toBe(true);
    expect(
      taskReviewAvailable({
        coordinatorAgentId: null,
        branchStatus: null,
        coordinatorChanges: null,
        hasCommits: true,
      }),
    ).toBe(false);
  });

  it("stays closed for a clean task, a worker-only change or no coordinator", () => {
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: { ahead: 0 },
        coordinatorChanges: null,
        hasCommits: false,
      }),
    ).toBe(false);
    expect(
      taskReviewAvailable({
        coordinatorAgentId: COORDINATOR,
        branchStatus: null,
        coordinatorChanges: coordinatorChanges([dirtyEvent(WORKER)]),
        hasCommits: false,
      }),
    ).toBe(false);
    expect(
      taskReviewAvailable({
        coordinatorAgentId: null,
        branchStatus: { ahead: 3 },
        coordinatorChanges: coordinatorChanges([dirtyEvent(COORDINATOR)]),
        hasCommits: false,
      }),
    ).toBe(false);
  });
});

describe("SidebarWorkflowRuntimeSection", () => {
  const render = (data: SidebarWorkflowRuntimeData | null) =>
    renderToStaticMarkup(
      createElement(SidebarWorkflowRuntimeSection, {
        data,
        runtimeUsage: undefined,
        goalWorkflowSelect: null,
      }),
    );
  const skeletonBars = (html: string) => html.split('data-slot="skeleton"').length - 1;

  it("draws both values as skeleton bars while the task data is pending", () => {
    const html = render(null);

    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="right-sidebar-workflow-loading"');
    expect(skeletonBars(html)).toBe(2);
    expect(html).not.toContain("No workflow");
    expect(html).not.toContain("tone-error");
  });

  it("reports No workflow once the loaded task truly has none", () => {
    const html = render({ task: { workflowId: null }, workflow: null, runtime: null });

    expect(html).toContain("No workflow");
    expect(html).toContain("—");
    expect(skeletonBars(html)).toBe(0);
  });

  it("names the loaded workflow and runtime", () => {
    const html = render({
      task: { workflowId: "wf-1" },
      workflow: { name: "Standard", deletedAt: null },
      runtime: { name: "box-1", connected: true, status: "connected" },
    });

    expect(html).toContain("Standard");
    expect(html).toContain("box-1");
    expect(html).not.toContain("No workflow");
    expect(skeletonBars(html)).toBe(0);
  });

  it("lays labels on one grid row and centres both values on the next", () => {
    const html = render({
      task: { workflowId: "wf-1" },
      workflow: { name: "Standard", deletedAt: null },
      runtime: { name: "box-1", connected: true, status: "connected" },
    });
    const grid = /<div class="([^"]*)">\s*<h3/.exec(html)?.[1] ?? "";
    expect(grid.split(" ")).toEqual(expect.arrayContaining(["grid", "items-center"]));
    const order = [
      ">Workflow</h3>",
      ">Runtime</h3>",
      'data-testid="right-sidebar-workflow-value"',
      'data-testid="right-sidebar-runtime-value"',
    ].map((marker) => html.indexOf(marker));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("draws the runtime as dot + name, the dot naming idle apart from offline", () => {
    const render_ = (status: "idle" | "disconnected") =>
      render({
        task: { workflowId: "wf-1" },
        workflow: { name: "Standard", deletedAt: null },
        runtime: { name: "box-1", connected: false, status },
      });
    const idle = render_("idle");
    expect(idle).toContain('aria-label="Idle"');
    expect(render_("disconnected")).toContain('aria-label="Offline"');
    // The name keeps content ink whatever the status; the dot carries it.
    expect(idle).toMatch(/text-t1"[^>]*data-testid="sidebar-runtime-usage-trigger"/);
    expect(idle).not.toContain("text-t3");
    expect(idle).toMatch(/data-testid="right-sidebar-runtime-value"/);
    expect(idle).toContain('class="min-w-0 max-w-32 text-right"');
  });
});

describe("ArtifactRow labels", () => {
  const taskArtifact: SidebarArtifact = {
    id: "t-1",
    type: "task",
    title: "Port the parser",
    prNumber: null,
    prUrl: null,
    refData: { child_task_id: "c-1" },
    seq: 1,
    agentId: 1,
    createdAt: new Date("2026-09-17T10:00:00Z"),
  };
  it("prefixes a local subtask with #N and names the row with type, id and title", () => {
    const html = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: taskArtifact,
        onSelect: vi.fn(),
        gitProvider: null,
        repoUrl: null,
        id: 12,
        cancelled: true,
      }),
    );
    expect(html).toContain('aria-label="Task #12: Port the parser (cancelled)"');
    expect(html).toContain(
      '<span class="shrink-0 font-mono text-12 text-t3">#12<span class="sr-only">: </span></span>',
    );
    expect(html).not.toContain('class="shrink-0 opacity-60"');
  });

  it("draws no id for a subtask without a local number", () => {
    const html = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: taskArtifact,
        onSelect: vi.fn(),
        gitProvider: null,
        repoUrl: null,
      }),
    );
    expect(html).toContain('aria-label="Task: Port the parser"');
    expect(html).not.toContain("font-mono text-12 text-t3");
  });

  it("leaves a task row that names no task it can open static", () => {
    const unavailable: Record<string, string>[] = [
      { child_admission_id: "a-1" },
      { target_task_id: "t-2" },
    ];
    for (const refData of unavailable) {
      const html = renderToStaticMarkup(
        createElement(ArtifactRow, {
          artifact: { ...taskArtifact, title: "Linked task unavailable", refData },
          onSelect: vi.fn(),
          gitProvider: null,
          repoUrl: null,
        }),
      );
      expect(html).not.toContain("<button");
      expect(html).toContain("Linked task unavailable");
    }
  });

  it("reads a static row's type and cancellation as screen-reader text", () => {
    const html = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: { ...taskArtifact, id: "b-1", type: "branch-pushed", title: "unc/x/coordinator" },
        onSelect: vi.fn(),
        gitProvider: null,
        repoUrl: null,
      }),
    );
    const text = html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "");
    expect(text).toBe("Branch: unc/x/coordinator");
    const pr = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: { ...taskArtifact, id: "p-1", type: "pr", title: "Fix", prNumber: 7 },
        onSelect: vi.fn(),
        gitProvider: null,
        repoUrl: null,
      }),
    );
    expect(pr.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "")).toContain("PR #7: Fix");
  });
});

describe("historical branch row", () => {
  const branch: SidebarArtifact = {
    id: "b-1",
    type: "branch-pushed",
    title: "fix/retry+metrics",
    prNumber: null,
    prUrl: null,
    refData: { branch: "fix/retry+metrics", sha: "a".repeat(40) },
    seq: 1,
    agentId: 1,
    createdAt: new Date("2026-09-17T10:00:00Z"),
  };
  const render = (owner: { projectId: string; taskId: string } | null) =>
    renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: branch,
        onSelect: vi.fn(),
        gitProvider: "github",
        repoUrl: "https://github.com/acme/api",
        historicalBranchOwner: owner,
      }),
    );

  it("never builds a branch link from the current project's repository", () => {
    const html = render(null);
    expect(html).not.toContain("<a");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("github.com");
    expect(html.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, "")).toBe(
      "Branch: fix/retry+metrics",
    );
  });

  it("opens through the verified resolver, keyed by its task and artifact", () => {
    branchOpen.calls.length = 0;
    branchOpen.pending = false;
    const html = render({ projectId: "p", taskId: "t" });
    expect(branchOpen.calls).toEqual([
      { item: { taskId: "t", artifactId: "b-1" }, projectId: "p" },
    ]);
    expect(html).toContain('<button type="button"');
    expect(html).toContain('aria-label="Branch: fix/retry+metrics"');
    expect(html).toContain('data-testid="sidebar-historical-branch"');
    expect(html).toContain("sb-row text-t1 cursor-pointer text-left");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("aria-busy");
    expect(html).not.toContain("animate-spin");
  });

  it("keeps local commit buttons when a conflict leaves only commit history", () => {
    const commit: SidebarArtifact = { ...branch, type: "commit", id: "stored", title: "Fix" };
    const git = partitionArtifacts([commit]).git;
    expect(taskSidebarGitSection({ hasCodeRepo: false, git })).toMatchObject({ kind: "history" });
    expect(
      taskSidebarGitSection({ hasCodeRepo: false, git: partitionArtifacts([]).git }),
    ).toBeNull();
    const html = renderToStaticMarkup(
      createElement(SidebarCommitRows, {
        commits: git.commits,
        expanded: false,
        onToggle: vi.fn(),
        onSelect: vi.fn(),
        onCommitClick: vi.fn(),
      }),
    );
    expect(html).toContain("<button");
    expect(html).toContain('data-artifact-id="stored"');
    expect(html).not.toContain("href=");
  });

  it("keeps PR and branch history after the last remote retires", () => {
    const older = { ...branch, id: "b-0", createdAt: new Date("2026-09-16T10:00:00Z") };
    const pr: SidebarArtifact = { ...branch, id: "p-1", type: "pr", title: "Fix", prNumber: 7 };
    const withBranch = partitionArtifacts([branch, older]).git;
    const withPr = partitionArtifacts([pr, branch, older]).git;
    expect(withPr).toMatchObject({ pr, branch });
    const onlyPr = partitionArtifacts([pr]).git;
    expect(taskSidebarGitSection({ hasCodeRepo: true, git: withBranch })).toEqual({
      kind: "full",
    });
    expect(taskSidebarGitSection({ hasCodeRepo: true, git: onlyPr })).toEqual({ kind: "full" });
    expect(taskSidebarGitSection({ hasCodeRepo: false, git: withBranch })).toEqual({
      kind: "history",
      pr: null,
      branch,
    });
    expect(taskSidebarGitSection({ hasCodeRepo: false, git: withPr })).toEqual({
      kind: "history",
      pr,
      branch,
    });
    expect(taskSidebarGitSection({ hasCodeRepo: false, git: onlyPr })).toEqual({
      kind: "history",
      pr,
      branch: null,
    });
  });

  it("shows the open as busy, with a spinner in the icon slot, while it verifies", () => {
    branchOpen.pending = true;
    const html = render({ projectId: "p", taskId: "t" });
    branchOpen.pending = false;
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("animate-spin");
    expect(html).toContain("fix/retry+metrics");
  });
});

describe("PR artifact status accessibility", () => {
  it.each([
    ["failure", "CI / merge issues"],
    ["running", "CI in progress"],
    ["success", "All checks passing"],
  ])("names the %s CI dot", (status, label) => {
    const refData = { ci_tray_tests: status, ci_tray_tests_err: "tray-tests" };
    const prStatus = derivePrStatus(refData, undefined);
    const html = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: {
          id: "pr-1",
          type: "pr",
          title: "Serving window",
          prNumber: 1,
          prUrl: "https://gitlab.example.test/fixture/repository/-/merge_requests/1",
          refData,
        },
        onSelect: vi.fn(),
        gitProvider: "gitlab",
        repoUrl: "https://gitlab.example.test/fixture/repository",
        prStatus,
      }),
    );
    const images = [...html.matchAll(/<span\b([^>]*)>/g)]
      .map((match) => match[1] ?? "")
      .filter((attributes) => attributes.includes('role="img"'))
      .map((attributes) => ({
        label: /aria-label="([^"]*)"/.exec(attributes)?.[1],
        hidden: attributes.includes('aria-hidden="true"'),
      }));
    expect(images).toEqual([{ label, hidden: false }]);
    if (status === "failure") expect(prStatus?.errorLines).toEqual(["tray-tests"]);
  });
});

describe("PR row CI progress", () => {
  const MR_URL = "https://gitlab.example.test/fixture/repository/-/merge_requests/1";
  const REPO = "https://gitlab.example.test/fixture/repository";
  const runningRefData: ArtifactRefData = {
    headSha: "abcdef0123456789",
    ci_lint: "success",
    ci_test: "running",
    ciRun: {
      pipelineId: 700,
      jobs: {
        lint: {
          id: 1,
          name: "lint",
          status: "success",
          startedAt: "2026-10-18T08:00:00Z",
          finishedAt: "2026-10-18T08:00:38Z",
        },
        test: { id: 2, name: "test", status: "running", startedAt: "2026-10-18T08:00:10Z" },
        e2e: { id: 3, name: "e2e", status: "queued" },
      },
    },
  };

  function renderRow(
    refData: ArtifactRefData,
    gitProvider: "gitlab" | "github" = "gitlab",
    prEvent?: "merged" | "closed",
    forgeRepoId?: string | null,
    repoUrl = REPO,
    prUrl = MR_URL,
  ) {
    return renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: { id: "pr-1", type: "pr", title: "CI", prNumber: 1, prUrl, refData },
        onSelect: vi.fn(),
        gitProvider,
        repoUrl,
        forgeRepoId,
        prStatus: derivePrStatus(refData, prEvent),
        ciProgress: prEvent ? null : deriveCiProgress(refData),
      }),
    );
  }

  it("links legacy GitHub PRs and checks through the effective HTTPS endpoint", () => {
    const pr = "https://github.com/acme/platform/pull/1";
    const html = renderRow(
      { headSha: "abc123", ci_test: "success" },
      "github",
      undefined,
      null,
      "http://github.com/acme/platform.git",
      pr,
    );
    expect(html).toContain(`href="${pr}"`);
    expect(html).toContain('href="https://github.com/acme/platform/commit/abc123/checks"');
  });

  it("preserves an explicit HTTP port for GitLab PRs and CI", () => {
    const saved = "http://gitlab.example.test:80/fixture/repository.git";
    const base = "https://gitlab.example.test:80/fixture/repository";
    const pr = base + "/-/merge_requests/1";
    const witness = (host: string) => ({
      ...runningRefData,
      repository: { provider: "gitlab", host, forgeRepoId: "7" },
    });
    const logical = witness("gitlab.example.test");
    const effective = witness("gitlab.example.test:80");
    for (const html of [
      renderRow(logical, "gitlab", undefined, null, saved, pr),
      renderRow(effective, "gitlab", undefined, null, saved, pr),
      renderRow(effective, "gitlab", undefined, "7", base, pr),
    ]) {
      expect(html).toContain(`href="${pr}"`);
      expect(html).toContain(`href="${base}/-/pipelines/700"`);
      expect(html).toContain("pr-ci-status-line");
    }
    for (const history of [
      renderRow(logical, "gitlab", undefined, null, saved, MR_URL),
      renderRow(logical, "gitlab", undefined, "7", saved, pr),
      renderRow(logical, "gitlab", undefined, "7", base, pr),
      renderRow(effective, "gitlab", undefined, "8", base, pr),
      renderRow(witness("gitlab.example.test:81"), "gitlab", undefined, null, saved, pr),
    ]) {
      expect(history).not.toMatch(/href=|pr-ci-dot|pr-ci-status-line|data-status=/);
    }
  });

  it("keeps legacy CI inert after a repository or provider change", () => {
    for (const history of [
      renderRow(runningRefData, "gitlab", undefined, null, REPO + "-replacement"),
      renderRow(runningRefData, "github", undefined, null),
      renderRow({ ...runningRefData, repository: { provider: "github" } }),
      renderRow({ ...runningRefData, repository: { provider: "gitlab", host: "other.test" } }),
    ]) {
      expect(history).toContain("CI");
      expect(history).not.toMatch(/href=|pr-ci-dot|pr-ci-status-line|data-status=/);
    }
  });

  it("links verified GitHub PR and checks despite path capitalization", () => {
    const refData = {
      headSha: "abc123",
      ci_test: "success",
      repository: { provider: "github", host: "github.com", forgeRepoId: "7" },
    };
    const prUrl = "https://github.com/Acme/Widget/pull/42";
    const html = renderToStaticMarkup(
      createElement(ArtifactRow, {
        artifact: { id: "pr", type: "pr", title: "PR", prNumber: 42, prUrl, refData },
        onSelect: vi.fn(),
        gitProvider: "github",
        repoUrl: "https://github.com/acme/widget",
        forgeRepoId: "7",
        prStatus: derivePrStatus(refData, undefined),
      }),
    );
    expect(html).toContain(`href="${prUrl}"`);
    expect(html).toContain('href="https://github.com/acme/widget/commit/abc123/checks"');
  });
  it("keeps both anchors inert without the task repository witness", () => {
    const ref = {
      ...runningRefData,
      repository: { provider: "gitlab", host: "gitlab.example.test", forgeRepoId: "7" },
    };
    for (const history of [
      renderRow(runningRefData, "gitlab", undefined, "7"),
      renderRow(ref, "gitlab", undefined, "8"),
      renderRow({ ci_test: "failure" }, "gitlab", undefined, "7"),
    ]) {
      expect(history).toContain("CI");
      expect(history).not.toMatch(/href=|pr-ci-dot|pr-ci-status-line|data-status=/);
    }
    const html = renderRow(ref, "gitlab", undefined, "7");
    expect(html).toContain(MR_URL);
    expect(html).toContain(REPO + "/-/pipelines/700");
  });
  it("links the dot to the pipeline beside the row's PR link and draws the status line", () => {
    const html = renderRow(runningRefData);
    const rowStart = html.indexOf(`<a href="${MR_URL}"`);
    const rowEnd = html.indexOf("</a>", rowStart);
    const dot = html.indexOf('data-testid="pr-ci-dot"');
    expect(rowStart).toBeGreaterThanOrEqual(0);
    expect(dot).toBeGreaterThan(rowEnd);
    expect([...html.matchAll(/data-slot="tooltip-trigger"/g)]).toHaveLength(1);
    const trigger = html.indexOf('data-slot="tooltip-trigger"');
    expect(trigger).toBeLessThan(rowStart);
    expect(html.slice(rowStart, rowEnd)).not.toContain("pr-ci-dot");
    expect(html).toMatch(
      /<a href="https:\/\/gitlab\.example\.test\/fixture\/repository\/-\/pipelines\/700"[^>]*data-testid="pr-ci-dot"/,
    );
    expect(html).toContain('data-testid="pr-ci-status-line"');
    expect(html).toMatch(/data-testid="pr-ci-status-line"[^>]*class="[^"]*inset-x-2.5/);
    expect([...html.matchAll(/data-status="(\w+)"/g)].map((m) => m[1])).toEqual([
      "success",
      "running",
      "queued",
    ]);
  });

  it("shows the PR number as the row id and names the actionable link, not the CI dot", () => {
    const html = renderRow(runningRefData);
    const rowStart = html.indexOf(`<a href="${MR_URL}"`);
    const row = html.slice(rowStart, html.indexOf("</a>", rowStart));
    expect(row).toContain('aria-label="PR #1: CI"');
    expect(row).toMatch(
      /<span class="shrink-0 font-mono text-12 text-t3">#1<span class="sr-only">: <\/span><\/span><span class="truncate">CI<\/span>/,
    );
    // The type word is screen-reader text only: the icon and the section say it.
    expect(row.replace('<span class="sr-only">PR </span>', "")).not.toContain(">PR");
    expect(html).not.toMatch(/data-testid="pr-ci-dot"[^>]*aria-label="PR #1: CI"/);
  });

  it("a scalar gitlab-scope job cannot override build failure or mask handoff", () => {
    const data = {
      headSha: "abc",
      repository: { provider: "gitlab" },
      [ciCheckKey("gitlab-scope")]: "success",
      ci_build: "failure",
      ci_build_err: "build",
    };
    expect(derivePrStatus(data, undefined)).toMatchObject({ mark: "red", errorLines: ["build"] });
    const handoff = { headSha: "abc", stage: "preparing" as const };
    expect(prCiHandoff(handoff, data)).toEqual(handoff);
    const scoped = { ...data, gitlabCiScope: { status: "success", failures: [] } };
    expect(derivePrStatus(scoped, undefined)?.mark).toBe("green");
    expect(prCiHandoff(handoff, scoped)).toBeNull();
  });
  it("keeps the PR dot pulsing with the handoff sentence while the failure reaches the coordinator", () => {
    const failedRefData: ArtifactRefData = {
      ...runningRefData,
      ci_test: "failure",
      ci_test_err: "test",
      ciRun: {
        pipelineId: 700,
        jobs: {
          lint: { id: 1, name: "lint", status: "success" },
          test: { id: 2, name: "test", status: "failure" },
        },
      },
    };
    const render = (
      handoff: { headSha: string; stage: "preparing" | "sending" } | null,
      data: ArtifactRefData = failedRefData,
    ) =>
      renderToStaticMarkup(
        createElement(ArtifactRow, {
          artifact: {
            id: "pr-1",
            type: "pr",
            title: "CI",
            prNumber: 1,
            prUrl: MR_URL,
            refData: data,
          },
          onSelect: vi.fn(),
          gitProvider: "gitlab",
          repoUrl: REPO,
          prStatus: derivePrStatus(data, undefined),
          ciProgress: deriveCiProgress(data),
          ciHandoff: prCiHandoff(handoff, data),
        }),
      );
    const dotLabel = (html: string) =>
      /data-testid="pr-ci-dot"[\s\S]*?aria-label="([^"]*)"/.exec(html)?.[1];
    const dotClass = (html: string) =>
      /data-testid="pr-ci-dot"[\s\S]*?role="img"[^>]*class="([^"]*)"|data-testid="pr-ci-dot"[\s\S]*?class="([^"]*)"[^>]*role="img"/.exec(
        html,
      );

    const rearmed = render(
      { headSha: "ABCDEF0123456789", stage: "preparing" },
      {
        headSha: "ABCDEF0123456789",
        repository: { provider: "gitlab" },
        ci_old: "running",
        gitlabCiScope: {
          status: "failure",
          failures: [{ name: "invalid-config", error: "invalid-config" }],
        },
      },
    );
    expect(dotLabel(rearmed)).toBe("Preparing CI failure for the coordinator");
    expect(dotClass(rearmed)?.slice(1).join(" ")).toContain("pulse-soft");
    for (const [stage, sentence] of [
      ["preparing", "Preparing CI failure for the coordinator"],
      ["sending", "Sending CI failure to the coordinator"],
    ] as const) {
      // The task's handoff names the row's head, whatever its case.
      expect(
        prCiHandoff(
          { headSha: "ABCDEF0123456789", stage },
          {
            ...failedRefData,
            repository: { provider: "gitlab" },
            gitlabCiScope: { status: "success", failures: [] },
          },
        ),
      ).toBeNull();
      const html = render({ headSha: "ABCDEF0123456789", stage });
      expect(dotLabel(html)).toBe(sentence);
      expect(dotClass(html)?.slice(1).join(" ")).toContain("pulse-soft");
      expect(html).toMatch(/data-testid="pr-ci-status-line"[^>]*class="[^"]*pulse-soft/);
      const tooltip = renderToStaticMarkup(
        createElement(PrArtifactTooltip, {
          label: "PR #1: CI",
          status: derivePrStatus(failedRefData, undefined),
          progress: deriveCiProgress(failedRefData),
          ciTitle: "Pipeline #700",
          handoff: sentence,
        }),
      );
      expect(tooltip).toContain(`data-testid="pr-ci-handoff">${sentence}<`);
      expect(tooltip).not.toContain("Pipeline #700");
      expect(tooltip).toContain(">test<");
    }

    for (const html of [render(null), render({ headSha: "f".repeat(40), stage: "sending" })]) {
      expect(dotLabel(html)).toBe("CI / merge issues");
      expect(dotClass(html)?.slice(1).join(" ")).not.toContain("pulse-soft");
      expect(html).not.toContain("pr-ci-status-line");
    }
  });

  it("puts the full PR name before one divider and the complete CI body", () => {
    const status = derivePrStatus(runningRefData, undefined);
    if (!status) throw new Error("no status");
    const html = renderToStaticMarkup(
      createElement(PrArtifactTooltip, {
        label: "PR #1: Full pull request title",
        status: { ...status, errorLines: ["test: failed"] },
        progress: deriveCiProgress(runningRefData),
        ciTitle: "Pipeline #700",
      }),
    );
    expect(html.indexOf("PR #1: Full pull request title")).toBeLessThan(html.indexOf("border-t"));
    expect(html.indexOf("border-t")).toBeLessThan(html.indexOf("Pipeline #700"));
    expect([...html.matchAll(/border-t/g)]).toHaveLength(1);
    expect(html).toContain("test: failed");
    expect(html).toContain("queued");
  });

  it("shows conflict and diagnostic details without repeating CI job names", () => {
    const progress = deriveCiProgress(runningRefData);
    if (!progress) throw new Error("no progress");
    const html = renderToStaticMarkup(
      createElement(CiProgressTooltip, {
        progress,
        title: "Pipeline",
        errorLines: [
          "Conflict with main\nlint\ntest",
          "lint",
          "test: timeout",
          "Conflict with main",
        ],
      }),
    );
    expect(html.match(/>lint</g)).toHaveLength(1);
    expect(html.match(/>test</g)).toHaveLength(1);
    expect(html.match(/Conflict with main/g)).toHaveLength(1);
    expect(html).toContain("test: timeout");
    expect(html).not.toContain("main\nlint");
  });

  it("shows status and error fallbacks, and omits the divider without status", () => {
    for (const event of ["merged", "closed"] as const) {
      const status = derivePrStatus(runningRefData, event);
      if (!status) throw new Error("no status");
      const html = renderToStaticMarkup(
        createElement(PrArtifactTooltip, {
          label: "PR #1: CI",
          status,
          progress: null,
          ciTitle: "Pipeline",
        }),
      );
      expect(html).toContain(status.label);
      expect([...html.matchAll(/border-t/g)]).toHaveLength(1);
      expect(html).not.toContain("Pipeline");
    }
    const runningStatus = derivePrStatus(runningRefData, undefined);
    if (!runningStatus) throw new Error("no status");
    const status = { ...runningStatus, errorLines: ["merge conflict"] };
    expect(
      renderToStaticMarkup(
        createElement(PrArtifactTooltip, {
          label: "PR #1: CI",
          status,
          ciTitle: "Pipeline",
        }),
      ),
    ).toContain("merge conflict");
    const titleOnly = renderToStaticMarkup(
      createElement(PrArtifactTooltip, {
        label: "PR #1: CI",
        ciTitle: "Pipeline",
      }),
    );
    expect(titleOnly).toContain("PR #1: CI");
    expect(titleOnly).not.toContain("border-t");
  });

  it("drops the status line once CI settles and for a merged PR", () => {
    const settled: ArtifactRefData = { ...runningRefData, ci_test: "success" };
    expect(renderRow(settled)).not.toContain("pr-ci-status-line");
    expect(renderRow(runningRefData, "gitlab", "merged")).not.toContain("pr-ci-status-line");
  });

  it("points a GitHub dot at the head commit's checks page", () => {
    expect(ciRunHref("github", "https://github.com/o/r.git", { headSha: "abc123" })).toBe(
      "https://github.com/o/r/commit/abc123/checks",
    );
    expect(ciRunHref("gitlab", REPO, { headSha: "abc123" })).toBeNull();
  });

  it("lists every job with its status, duration and an elapsed title", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-18T08:03:12Z"));
    try {
      const progress = deriveCiProgress({
        ...runningRefData,
        ciRun: {
          pipelineId: 700,
          jobs: {
            ...(runningRefData.ciRun as { jobs: Record<string, ArtifactRefData> }).jobs,
            unit: {
              id: 4,
              name: "unit",
              status: "failure",
              startedAt: "2026-10-18T08:00:00Z",
              finishedAt: "2026-10-18T08:01:55Z",
            },
          },
        },
      });
      if (!progress) throw new Error("no progress");
      const html = renderToStaticMarkup(
        createElement(CiProgressTooltip, {
          progress,
          title: "Pipeline #700",
          errorLines: ["unit: 2 failed"],
        }),
      );
      expect(html).toContain("Pipeline #700");
      expect(html).toContain("3m 12s");
      expect(html).toContain("1 passed · 1 failed · 1 running · 1 queued");
      const cells = [
        ...html.matchAll(/<span class="(truncate[^"]*|text-right[^"]*)">([^<]*)</g),
      ].map((m) => m[2]);
      expect(cells).toEqual(["lint", "38s", "unit", "1m 55s", "test", "3m 2s", "e2e", "queued"]);
      expect(html).toMatch(/text-tone-error">unit</);
      expect(html).toContain("unit: 2 failed");
      expect(html).not.toContain("border-t");
    } finally {
      vi.useRealTimers();
    }
  });
});

vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({ actionsConfirmed: true }),
}));
vi.mock("@/hooks/use-task-command", () => ({
  useTaskCommand: () => ({ pending: false, entries: [], discard: vi.fn(), enqueue: vi.fn() }),
}));

import { LocalCommandRows } from "@/components/local-command-rows";

it("keeps Close pending feedback in the Archive dialog, not a detached transcript chip", () => {
  const html = renderToStaticMarkup(
    createElement(LocalCommandRows, {
      projectId: "project",
      taskId: "task",
      onDiscard: vi.fn(),
      entries: [
        {
          commandId: "close",
          userId: "user",
          authGeneration: 1,
          kind: "closeConversation",
          ownerRef: "close-conversation:task",
          payload: {},
          requestHash: "hash",
          createdAt: 0,
          state: "sending",
          attempts: 1,
          outcome: null,
          error: null,
          surface: "result",
          label: "Closing task…",
        },
      ],
    }),
  );
  expect(html).toBe("");
});

it("shows the goal Plan row exactly when a current Plan exists", () => {
  expect(goalPlanRowPolicy({ planId: "goal-plan" })).toBe(true);
  expect(goalPlanRowPolicy({ planId: null })).toBe(false);
});

describe("sidebar task progress", () => {
  it.each(["goal", "collab"] as const)("shows the reported progress for %s tasks", (kind) => {
    const html = renderToStaticMarkup(
      createElement(SidebarTaskProgress, {
        kind,
        progressPct: 42,
        progressNote: "Halfway through the child tasks",
      }),
    );
    expect(html).toContain(`data-testid="${kind}-progress"`);
    expect(html).toContain(">Progress</h3>");
    expect(html).toContain(">42%</span>");
    expect(html).toContain('style="width:42%"');
    expect(html).not.toContain("Halfway through the child tasks");
  });

  it("renders zero as reported, but omits unreported collab progress", () => {
    const render = (progressPct: number | null) =>
      renderToStaticMarkup(
        createElement(SidebarTaskProgress, { kind: "collab", progressPct, progressNote: null }),
      );
    expect(render(0)).toContain(">0%</span>");
    expect(render(null)).toBe("");
  });

  it("keeps the goal empty state when no progress has been reported", () => {
    const html = renderToStaticMarkup(
      createElement(SidebarTaskProgress, { kind: "goal", progressPct: null, progressNote: null }),
    );
    expect(html).toContain("No progress reported yet");
    expect(html).not.toContain('data-testid="goal-progress"');
  });
});

describe("Children rows", () => {
  const parentProjectId = "hub";
  const linkedProjects = [{ id: "linked", slug: "linked-slug" }];
  const { taskPath } = createEntityUrls({
    policy: { canonicalOrigin: "https://unc.example", subdomains: true },
    tenantSlug: "acme",
  });

  it("links a linked child into its own project and the local child through the route", () => {
    expect(
      childTaskLink(
        {
          accountSlug: "acme",
          routeProjectSlug: "hub-slug",
          parentProjectId,
          child: { projectId: "linked", number: 7 },
          childProjects: linkedProjects,
        },
        taskPath,
      ),
    ).toEqual({ href: "/linked-slug/7", linkedProjectSlug: "linked-slug" });
    expect(
      childTaskLink(
        {
          accountSlug: "acme",
          routeProjectSlug: "hub-slug",
          parentProjectId,
          child: { projectId: parentProjectId, number: 3 },
          childProjects: linkedProjects,
        },
        taskPath,
      ),
    ).toEqual({ href: "/hub-slug/3", linkedProjectSlug: null });
  });

  it("folds a linked child's project into its id and keeps user-managed in the tooltip", () => {
    const props = (userManaged: boolean) => ({
      task: taskEntityFixture("child-1", { projectId: "linked", number: 7, userManaged }),
      href: "/acme/linked-slug/7",
      contextProjectId: "hub",
      linkedProjectSlug: "linked-slug",
      testId: "collab-child-row-child-1",
    });
    // The closed tooltip's body, rendered on its own.
    const tooltipBody = (userManaged: boolean) => {
      const find = (node: ReactNode): ReactElement<{ children?: ReactNode }> | undefined => {
        if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
        if (node.type === TaskRowTooltipContent) return node;
        for (const child of Children.toArray(node.props.children)) {
          const found = find(child);
          if (found) return found;
        }
        return undefined;
      };
      const content = find(ChildTaskRow(props(userManaged)));
      return renderToStaticMarkup(createElement("div", null, content?.props.children));
    };
    const managed = renderToStaticMarkup(createElement(ChildTaskRow, props(true)));
    expect(managed).toContain('href="/acme/linked-slug/7"');
    expect(managed).toContain('data-project="linked-slug"');
    // `slug#N`, then the title; nothing trails it.
    expect(managed).toMatch(
      /data-testid="child-project-child-1" title="linked-slug">linked-slug<\/span><span class="shrink-0">#7<\/span><\/span><span class="min-w-8 truncate">child-1<\/span><\/a>$/,
    );
    expect(managed).not.toContain("child-user-managed-child-1");
    expect(tooltipBody(true)).toContain('data-testid="child-user-managed-child-1"');
    expect(tooltipBody(false)).not.toContain("child-user-managed-child-1");

    const own = renderToStaticMarkup(
      createElement(ChildTaskRow, {
        task: taskEntityFixture("child-2", { projectId: "hub", number: 3 }),
        href: "/acme/hub-slug/3",
        contextProjectId: "hub",
        testId: "collab-child-row-child-2",
      }),
    );
    expect(own).not.toContain("child-project-child-2");
  });

  it("reads the child a creation artifact points at, local or linked", () => {
    expect(childTaskArtifactTargetId({ child_task_id: "local" })).toBe("local");
    expect(childTaskArtifactTargetId({ target_task_id: "linked" })).toBe("linked");
    expect(childTaskArtifactTargetId({})).toBeNull();
  });
});

describe("TaskSettingsControls plan approval", () => {
  const render = (props: Partial<ComponentProps<typeof TaskSettingsControls>>) =>
    renderToStaticMarkup(
      createElement(TaskSettingsControls, {
        requirePlanApproval: false,
        onApprovalChange: vi.fn(),
        runDevServer: false,
        onRunDevServerChange: vi.fn(),
        validationEffort: null,
        onValidationEffortChange: vi.fn(),
        approvalState: "idle",
        devServerState: "idle",
        validationState: "idle",
        hasCodeRepo: false,
        ...props,
      }),
    );

  it("offers plan approval only to plan-start, non-Manager tasks", () => {
    expect(render({})).toContain('data-testid="task-setting-plan-approval"');
    expect(render({ startsDirect: true })).not.toContain("task-setting-plan-approval");
    expect(render({ isManager: true })).not.toContain("task-setting-plan-approval");
  });
});
