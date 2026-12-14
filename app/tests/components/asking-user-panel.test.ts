import { Children, isValidElement, type ReactNode, type SetStateAction } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { callChild, jsxNodes } from "../helpers/shallow-component";
import type { BoundPendingQuestion } from "@/hooks/use-task-heavy-slices";
import type { JsonValue } from "@/lib/json-value";
import type { WireQuestionAnswer, WireUserQuestion } from "@/server/runtime/protocol";
import type { ComposerUploadOwnership } from "@/lib/composer-upload-ownership";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import type { ChatScroller } from "@/contexts/chat-scroll";
import {
  UPLOAD_A,
  UPLOAD_B,
  flushMicrotasks,
  memoryOwnership,
  uploadPill,
} from "../helpers/upload-ownership";

const hooks = vi.hoisted(() => ({
  states: [] as object[],
  index: 0,
  changed: false,
  drafts: new Map<string, Map<string, JsonValue>>(),
  // Ownership tests run effects inline and keep refs across renders.
  runEffects: false,
  refs: [] as { current: object | string | number | boolean | null | undefined }[],
  refIndex: 0,
  ownership: null as ComposerUploadOwnership | null,
  onUploaded: undefined as ((ids: string[]) => void) | undefined,
  // Reveal tests also run layout effects inline.
  runLayoutEffects: false,
  scroller: null as ChatScroller | null,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: <T>(initial: T | (() => T)) => {
    const index = hooks.index++;
    hooks.states[index] ??= {
      value: typeof initial === "function" ? (initial as () => T)() : initial,
    };
    const state = hooks.states[index] as { value: T };
    return [
      state.value,
      (update: SetStateAction<T>) => {
        const value =
          typeof update === "function" ? (update as (prev: T) => T)(state.value) : update;
        if (!Object.is(value, state.value)) hooks.changed = true;
        state.value = value;
      },
    ];
  },
  useMemo: <T>(factory: () => T) => factory(),
  useCallback: <T>(callback: T) => callback,
  useRef: <T>(initial: T) => {
    if (!hooks.runEffects) return { current: initial };
    const index = hooks.refIndex++;
    hooks.refs[index] ??= { current: initial as object | null };
    return hooks.refs[index] as { current: T };
  },
  useEffect: (effect: () => void) => {
    if (hooks.runEffects) effect();
  },
  useLayoutEffect: (effect: () => void) => {
    if (hooks.runLayoutEffects) effect();
  },
  useId: () => "instance",
}));
vi.mock("@/contexts/chat-scroll", () => ({ useChatScroller: () => hooks.scroller }));
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => hooks.ownership,
}));
vi.mock("@/components/command-draft-provider", () => ({
  useCommandDraftState: <T>(owner: string, field: string, initial: T) => {
    const values = hooks.drafts.get(owner) ?? new Map<string, JsonValue>();
    return [
      values.has(field) ? (values.get(field) as T) : initial,
      (update: SetStateAction<T>) => {
        const current = hooks.drafts.get(owner) ?? values;
        const previous = current.has(field) ? (current.get(field) as T) : initial;
        const next = typeof update === "function" ? (update as (prev: T) => T)(previous) : update;
        current.set(field, next as JsonValue);
        hooks.drafts.set(owner, current);
      },
    ];
  },
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({ actionsConfirmed: true }),
}));
vi.mock("@/hooks/use-file-drop", () => ({
  useFileDrop: () => ({ isDragging: false, dropRef: vi.fn() }),
}));
vi.mock("@/components/prose-input", () => ({
  ProseInput: vi.fn(),
  useProseUploads: (options: { onUploaded?: (ids: string[]) => void }) => {
    hooks.onUploaded = options.onUploaded;
    return { pending: false, onFiles: vi.fn() };
  },
}));
vi.mock("@/components/composer-add-menu", () => ({
  ComposerAddMenu: vi.fn(),
  useWireframeInsert: () => ({ open: vi.fn(), openNew: vi.fn(), element: null }),
}));
vi.mock("@/components/markdown-view", () => ({ MarkdownView: vi.fn() }));
const questionCommands = vi.hoisted(() => ({
  answer: vi.fn(() => Promise.resolve({ ok: true })),
  dismiss: vi.fn(() => Promise.resolve({ ok: true })),
}));
vi.mock("@/contexts/viewer", () => ({ useViewer: () => null }));
vi.mock("@/hooks/use-command-mutation", () => ({
  useCommandMutation: (kind: string) => ({
    isPersisting: false,
    mutateAsync: kind === "answerUserQuestion" ? questionCommands.answer : questionCommands.dismiss,
  }),
}));
const openedLinks = vi.hoisted(() => [] as { kind: string; projectSlug?: string; href: string }[]);
vi.mock("@/hooks/use-custom-link-interceptor", async (original) => ({
  ...(await original<typeof import("@/hooks/use-custom-link-interceptor")>()),
  useOpenCustomLink: () => ({
    openCustomLink: (
      link: { kind: string; ref?: { projectSlug: string } },
      _modifiers: object,
      href: string,
    ) => {
      openedLinks.push({ kind: link.kind, projectSlug: link.ref?.projectSlug, href });
    },
  }),
}));

