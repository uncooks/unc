import {
  Children,
  cloneElement,
  createElement,
  isValidElement,
  type ComponentProps,
  type DependencyList,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientCommandOutcome, CommandOverlayEntry } from "@/lib/command-contract";
import { taskEntityPreset } from "../helpers/task-entity";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";
import { command, commandStorage, deferred, entry } from "../helpers/client-commands";
import { CommandOutbox, commandFailure, type EnqueueResult } from "@/lib/command-outbox";
import { CommandOverlayStore } from "@/lib/command-overlay";
import { confirmAsyncQuery } from "@/lib/async-value-core";
import { jsxNodes } from "../helpers/shallow-component";

const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});

const mocks = vi.hoisted(() => ({
  confirmed: true,
  pending: false,
  entries: [] as readonly CommandOverlayEntry[],
  enqueue: vi.fn((): Promise<EnqueueResult> =>
    Promise.resolve({ ok: true, id: "execution-command" }),
  ),
  discard: vi.fn(),
  update: vi.fn(),
  invalidateSnapshot: vi.fn(),
  invalidateList: vi.fn(),
  toast: vi.fn(),
  useCommand: vi.fn(),
  narrow: false,
  toggleOpen: vi.fn(),
  shallowTitle: false,
}));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const { hooks } = harness;
  return {
    ...react,
    useCallback: <T>(callback: T) => callback,
    useMemo: <T>(factory: () => T, deps: DependencyList) =>
      (mocks.shallowTitle ? hooks.useMemo : react.useMemo)(factory, deps),
    useEffect: (effect: Parameters<typeof react.useEffect>[0], deps?: DependencyList) => {
      (mocks.shallowTitle ? hooks.useEffect : react.useEffect)(effect, deps);
    },
    useSyncExternalStore: <T>(subscribe: () => () => void, read: () => T, serverRead?: () => T) =>
      mocks.shallowTitle
        ? hooks.useSyncExternalStore(subscribe, read)
        : react.useSyncExternalStore(subscribe, read, serverRead),
  };
});
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    entityConfirmed: mocks.confirmed,
    canEditTitle: mocks.confirmed,
  }),
}));
vi.mock("@/hooks/use-task-command", () => ({
  useTaskCommand: (...args: readonly string[]) => {
    mocks.useCommand(...args);
    return {
      pending: mocks.pending,
      entries: mocks.entries,
      enqueue: mocks.enqueue,
      discard: mocks.discard,
    };
  },
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      task: {
        snapshot: { invalidate: mocks.invalidateSnapshot },
        list: { invalidate: mocks.invalidateList },
      },
    }),
    task: { update: { useMutation: () => ({ mutateAsync: mocks.update }) } },
  },
}));
vi.mock("@/hooks/use-task-setting-source", () => ({
  useTaskSettingSources: () => ({
    readSnapshot: () => titleCache.getQueryData<{ title: string }>(titleKey),
    snapshot: <T>(read: () => T) => ({
      source: { queryClient: titleCache, queryKey: titleKey, read },
      confirm: () => confirmAsyncQuery(titleCache, titleKey),
    }),
  }),
}));
vi.mock("sonner", () => ({ toast: { error: mocks.toast } }));
vi.mock("@/hooks/use-mobile", () => ({ useIsNarrow: () => mocks.narrow }));
vi.mock("@/components/ui/sidebar", async (original) => ({
  ...(await original<typeof import("@/components/ui/sidebar")>()),
  useRightSidebar: () => ({
    open: false,
    toggleOpen: mocks.toggleOpen,
    setOpen: vi.fn(),
    widthPx: 288,
    setWidthPx: vi.fn(),
    dragProgress: null,
  }),
}));
vi.mock("@/components/task-external-conversation-link", () => ({
  TaskExternalConversationLink: () => null,
}));
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) => createElement("div", null, value),
}));
// Keep tooltip trigger composition visible without a browser portal.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({
    render,
    children,
  }: {
    render: ReactElement<{ children?: ReactNode }>;
    children: ReactNode;
  }) => cloneElement(render, {}, children),
  TooltipContent: ({ children }: { children: ReactNode }) =>
    createElement("span", { "data-slot": "tooltip-content" }, children),
}));