import { ChannelAttachmentPanel } from "@/components/channel-attachment-panel";
import { Checkbox } from "@/components/ui/checkbox";
import { usePendingAskUserQuestion } from "@/hooks/use-pending-ask-user-question";
import { FeedbackPanels } from "@/components/feedback-panel";
import { AskingUserPanel } from "@/components/asking-user-panel";
import {
  DocumentAccessPanel,
  documentAccessDenyAnswer,
  documentAccessGrantAnswer,
} from "@/components/document-access-panel";
import { ProseInput } from "@/components/prose-input";

interface ButtonProps {
  children?: ReactNode;
  className?: string;
  disabled?: boolean;
  "aria-pressed"?: boolean;
  onClick: () => void;
}
function button(node: ReactNode, label: string): ButtonProps {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ButtonProps>(child)) continue;
    if (child.type === "button" && text(child.props.children).trim() === label) return child.props;
    if (child.props.children) {
      const found = findButton(child.props.children, label);
      if (found) return found;
    }
  }
  throw new Error(`Button ${label} missing`);
}
function findButton(node: ReactNode, label: string): ButtonProps | undefined {
  try {
    return button(node, label);
  } catch {
    return undefined;
  }
}
function text(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) =>
      isValidElement<{ children?: ReactNode }>(child)
        ? text(child.props.children)
        : typeof child === "string" || typeof child === "number"
          ? String(child)
          : "",
    )
    .join("");
}
interface FreeTextInput {
  value: string;
  onChange: (text: string) => void;
  onSubmit: (text: string) => void;
  onReady: () => void;
  composerRef: React.RefObject<MilkdownComposerHandle | null>;
}
/** The free-text row: the `div` around the answer editor, and the editor's props. */
function freeText(node: ReactNode): { className: string; input: FreeTextInput } | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode; className?: string }>(child)) continue;
    const input = Children.toArray(child.props.children).find(
      (inner) => isValidElement(inner) && inner.type === ProseInput,
    );
    if (child.type === "div" && input && isValidElement<FreeTextInput>(input))
      return { className: child.props.className ?? "", input: input.props };
    const found = child.props.children ? freeText(child.props.children) : undefined;
    if (found) return found;
  }
  return undefined;
}
function freeTextRow(node: ReactNode) {
  const found = freeText(node);
  if (!found) throw new Error("Free-text row missing");
  return found;
}
function beginRender() {
  hooks.index = 0;
  hooks.refIndex = 0;
  hooks.changed = false;
}
function render(props: Parameters<typeof AskingUserPanel>[0]): ReturnType<typeof AskingUserPanel> {
  for (let attempts = 0; attempts < 10; attempts++) {
    beginRender();
    const tree = AskingUserPanel(props);
    if (!hooks.changed) return tree;
  }
  throw new Error("Panel did not finish rendering");
}
function questions(count: number): WireUserQuestion[] {
  return [
    {
      title: "Approach",
      options: ["First", "Second", "Third"]
        .slice(0, count)
        .map((label, i) => ({ number: i + 1, label })),
    },
  ];
}
beforeEach(() => {
  hooks.states = [];
  hooks.drafts.clear();
  hooks.runEffects = false;
  hooks.refs = [];
  hooks.ownership = null;
  hooks.onUploaded = undefined;
  hooks.runLayoutEffects = false;
  hooks.scroller = null;
});

/** Any element with a click handler whose text is `label`, `Button` included. */
function clickable(node: ReactNode, label: string): ButtonProps {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ButtonProps>(child)) continue;
    if (typeof child.props.onClick === "function" && text(child.props.children).trim() === label)
      return child.props;
    if (child.props.children) {
      try {
        return clickable(child.props.children, label);
      } catch {
        /* Continue through siblings. */
      }
    }
  }
  throw new Error(`Control ${label} missing`);
}

function uploaded(ids: string[]) {
  if (!hooks.onUploaded) throw new Error("upload reporter missing");
  hooks.onUploaded(ids);
}

/** Two questions, Approach then Timing, each with choices. */
function tabProps(kind: "ask_user" | "tui"): Parameters<typeof AskingUserPanel>[0] {
  return kind === "ask_user"
    ? {
        kind,
        projectId: "project-1",
        taskId: "task-1",
        question: {
          seq: 7,
          content: "Approach",
          questions: [
            { content: "Approach", choices: ["First", "Second"] },
            { content: "Timing", choices: ["Now", "Later"] },
          ],
          targetUser: null,
        },
        onAnswer: vi.fn(() => Promise.resolve()),
        onDismiss: vi.fn(() => Promise.resolve()),
      }
    : {
        kind,
        projectId: "project-1",
        taskId: "task-1",
        questions: [...questions(2), { title: "Timing", options: [{ number: 1, label: "Now" }] }],
        provideAnswersAck: null,
        connectionState: "open",
        onSubmit: vi.fn(() => true),
      };
}

describe.each(["ask_user", "tui"] as const)("%s question tab drafts", (kind) => {
  const makeProps = () => tabProps(kind);

  function liveText(tree: ReactNode, markdown: string) {
    const getMarkdown = vi.fn(() => markdown);
    freeTextRow(tree).input.composerRef.current = {
      getMarkdown,
      roundTrip: (text) => text,
      focus: vi.fn(),
      clear: vi.fn(),
      insertParagraphAtStart: () => false,
    };
    return getMarkdown;
  }

  for (const stored of ["", "Ship it"]) {
    it(`captures the full live answer before switching with stored text ${JSON.stringify(stored)}`, () => {
      const props = makeProps();
      freeTextRow(render(props)).input.onChange(stored);
      const tree = render(props);
      const read = liveText(tree, "Ship it behind a flag");
      button(tree, "Timing").onClick();
      expect(read).toHaveBeenCalledOnce();
      expect(freeTextRow(render(props)).input.value).toBe("");
      button(render(props), "Approach").onClick();
      expect(freeTextRow(render(props)).input.value).toBe("Ship it behind a flag");
    });
  }

  it("captures a live clear before switching", () => {
    const props = makeProps();
    freeTextRow(render(props)).input.onChange("Clear this answer");
    const tree = render(props);
    liveText(tree, "");
    button(tree, "Timing").onClick();
    button(render(props), "Approach").onClick();
    expect(freeTextRow(render(props)).input.value).toBe("");
    expect(
      clickable(render(props), kind === "ask_user" ? "Submit answers" : "Submit").disabled,
    ).toBe(true);
  });

  it("preserves stored text when the departing editor has no handle", () => {
    const props = makeProps();
    freeTextRow(render(props)).input.onChange("Stored answer");
    button(render(props), "Timing").onClick();
    button(render(props), "Approach").onClick();
    expect(freeTextRow(render(props)).input.value).toBe("Stored answer");
  });

  it("leaves the active tab alone", () => {
    const props = makeProps();
    const tree = render(props);
    const read = liveText(tree, "Live answer");
    button(tree, "Approach").onClick();
    expect(read).not.toHaveBeenCalled();
  });

  it("captures the shortcut answer before jumping to an unanswered question", () => {
    const props = makeProps();
    freeTextRow(render(props)).input.onSubmit("Full shortcut answer");
    const tree = render(props);
    expect(button(tree, "Timing").className).toContain("border-primary");
    if (props.kind === "ask_user") expect(props.onAnswer).not.toHaveBeenCalled();
    else expect(props.onSubmit).not.toHaveBeenCalled();
    button(tree, "Approach").onClick();
    expect(freeTextRow(render(props)).input.value).toBe("Full shortcut answer");
  });

  it("clears free text when a choice advances the tab", () => {
    const props = makeProps();
    freeTextRow(render(props)).input.onChange("Stored answer");
    const tree = render(props);
    const read = liveText(tree, "Live answer");
    const clear = freeTextRow(tree).input.composerRef.current?.clear;
    button(tree, "1First").onClick();
    expect(read).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledOnce();
    button(render(props), "Approach").onClick();
    const returned = render(props);
    expect(freeTextRow(returned).input.value).toBe("");
    expect(button(returned, "First").className).toContain("bg-primary/10");
  });

  it("clears the live document when every question already has a chosen answer", () => {
    const props = makeProps();
    button(render(props), "1First").onClick();
    button(render(props), "1Now").onClick();
    const tree = render(props);
    const read = liveText(tree, "Abandoned free text");
    const clear = freeTextRow(tree).input.composerRef.current?.clear;
    button(tree, "Now").onClick();
    expect(clear).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    const retained = render(props);
    expect(button(retained, "Timing").className).toContain("border-primary");
    expect(freeTextRow(retained).input.value).toBe("");
    expect(button(retained, "Now").className).toContain("bg-primary/10");
  });
});