import {
  TaskChatHeader,
  INITIAL_TASK_HEADER_UI,
  useTaskChatTitle,
  type TaskHeaderUi,
} from "@/components/task-chat-header";
import { TaskExecutionControl } from "@/components/task-execution-control";
import { RightSidebarShell } from "@/components/right-sidebar-shell";

type ControlProps = ComponentProps<typeof TaskExecutionControl>;
const titleCache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const titleKey = ["task", "snapshot"] as const;

function controlProps(
  kind: "regular" | "goal" | "manager" | "collab" = "regular",
  preset: Parameters<typeof taskEntityPreset>[0] = "execute",
  paused = false,
): ControlProps {
  const entity = taskEntityPreset(preset, {
    kind,
    pausedAt: paused ? new Date("2026-11-12T12:00:00Z") : null,
    pausedBy: paused ? "user-1" : null,
  });
  return {
    projectId: entity.projectId,
    taskId: entity.id,
    state: taskPresentationStateFromEntity(entity),
    // Getters: a test flips `mocks.pending`/`mocks.entries` between renders, the
    // way the owner's overlay subscription re-renders the footer.
    command: {
      get pending() {
        return mocks.pending;
      },
      get entries() {
        return mocks.entries;
      },
      enqueue: mocks.enqueue,
      discard: mocks.discard,
    },
  };
}

type NativeButton = ReactElement<ComponentProps<"button">>;

function findButton(node: ReactNode, match: (button: NativeButton) => boolean): NativeButton {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; render?: ReactNode }>(child)) continue;
    if (child.type === "button" && match(child as NativeButton)) return child as NativeButton;
    for (const descendant of [child.props.render, child.props.children]) {
      if (descendant == null) continue;
      try {
        return findButton(descendant, match);
      } catch {
        // Continue through siblings.
      }
    }
  }
  throw new Error("Button missing");
}

function executionButton(node: ReactNode): NativeButton {
  return findButton(node, (button) => button.props.className?.includes("sb-action") ?? false);
}

function render(props: ControlProps) {
  const tree = createElement(TaskExecutionControl, props);
  return { tree: TaskExecutionControl(props), html: renderToStaticMarkup(tree) };
}

/** Accessible names: the control is icon-only, so its name is the aria-label. */
function buttonLabels(html: string): string[] {
  return [...html.matchAll(/<button\b[^>]*aria-label="([^"]*)"[^>]*>/g)].map(
    (match) => match[1] ?? "",
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.confirmed = true;
  mocks.pending = false;
  mocks.entries = [];
  mocks.enqueue.mockResolvedValue({ ok: true, id: "execution-command" });
});