describe.each(["ask_user", "tui"] as const)("%s question tab reveal", (kind) => {
  const revealFrom = vi.fn<(el: HTMLElement) => void>();
  beforeEach(() => {
    hooks.runEffects = true;
    hooks.runLayoutEffects = true;
    revealFrom.mockReset();
    hooks.scroller = { toggleTopBottom: vi.fn(), revealFrom };
    vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => undefined });
    return () => {
      vi.unstubAllGlobals();
    };
  });

  /** Gives the tab bar a stand-in element and returns it. */
  function mountTabBar(tree: ReactNode): HTMLElement {
    const bar = jsxNodes<{
      children?: ReactNode;
      "data-testid"?: string;
      ref?: { current: HTMLElement | null };
    }>(tree).find((node) => node.props["data-testid"] === "question-tabs");
    if (!bar?.props.ref) throw new Error("Tab bar missing");
    const el = { id: "question-tabs" } as HTMLElement;
    bar.props.ref.current = el;
    return el;
  }

  it("reveals a real tab change, then once more when its editor is ready", () => {
    const props = tabProps(kind);
    const tabBar = mountTabBar(render(props));
    button(render(props), "Timing").onClick();
    const editor = freeTextRow(render(props)).input;
    expect(revealFrom).toHaveBeenCalledExactlyOnceWith(tabBar);
    editor.onReady();
    editor.onReady();
    expect(revealFrom).toHaveBeenCalledTimes(2);
    expect(revealFrom).toHaveBeenLastCalledWith(tabBar);
    button(render(props), "1Now").onClick();
    render(props);
    expect(revealFrom).toHaveBeenCalledTimes(3);
  });

  it("leaves the chat alone when the tab does not change", () => {
    const props = tabProps(kind);
    mountTabBar(render(props));
    // Shortcut submit whose first unanswered question is the current one.
    freeTextRow(render(props)).input.onSubmit("");
    button(render(props), "Approach").onClick();
    freeTextRow(render(props)).input.onReady();
    expect(revealFrom).not.toHaveBeenCalled();
    button(render(props), "Timing").onClick();
    button(render(props), "1Now").onClick();
    render(props);
    revealFrom.mockClear();
    // Every other question is answered: the advance lands on the current tab.
    button(render(props), "1First").onClick();
    render(props);
    expect(revealFrom).not.toHaveBeenCalled();
  });

  if (kind === "tui")
    it("does not reveal the first question of a new TUI dialog", () => {
      const props = tabProps(kind);
      mountTabBar(render(props));
      button(render(props), "Timing").onClick();
      revealFrom.mockClear();
      const next = { ...props, questions: [{ title: "Scope", options: [] }, ...questions(1)] };
      const tree = render(next);
      expect(button(tree, "Scope").className).toContain("border-primary");
      freeTextRow(tree).input.onReady();
      expect(revealFrom).not.toHaveBeenCalled();
    });
});

describe("question upload ownership", () => {
  beforeEach(() => {
    hooks.runEffects = true;
    // The ack timeout effect arms a browser timer.
    vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => undefined });
    return () => {
      vi.unstubAllGlobals();
    };
  });

  function tuiProps(onSubmit: (answers: WireQuestionAnswer[], requestId: string) => boolean) {
    return {
      kind: "tui" as const,
      projectId: "project-1",
      taskId: "task-1",
      questions: questions(2),
      provideAnswersAck: null,
      connectionState: "open" as const,
      onSubmit,
    };
  }

  function answerFreeText(props: Parameters<typeof AskingUserPanel>[0], typed: string) {
    button(render(props), "1First").onClick();
    freeTextRow(render(props)).input.onChange(typed);
    button(render(props), "Submit").onClick();
  }

  it("deletes a pill removed from a TUI answer once the runtime acks it", async () => {
    const { ownership, deleted } = memoryOwnership();
    hooks.ownership = ownership;
    const onSubmit = vi.fn<(answers: WireQuestionAnswer[], requestId: string) => boolean>(
      () => true,
    );
    const props = tuiProps(onSubmit);
    render(props);
    uploaded([UPLOAD_A, UPLOAD_B]);
    answerFreeText(props, `See ${uploadPill(UPLOAD_A)}`);
    const requestId = onSubmit.mock.calls[0]?.[1];
    if (typeof requestId !== "string") throw new Error("Answer request missing");
    render({ ...props, provideAnswersAck: { type: "ProvideAnswersAck", requestId, ok: true } });
    render({ ...props, provideAnswersAck: { type: "ProvideAnswersAck", requestId, ok: true } });
    await flushMicrotasks();
    expect(deleted()).toEqual([UPLOAD_B]);
    expect(ownership.owned()).toEqual([]);
  });

  it("never deletes a TUI answer's uploads after its ack was lost", async () => {
    const { ownership, deleted } = memoryOwnership();
    hooks.ownership = ownership;
    const onSubmit = vi.fn<(answers: WireQuestionAnswer[], requestId: string) => boolean>(
      () => true,
    );
    const props = tuiProps(onSubmit);
    render(props);
    uploaded([UPLOAD_A, UPLOAD_B]);
    answerFreeText(props, `See ${uploadPill(UPLOAD_A)}`);
    // The socket dropped before the ack: the runtime may have typed the answer.
    const lost = { ...props, connectionState: "reconnecting" as const };
    render(lost);
    render(lost);
    expect(ownership.owned()).toEqual([UPLOAD_B]);

    // The next question's answer cites neither upload.
    const next = { ...props, questions: questions(3) };
    answerFreeText(next, "Plain answer");
    const requestId = onSubmit.mock.calls[1]?.[1];
    if (typeof requestId !== "string") throw new Error("Second answer missing");
    const acked = {
      ...next,
      provideAnswersAck: { type: "ProvideAnswersAck" as const, requestId, ok: true },
    };
    render(acked);
    render(acked);
    await flushMicrotasks();
    expect(deleted()).toEqual([UPLOAD_B]);
    expect(deleted()).not.toContain(UPLOAD_A);
  });

  it("keeps a refused TUI answer's uploads owned when nothing left the browser", () => {
    const { ownership, deleted } = memoryOwnership();
    hooks.ownership = ownership;
    const props = tuiProps(() => false);
    render(props);
    uploaded([UPLOAD_A]);
    answerFreeText(props, `See ${uploadPill(UPLOAD_A)}`);
    render(props);
    expect(ownership.owned()).toEqual([UPLOAD_A]);
    expect(deleted()).toEqual([]);
  });

  const askProps = (overrides: {
    onAnswer?: () => Promise<void>;
    onDismiss?: () => Promise<void>;
  }) => ({
    kind: "ask_user" as const,
    projectId: "project-1",
    taskId: "task-1",
    question: {
      seq: 7,
      content: "Approach",
      questions: [{ content: "Approach", choices: ["First", "Second"] }],
      targetUser: null,
    },
    onAnswer: overrides.onAnswer ?? (() => Promise.resolve()),
    onDismiss: overrides.onDismiss ?? (() => Promise.resolve()),
  });

  it("deletes a pill removed from an ask_user answer once the answer persists", async () => {
    const { ownership, deleted } = memoryOwnership();
    hooks.ownership = ownership;
    const onAnswer = vi.fn(() => Promise.resolve());
    const props = askProps({ onAnswer });
    render(props);
    uploaded([UPLOAD_A, UPLOAD_B]);
    freeTextRow(render(props)).input.onChange(`Use ${uploadPill(UPLOAD_A)}`);
    clickable(render(props), "Answer").onClick();
    await flushMicrotasks();
    expect(onAnswer).toHaveBeenCalledOnce();
    expect(deleted()).toEqual([UPLOAD_B]);
  });

  it("deletes nothing when an ask_user answer fails", async () => {
    const { ownership, deleted } = memoryOwnership();
    hooks.ownership = ownership;
    const props = askProps({ onAnswer: () => Promise.reject(new Error("lost")) });
    render(props);
    uploaded([UPLOAD_A, UPLOAD_B]);
    freeTextRow(render(props)).input.onChange(`Use ${uploadPill(UPLOAD_A)}`);
    clickable(render(props), "Answer").onClick();
    await flushMicrotasks();
    expect(deleted()).toEqual([]);
    expect(ownership.owned()).toEqual([UPLOAD_B]);
  });
});

describe("TUI question answer lifetime", () => {
  it("clears option 3 when the next Approach request has only two options", () => {
    const onSubmit = vi.fn<(answers: WireQuestionAnswer[], requestId: string) => boolean>(
      () => true,
    );
    const props = {
      kind: "tui" as const,
      projectId: "project-1",
      taskId: "task-1",
      questions: questions(3),
      provideAnswersAck: null,
      connectionState: "open" as const,
      onSubmit,
    };
    button(render(props), "3Third").onClick();
    let tree = render(props);
    expect(button(tree, "Submit").disabled).toBe(false);
    button(tree, "Submit").onClick();
    expect(onSubmit).toHaveBeenCalledWith(
      [{ type: "selectOption", option: 3 }],
      expect.any(String),
    );
    const requestId = onSubmit.mock.calls[0]?.[1];
    if (typeof requestId !== "string") throw new Error("Answer request missing");
    render({ ...props, provideAnswersAck: { type: "ProvideAnswersAck", requestId, ok: true } });

    tree = render({ ...props, questions: questions(2) });
    expect(button(tree, "Submit").disabled).toBe(true);
    expect(button(tree, "1First").className).not.toContain("bg-primary/10");
    expect(button(tree, "2Second").className).not.toContain("bg-primary/10");
    expect(hooks.drafts.size).toBe(0);
  });

  it("keeps an identical question unanswered after a component remount", () => {
    const props = {
      kind: "tui" as const,
      projectId: "project-1",
      taskId: "task-1",
      questions: questions(3),
      provideAnswersAck: null,
      connectionState: "open" as const,
      onSubmit: vi.fn(() => true),
    };
    button(render(props), "3Third").onClick();
    expect(button(render(props), "Submit").disabled).toBe(false);
    hooks.states = [];
    expect(button(render(props), "Submit").disabled).toBe(true);
    expect(hooks.drafts.size).toBe(0);
  });

  it("keeps the durable ask_user answer across a component remount", () => {
    const props = {
      kind: "ask_user" as const,
      projectId: "project-1",
      taskId: "task-1",
      question: {
        seq: 7,
        content: "Approach",
        questions: [{ content: "Approach", choices: ["First", "Second", "Third"] }],
        targetUser: null,
      },
      onAnswer: () => Promise.resolve(),
      onDismiss: () => Promise.resolve(),
    };
    button(render(props), "3Third").onClick();
    hooks.states = [];
    expect(button(render(props), "Third").className).toContain("bg-primary/10");
    expect(hooks.drafts.get("question:task-1:7")?.get("chosen")).toEqual([
      [0, { number: 3, label: "Third" }],
    ]);
  });

  for (const outcome of ["refused", "lost"] as const) {
    it(`keeps a clear made while the answer was pending once the attempt is ${outcome}`, () => {
      const onSubmit = vi.fn<(answers: WireQuestionAnswer[], requestId: string) => boolean>(
        () => true,
      );
      const props = {
        kind: "tui" as const,
        projectId: "project-1",
        taskId: "task-1",
        questions: questions(2),
        provideAnswersAck: null,
        connectionState: "open" as const,
        onSubmit,
      };
      button(render(props), "1First").onClick();
      freeTextRow(render(props)).input.onChange("typed answer");
      let tree = render(props);
      expect(freeTextRow(tree).className).toContain("bg-primary/10");
      button(tree, "Submit").onClick();
      expect(onSubmit).toHaveBeenCalledWith(
        [{ type: "freeText", text: "typed answer" }],
        expect.any(String),
      );
      const requestId = onSubmit.mock.calls[0]?.[1];
      if (typeof requestId !== "string") throw new Error("Answer request missing");

      // The editor stays editable while the ack is pending.
      freeTextRow(render(props)).input.onChange("");
      const settled =
        outcome === "refused"
          ? {
              ...props,
              provideAnswersAck: {
                type: "ProvideAnswersAck" as const,
                requestId,
                ok: false,
                error: "Answer refused",
              },
            }
          : { ...props, connectionState: "reconnecting" as const };
      render(settled);
      tree = render(settled);
      expect(freeTextRow(tree).input.value).toBe("");
      expect(freeTextRow(tree).className).not.toContain("bg-primary/10");
      expect(button(tree, "First").className).toContain("bg-primary/10");
    });
  }
});