describe("task execution control", () => {
  it.each(["regular", "goal", "manager", "collab"] as const)(
    "offers the same Pause and Resume controls for %s plan/execute/assess",
    (kind) => {
      for (const preset of ["plan", "execute", "review"] as const) {
        for (const paused of [false, true]) {
          const props = controlProps(kind, preset, paused);
          const { html } = render(props);
          expect(buttonLabels(html)).toEqual([paused ? "Resume" : "Pause"]);
          expect(html).toContain(
            `<span data-slot="tooltip-content">${paused ? "Resume this task" : "Pausing stops all running agents on this task"}</span>`,
          );
          expect(html).not.toContain("disabled=");
          expect(html).toContain(`<svg`);
        }
      }
    },
  );

  it.each(["setup", "completed", "cancelled", "failed"] as const)(
    "has no execution action in %s",
    (preset) => {
      for (const kind of ["regular", "goal", "manager", "collab"] as const)
        expect(buttonLabels(render(controlProps(kind, preset)).html)).toEqual([]);
      expect(mocks.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "enqueues the exact action without changing paused=%s locally",
    (paused) => {
      const props = controlProps("regular", "execute", paused);
      const before = structuredClone(props.state);
      executionButton(render(props).tree).props.onClick?.({} as never);
      expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith(
        paused ? "resumeTask" : "pauseTask",
        { projectId: props.projectId, taskId: props.taskId },
        paused ? "Resuming task…" : "Pausing task…",
      );
      expect(props.state).toEqual(before);
      expect(buttonLabels(render(props).html)).toEqual([paused ? "Resume" : "Pause"]);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.invalidateSnapshot).not.toHaveBeenCalled();
      expect(mocks.invalidateList).not.toHaveBeenCalled();
    },
  );

  it.each(["unconfirmed", "pending"] as const)("blocks duplicate admission while %s", (reason) => {
    mocks.confirmed = reason !== "unconfirmed";
    mocks.pending = reason === "pending";
    mocks.entries =
      reason === "pending" ? [entry({ label: "Resuming task…", kind: "resumeTask" })] : [];
    const props = controlProps("regular", "execute", true);
    const { tree, html } = render(props);
    expect(executionButton(tree).props.disabled).toBe(true);
    expect(buttonLabels(html)).toEqual([reason === "pending" ? "Resuming task…" : "Resume"]);
    executionButton(tree).props.onClick?.({} as never);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(props.state.pausedAt).not.toBeNull();
  });

  it("keeps Resume and canonical paused state after a durable capacity refusal", async () => {
    vi.useFakeTimers();
    const reply = deferred<ClientCommandOutcome>();
    const overlay = new CommandOverlayStore();
    const props = controlProps("goal", "execute", true);
    const before = structuredClone(props.state);
    const box = new CommandOutbox({
      userId: "user-1",
      overlay,
      storage: commandStorage().storage,
      transport: {
        lookup: () => Promise.resolve(null),
        send: () => reply.promise,
        failure: commandFailure,
      },
      notifyError: mocks.toast,
    });
    const unsubscribe = overlay.subscribe(() => {
      mocks.entries = overlay.getSnapshot();
      mocks.pending = mocks.entries.length > 0;
    });
    mocks.enqueue.mockImplementation(() =>
      box
        .enqueue(
          command({
            kind: "resumeTask",
            projectId: props.projectId,
            taskId: props.taskId,
            ownerRef: `execution:${props.taskId}`,
            surface: "task",
            label: "Resuming task…",
            payload: { projectId: props.projectId, taskId: props.taskId, commandId: "command-1" },
          }),
        )
        .then((result) => {
          if (!result.ok) throw new Error(result.error);
          return result;
        }),
    );
    try {
      box.start();
      executionButton(render(props).tree).props.onClick?.({} as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(buttonLabels(render(props).html)).toEqual(["Resuming task…"]);
      expect(executionButton(render(props).tree).props.disabled).toBe(true);
      expect(props.state).toEqual(before);
      reply.reject(
        Object.assign(
          new Error("Cannot resume: runtime rt needs 2 agent slots, but only 1 are free."),
          { data: { commandOutcome: "refused" } },
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.toast).toHaveBeenCalledWith(
        "Cannot resume: runtime rt needs 2 agent slots, but only 1 are free.",
      );
      expect(overlay.getSnapshot()).toEqual([]);
      expect(buttonLabels(render(props).html)).toEqual(["Resume"]);
      expect(executionButton(render(props).tree).props.disabled).toBe(false);
      expect(props.state).toEqual(before);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.invalidateSnapshot).not.toHaveBeenCalled();
      expect(mocks.invalidateList).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      box.stop();
      vi.useRealTimers();
    }
  });
});

describe("execution control placement", () => {
  it("leaves the task chat header without Pause or Resume", () => {
    for (const paused of [false, true]) {
      const { projectId, taskId } = controlProps("regular", "execute", paused);
      const html = renderToStaticMarkup(
        createElement(TaskChatHeader, {
          projectId,
          taskId,
          task: {
            number: 7,
            title: "Execution controls",
            brief: "",
            content: "",
            baseBranch: null,
            origin: "ui",
            integrationOriginChannelKey: null,
          },
          ui: INITIAL_TASK_HEADER_UI,
          setUi: vi.fn(),
          titleInput: {
            "data-async": "idle",
            readOnly: false,
            value: "Execution controls",
            onChange: vi.fn(),
            onBlur: vi.fn(),
          },
        }),
      );
      expect(html).not.toMatch(/>(Pause|Resume)<|aria-label="(Pause|Resume)"/);
    }
  });

  it("writes the former title again after confirmation and a remote rename", async () => {
    const frame = harness.mount();
    const { projectId, taskId } = controlProps();
    let task = {
      number: 7,
      title: "A",
      brief: "",
      content: "",
      baseBranch: null,
      origin: "ui" as const,
      integrationOriginChannelKey: null,
    };
    let ui: TaskHeaderUi = INITIAL_TASK_HEADER_UI;
    const setUi: ComponentProps<typeof TaskChatHeader>["setUi"] = (next) => {
      ui = typeof next === "function" ? next(ui) : next;
    };
    const input = () =>
      frame(() => {
        const titleInput = useTaskChatTitle({
          canEditTitle: true,
          editedTitle: ui.editedTitle,
          projectId,
          taskId,
          serverTitle: task.title,
          setUi,
        });
        const tree = TaskChatHeader({ projectId, taskId, task, ui, setUi, titleInput });
        const field = jsxNodes<ComponentProps<"input">>(tree).find(({ type }) => type === "input");
        if (!field) throw new Error("Expected task title field");
        return field.props;
      });
    const edit = (value: string) =>
      input().onChange?.({ target: { value } } as Parameters<
        NonNullable<ComponentProps<"input">["onChange"]>
      >[0]);
    const blur = () => input().onBlur?.({} as never);
    const readBack = deferred<{ title: string }>();
    const read = () => Promise.resolve({ title: task.title });
    const query = vi
      .fn(read)
      .mockImplementationOnce(read)
      .mockImplementationOnce(() => readBack.promise);
    const observer = new QueryObserver(titleCache, { queryKey: titleKey, queryFn: query });
    mocks.update.mockImplementation(({ title }: { title: string }) => {
      task = { ...task, title };
      return Promise.resolve();
    });
    mocks.shallowTitle = true;
    vi.useFakeTimers();
    const unsubscribe = observer.subscribe(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(0);
      edit("B");
      blur();
      await vi.advanceTimersByTimeAsync(0);
      expect(query).toHaveBeenCalledTimes(2);
      expect(input().value).toBe("B");
      titleCache.setQueryData(titleKey, { title: "unconfirmed" });
      expect(input().value).toBe("B");
      readBack.resolve({ title: "B" });
      await vi.advanceTimersByTimeAsync(0);

      task = { ...task, title: "C" };
      await observer.refetch();
      expect(input().value).toBe("C");
      edit("");
      edit("B");
      blur();
      await vi.advanceTimersByTimeAsync(0);
      const rename = { projectId, taskId, title: "B" };
      expect(mocks.update.mock.calls).toEqual([[rename], [rename]]);
      expect(task.title).toBe("B");
    } finally {
      unsubscribe();
      harness.dispose();
      titleCache.clear();
      mocks.shallowTitle = false;
      mocks.update.mockReset();
      vi.useRealTimers();
    }
  });

  it("never owns the execution command, so closing the drawer keeps it reconciling", () => {
    render(controlProps("regular", "execute"));
    render(controlProps("regular", "execute", true));
    expect(mocks.useCommand).not.toHaveBeenCalled();
  });

  it("opens a collapsed task panel through a native button", () => {
    const tree = RightSidebarShell({
      ariaLabel: "Task panel",
      collapsedOpenerLabel: "Open task panel",
      children: null,
    });
    const opener = findButton(tree, (button) => button.props["aria-label"] === "Open task panel");
    expect(opener.props.type).toBe("button");
    opener.props.onClick?.({} as never);
    expect(mocks.toggleOpen).toHaveBeenCalledOnce();
    const documentRail = RightSidebarShell({ ariaLabel: "Document panel", children: null });
    expect(() => findButton(documentRail, () => true)).toThrow("Button missing");
  });
});