describe("document access answers", () => {
  it("a grant cites exactly the checked refs, then the note", () => {
    expect(documentAccessGrantAnswer(["unc://p/document/1", "unc://p/document/2"], "  ")).toBe(
      "Granted access to:\n- unc://p/document/1\n- unc://p/document/2",
    );
    expect(documentAccessGrantAnswer(["unc://p/document/1"], " Edit freely. ")).toBe(
      "Granted access to:\n- unc://p/document/1\n\nEdit freely.",
    );
  });

  it("a deny carries the note, or stands alone", () => {
    expect(documentAccessDenyAnswer("")).toBe("Access denied.");
    expect(documentAccessDenyAnswer("Not this one.")).toBe("Access denied.\n\nNot this one.");
  });

  it("opens a linked project's document through the shared link opener, by title and by ref", () => {
    openedLinks.length = 0;
    const ref = "unc://linked/document/1";
    beginRender();
    const tree = DocumentAccessPanel({
      projectId: "host-project",
      taskId: "task",
      question: {
        seq: 3,
        targetUser: "joe",
        documentAccess: {
          version: 1,
          documents: [{ ref, title: "API spec", documentId: "doc-b1" }],
          messages: ["Need it."],
        },
      },
      isPending: false,
      onAnswer: vi.fn(),
    });
    button(tree, "API spec").onClick();
    button(tree, ref).onClick();
    expect(openedLinks).toEqual([
      { kind: "unc", projectSlug: "linked", href: ref },
      { kind: "unc", projectSlug: "linked", href: ref },
    ]);
  });
});

describe("channel attachment question", () => {
  const githubUrl = "https://github.com/example/project/issues/14";
  const gitlabUrl = "https://gitlab.com/example/project/-/merge_requests/18";
  const issue = {
    host: "github.com",
    repoId: "123",
    provider: "github",
    targetKind: "issue",
    number: 14,
    title: "Export issue",
    ref: githubUrl,
    url: githubUrl,
  } as const;
  const mr = {
    host: "gitlab.com",
    repoId: "456",
    provider: "gitlab",
    targetKind: "pr",
    number: 18,
    title: "Export changes",
    ref: gitlabUrl,
    url: gitlabUrl,
  } as const;

  function usePanel() {
    const request = { version: 7, items: [issue, mr], messages: ["Please attach these."] };
    const question: BoundPendingQuestion = {
      id: "question-id",
      seq: 21,
      content: "Attach channels",
      targetUser: "joe",
      questions: [],
      documentAccess: null,
      channelAttachment: request,
      answerAction: { kind: "answer_question", ownerKind: "todo", ownerId: "question-id" },
      dismissAction: { kind: "dismiss_question", ownerKind: "todo", ownerId: "question-id" },
    };
    const scope = { projectId: "project-1", taskId: "task-1" };
    const askUser = usePendingAskUserQuestion({
      ...scope,
      events: [],
      sliceQuestion: question,
      todos: [],
      questionCommands: [],
    });
    return {
      question,
      render: (isPending = false) =>
        ChannelAttachmentPanel({
          ...scope,
          question: { ...question, channelAttachment: request },
          isPending,
          onAttach: (refs) => askUser.answer(question, ["Attached channels."], refs),
          onDismiss: () => askUser.dismiss(question, "Channel attachment dismissed."),
        }),
    };
  }

  function checkbox(tree: ReactNode, label: string) {
    const control = jsxNodes<ComponentProps<typeof Checkbox>>(tree).find(
      (node) => node.type === Checkbox && node.props["aria-label"] === label,
    );
    if (!control) throw new Error(`Missing channel checkbox: ${label}`);
    return control.props;
  }

  beforeEach(() => {
    questionCommands.answer.mockClear();
    questionCommands.dismiss.mockClear();
  });

  it("sends only the checked refs with the displayed request version", () => {
    const { render, question } = usePanel();
    const item = checkbox(render(), "Attach MR #18: Export changes");
    expect(item.checked).toBe(true);
    item.onCheckedChange?.(false, {} as Parameters<NonNullable<typeof item.onCheckedChange>>[1]);
    const tree = render();
    expect(checkbox(tree, "Attach MR #18: Export changes").checked).toBe(false);
    clickable(tree, "Attach (1)").onClick();
    expect(questionCommands.answer).toHaveBeenCalledExactlyOnceWith({
      projectId: "project-1",
      taskId: "task-1",
      todoSeq: 21,
      answers: ["Attached channels."],
      attachChannelRefs: [issue.ref],
      expectedChannelAttachmentVersion: 7,
      action: question.answerAction,
      commandId: expect.any(String) as string,
    });
    expect(questionCommands.dismiss).not.toHaveBeenCalled();
  });

  it("dismisses without attaching any refs, even with all items checked", () => {
    const { render, question } = usePanel();
    const tree = render();
    expect(clickable(tree, "Attach (2)").disabled).toBe(false);
    clickable(tree, "Dismiss").onClick();
    expect(questionCommands.answer).not.toHaveBeenCalled();
    expect(questionCommands.dismiss).toHaveBeenCalledExactlyOnceWith({
      projectId: "project-1",
      taskId: "task-1",
      todoSeq: 21,
      message: "Channel attachment dismissed.",
      action: question.dismissAction,
      commandId: expect.any(String) as string,
    });
  });
});

describe("Claude feedback alongside task status", () => {
  it("keeps agent identity, availability and submission state independent of the selected panel", async () => {
    const provideFeedback = vi
      .fn<ComponentProps<typeof FeedbackPanels>["provideFeedback"]>()
      .mockResolvedValueOnce("retry")
      .mockResolvedValue("submitted");
    const agents = ["worker", "validator", "coordinator"].map((wireName, i) => ({
      id: i + 1,
      wireName,
      runtimeId: wireName,
      executionGeneration: 2,
      spawnIncarnationId: crypto.randomUUID(),
    }));
    const surveys = agents.map(({ id, executionGeneration, spawnIncarnationId }) => ({
      id: "event-" + String(id),
      agentId: String(id),
      executionGeneration,
      spawnIncarnationId,
      request: { question: "Rate?", options: [{ key: "3", label: "Good" }] },
    }));
    const props = {
      agents,
      surveys,
      provideFeedback,
      dismissFeedback: vi.fn<ComponentProps<typeof FeedbackPanels>["dismissFeedback"]>(),
      hidden: false,
      disabled: false,
      connectedRuntimeIds: new Set(["validator", "coordinator"]),
      children: "Coordinator question",
    };
    const renderList = (input: typeof props) => {
      const tree = FeedbackPanels(input);
      expect(text(tree)).toContain(input.children);
      return jsxNodes<{ children?: ReactNode; name?: string }>(tree).filter(
        (n) => typeof n.type === "function" && n.props.name,
      );
    };
    const [worker, validator, coordinator] = renderList(props);
    if (!worker || !validator || !coordinator) throw new Error("Missing survey");
    expect(text(callChild(worker))).toContain("worker: Rate?");
    expect(button(callChild(worker), "Good").disabled).toBe(true);
    expect(text(callChild(coordinator))).toContain("coordinator: Rate?");
    const renderValidator = () => {
      hooks.index = 0;
      return callChild(validator);
    };
    expect(text(renderValidator())).toContain("validator: Rate?");
    button(renderValidator(), "Good").onClick();
    expect(button(renderValidator(), "Good").disabled).toBe(true);
    await flushMicrotasks();
    expect(text(renderValidator())).toContain("Try again");
    button(renderValidator(), "Good").onClick();
    await flushMicrotasks();
    expect(text(renderValidator())).toContain("validator: Rate?");
    expect(text(renderValidator())).toContain("Feedback submitted");
    expect(provideFeedback).toHaveBeenLastCalledWith({
      agentId: "2",
      executionGeneration: 2,
      spawnIncarnationId: agents[1]?.spawnIncarnationId,
      eventId: "event-2",
      option: "3",
    });
    const switched = {
      ...props,
      children: "Selected agent auth",
      connectedRuntimeIds: new Set(["worker", "validator"]),
    };
    const panels = renderList(switched);
    expect(panels[1]?.key).toBe(validator.key);
    const stepTwo = renderList({
      ...switched,
      surveys: surveys.map((s) =>
        s.agentId === "2"
          ? {
              ...s,
              id: "follow-up",
              request: { question: "Share?", options: [{ key: "n", label: "No" }] },
            }
          : s,
      ),
    });
    expect(stepTwo[1]?.key).not.toBe(validator.key);
    expect(stepTwo[0]?.key).toBe(worker.key);
    const [online, followUp] = stepTwo;
    if (!online || !followUp) throw new Error("Missing follow-up");
    expect(button(callChild(online), "Good").disabled).toBe(false);
    button(callChild(followUp), "No").onClick();
    expect(provideFeedback).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: "2", option: "n" }),
    );
    const afterRestart = renderList({
      ...switched,
      agents: agents.map((a) =>
        a.id === 2 ? { ...a, spawnIncarnationId: crypto.randomUUID() } : a,
      ),
    });
    expect(afterRestart.map((p) => p.props.name)).toEqual(["worker", "coordinator"]);
  });

  it("keeps one layout across answer states and dismisses every step at once", async () => {
    let settle: (outcome: "submitted") => void = () => undefined;
    const provideFeedback = vi
      .fn<ComponentProps<typeof FeedbackPanels>["provideFeedback"]>()
      .mockResolvedValueOnce("retry")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
    const dismissFeedback = vi
      .fn<ComponentProps<typeof FeedbackPanels>["dismissFeedback"]>()
      .mockResolvedValue("retry");
    const agent = {
      id: 7,
      wireName: "worker",
      runtimeId: "runtime-1",
      executionGeneration: 1,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const step = {
      agentId: "7",
      executionGeneration: 1,
      spawnIncarnationId: agent.spawnIncarnationId,
    };
    const quality = {
      ...step,
      id: "01M9SR5J6VJA675M00YNGZYQFQ",
      request: {
        question: "How is Claude doing this session? (optional)",
        options: [
          { key: "1", label: "Bad" },
          { key: "3", label: "Good" },
          { key: "0", label: "Dismiss" },
        ],
      },
    };
    const share = {
      ...step,
      id: "01M9SR5J6VJA675M00YNGZYQFR",
      request: {
        question: "Can Anthropic look at your session transcript?",
        options: [
          { key: "y", label: "Yes" },
          { key: "n", label: "No" },
          { key: "d", label: "Don't ask again" },
        ],
      },
    };
    const panelFor = (survey: typeof quality, connected: ReadonlySet<string>) => {
      const [panel] = jsxNodes<{ children?: ReactNode; name?: string }>(
        FeedbackPanels({
          agents: [agent],
          surveys: [survey],
          provideFeedback,
          dismissFeedback,
          hidden: false,
          disabled: false,
          connectedRuntimeIds: connected,
        }),
      ).filter((n) => typeof n.type === "function" && n.props.name);
      if (!panel) throw new Error("Missing survey");
      return () => {
        hooks.index = 0;
        return callChild(panel);
      };
    };
    // Element types and classes only: the views differ in text and enablement, never in rows.
    const layout = (node: ReactNode): string[] =>
      Children.toArray(node).flatMap((child) =>
        isValidElement<{ children?: ReactNode; className?: string }>(child)
          ? [
              `${String(child.type)}.${child.props.className ?? ""}`,
              ...layout(child.props.children),
            ]
          : [],
      );

    const render = panelFor(quality, new Set(["runtime-1"]));
    const ready = render();
    expect(text(ready).match(/Dismiss/g)).toHaveLength(1);
    button(ready, "Good").onClick();
    const sending = render();
    expect(text(sending)).toContain("Sending");
    expect(button(sending, "Good").disabled).toBe(true);
    expect(button(sending, "Dismiss").disabled).toBe(true);
    await flushMicrotasks();
    const retry = render();
    expect(text(retry)).toContain("Try again");
    expect(button(retry, "Dismiss").disabled).toBe(false);
    button(retry, "Good").onClick();
    settle("submitted");
    await flushMicrotasks();
    const submitted = render();
    expect(text(submitted)).toContain("Feedback submitted");
    expect(button(submitted, "Good")["aria-pressed"]).toBe(true);
    for (const view of [sending, retry, submitted]) expect(layout(view)).toEqual(layout(ready));
    expect(provideFeedback).toHaveBeenLastCalledWith({ ...step, eventId: quality.id, option: "3" });

    // A confirmed answer holds Dismiss too.
    expect(button(submitted, "Dismiss").disabled).toBe(true);
    button(render(), "Dismiss").onClick();
    expect(render()).not.toBeNull();
    expect(dismissFeedback).not.toHaveBeenCalled();

    hooks.states = [];
    const renderFresh = panelFor(quality, new Set(["runtime-1"]));
    button(renderFresh(), "Dismiss").onClick();
    expect(renderFresh()).toBeNull();
    await flushMicrotasks();
    expect(renderFresh()).toBeNull();
    expect(dismissFeedback).toHaveBeenCalledExactlyOnceWith({ ...step, eventId: quality.id });
    expect(provideFeedback).not.toHaveBeenCalledWith(expect.objectContaining({ option: "0" }));

    // A step without its own Dismiss gets one, usable while the runtime is away.
    hooks.states = [];
    const renderShare = panelFor(share, new Set());
    expect(button(renderShare(), "Yes").disabled).toBe(true);
    expect(button(renderShare(), "Dismiss").disabled).toBe(false);
    button(renderShare(), "Dismiss").onClick();
    expect(renderShare()).toBeNull();
    expect(dismissFeedback).toHaveBeenLastCalledWith({ ...step, eventId: share.id });
  });
});
