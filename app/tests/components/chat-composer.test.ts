import { EditorState, TextSelection, type Transaction } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { Children, isValidElement, type ComponentProps, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../helpers/client-commands";
import { headlessMilkdown, type HeadlessMilkdown } from "../helpers/milkdown-headless";
import { buildReferenceSections, flattenMentionSections } from "@/components/mention-rows";
import {
  forgeChannelRefsIn,
  forgeItemPillSchema,
  forgeItemPillKeymap,
  insertForgeItemPill,
} from "@/lib/milkdown-forge-item-pill";
import { mentionQueryRange } from "@/lib/milkdown-mention";
import type { MilkdownComposerHandle } from "@/components/milkdown-editor";
import { ComposerUploadOwnership, type OwnershipStorage } from "@/lib/composer-upload-ownership";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    memo: <T>(component: T) => component,
    useCallback: <T>(callback: T) => callback,
    useEffect: vi.fn(),
    useLayoutEffect: vi.fn(),
    useInsertionEffect: (effect: () => void) => {
      effect();
    },
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
  };
});
vi.mock("@/components/milkdown-editor", () => ({ MilkdownEditor: vi.fn() }));
vi.mock("@/components/composer-add-menu", () => ({
  ComposerAddMenu: vi.fn(),
  useWireframeInsert: () => ({ open: vi.fn(), openNew: vi.fn(), element: null }),
}));
vi.mock("@/components/paperclip-button", () => ({ PaperclipButton: vi.fn() }));
vi.mock("@/components/prose-input", () => ({
  useProseUploads: () => ({ enabled: false, pending: false, onFiles: vi.fn() }),
}));
vi.mock("@/contexts/user-prefs", () => ({ useEnterSubmits: () => false }));
vi.mock("@/hooks/use-file-drop", () => ({
  useFileDrop: () => ({ isDragging: false, dropRef: vi.fn() }),
}));
const route = vi.hoisted(() => ({ taskId: "task-1" }));
vi.mock("@/components/task-chat-view", () => ({ TaskChatView: () => null }));
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({ projectId: "project-1", taskId: route.taskId, taskStatus: "ready" }),
}));
vi.mock("@/contexts/task-navigation", async (original) => ({
  ...(await original<typeof import("@/contexts/task-navigation")>()),
  useTaskNavigationDestination: () => null,
}));
vi.mock("@/hooks/use-mark-task-seen", () => ({ useMarkTaskSeen: vi.fn() }));
const ownershipState = vi.hoisted(() => ({ current: null as ComposerUploadOwnership | null }));
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => ownershipState.current,
}));

import { useEventCallback } from "@/hooks/use-event-callback";
import { TaskRoute } from "@/components/task-route";
import { TaskChatView } from "@/components/task-chat-view";
import { ChatComposer, focusedComposerEditor } from "@/components/chat-composer";
import { MilkdownEditor } from "@/components/milkdown-editor";

function findEditor(node: ReactNode): ComponentProps<typeof MilkdownEditor> {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === MilkdownEditor) return child.props as ComponentProps<typeof MilkdownEditor>;
    if (child.props.children) {
      try {
        return findEditor(child.props.children);
      } catch {
        /* Continue through siblings. */
      }
    }
  }
  throw new Error("Composer editor missing");
}

function useComposer(
  text: string,
  onSend: ComponentProps<typeof ChatComposer>["onSend"],
  liveEditor?: Pick<MilkdownComposerHandle, "getMarkdown" | "getChannelSubmission" | "clear">,
) {
  const clearDraft = vi.fn();
  const tree = ChatComposer({
    projectId: "project-1",
    draft: text,
    setDraft: vi.fn(),
    clearDraft,
    registerLiveDraft: vi.fn(),
    takeDraftFocusRestore: () => false,
    onSend: useEventCallback(onSend),
    sending: false,
    placeholder: "Message",
    sendTestId: "task-chat-send",
    clearTestId: "task-chat-clear",
  });
  const editorProps = findEditor(tree);
  const editor: MilkdownComposerHandle = {
    getMarkdown: vi.fn(() => text),
    roundTrip: vi.fn((markdown: string) => markdown),
    focus: vi.fn(),
    clear: vi.fn(),
    insertParagraphAtStart: () => false,
    ...liveEditor,
  };
  if (!editorProps.composerRef || !editorProps.onMetaEnter)
    throw new Error("Composer handle missing");
  editorProps.composerRef.current = editor;
  return {
    submit: editorProps.onMetaEnter,
    attachesChannels: editorProps.attachesChannels,
    clear: editorProps.onUndoAll,
    editor,
    clearDraft,
    unmountEditor: () => {
      if (editorProps.composerRef) editorProps.composerRef.current = null;
    },
  };
}

describe("composer persistence", () => {
  it("returns focus to the editor when clearing removes the toolbar button", () => {
    const state = useComposer("The message", () => Promise.resolve(true));
    state.clear?.();
    expect(state.editor.clear).toHaveBeenCalledOnce();
    expect(state.editor.focus).toHaveBeenCalledOnce();
    expect(state.clearDraft).toHaveBeenCalledOnce();
  });

  it("clears only after device persistence succeeds", async () => {
    const save = deferred<boolean>();
    const onSend = vi.fn(() => save.promise);
    const state = useComposer("The message [Handbook](unc://docs/document/1)", onSend);
    state.submit();
    expect(onSend).toHaveBeenCalledWith("The message [Handbook](unc://docs/document/1)");
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.editor.clear).not.toHaveBeenCalled();
    save.resolve(true);
    await save.promise;
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(state.editor.clear).toHaveBeenCalledOnce();
  });

  it("preserves edits made while persistence is pending", async () => {
    const save = deferred<boolean>();
    const state = useComposer("The message", () => save.promise);
    state.submit();
    vi.mocked(state.editor.getMarkdown).mockReturnValue("The message and the next thought");
    save.resolve(true);
    await save.promise;
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.editor.clear).not.toHaveBeenCalled();
  });

  it("keeps the editor and draft when storage refuses the command", async () => {
    const state = useComposer("The message", () => Promise.resolve(false));
    state.submit();
    await Promise.resolve();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.editor.clear).not.toHaveBeenCalled();
  });
});

describe("Send press focus", () => {
  interface Focusable {
    closest(selector: string): object | null;
  }
  const element = (inEditor: boolean): Focusable => ({
    closest: (selector) => (inEditor && selector === ".ProseMirror" ? {} : null),
  });
  const composerOf = (...children: Focusable[]) => ({
    contains: (node: Focusable) => children.includes(node),
  });

  it("finds the composer's editor when it holds focus", () => {
    const editor = element(true);
    expect(focusedComposerEditor(composerOf(editor), editor)).toBe(editor);
  });

  it("leaves a keyboard-focused Send alone, refused or not", () => {
    const send = element(false);
    expect(focusedComposerEditor(composerOf(send), send)).toBeNull();
  });

  it("leaves focus outside the composer, such as the task title, alone", () => {
    const title = element(true);
    expect(focusedComposerEditor(composerOf(), title)).toBeNull();
    expect(focusedComposerEditor(null, title)).toBeNull();
  });
});

describe("composer upload ownership", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  function memoryOwnership() {
    const values = new Map<string, string>();
    const storage: OwnershipStorage = {
      get: (key) => values.get(key) ?? null,
      set: (key, value) => values.set(key, value),
      remove: (key) => values.delete(key),
    };
    const deleteUploads = vi.fn((ids: readonly string[]) => Promise.resolve(ids));
    return {
      ownership: new ComposerUploadOwnership("chat:task", storage, deleteUploads),
      deleteUploads,
    };
  }

  it("deletes nothing unsent when the editor unmounts before persistence resolves", async () => {
    const { ownership, deleteUploads } = memoryOwnership();
    ownershipState.current = ownership;
    try {
      ownership.add([A, B]);
      const save = deferred<boolean>();
      const state = useComposer(`Sent [a.png](upload://${A})`, () => save.promise);
      state.submit();
      // Undo restored B into the editor, then the plan panel unmounted it; the
      // draft with B lives on in storage.
      vi.mocked(state.editor.getMarkdown).mockReturnValue(`Next [b.png](upload://${B})`);
      state.unmountEditor();
      save.resolve(true);
      await save.promise;
      await Promise.resolve();
      expect(deleteUploads).not.toHaveBeenCalled();
      expect(ownership.owned()).toEqual([B]);
      expect(state.clearDraft).not.toHaveBeenCalled();
    } finally {
      ownershipState.current = null;
    }
  });
});

describe("event callback return values", () => {
  it("forwards the exact promise from an async handler", () => {
    const save = deferred<boolean>();
    const handler = useEventCallback((text: string) => {
      expect(text).toBe("message");
      return save.promise;
    });
    expect(handler("message")).toBe(save.promise);
  });

  it("forwards synchronous handler results", () => {
    const handler = useEventCallback((value: number) => value + 1);
    expect(handler(2)).toBe(3);
  });
});

describe("forge channel composer submission", () => {
  const github = {
    provider: "github",
    host: "github.com",
    repoId: "321",
    targetKind: "issue",
    number: 17,
    url: "https://github.com/example/project/issues/17",
    title: "Track validation",
    updatedAt: "2026-11-25T10:00:00Z",
  } as const;
  const gitlab = {
    provider: "gitlab",
    host: "gitlab.com",
    repoId: "654",
    targetKind: "pr",
    number: 42,
    url: "https://gitlab.com/example/project/-/merge_requests/42",
    title: "Merge the change",
    updatedAt: "2026-11-25T09:00:00Z",
  } as const;

  function createLiveDoc(milkdown: HeadlessMilkdown, markdown: string) {
    let state = EditorState.create({ doc: milkdown.parse(markdown) });
    const getMarkdown = () => milkdown.serialize(state.doc).trimEnd();
    const view = {
      get state() {
        return state;
      },
      dispatch(tr: Transaction) {
        state = state.apply(tr);
      },
    } as EditorView;
    return {
      view,
      editor: {
        getMarkdown,
        getChannelSubmission: () => ({
          text: getMarkdown(),
          channelRefs: forgeChannelRefsIn(state.doc),
        }),
        clear: vi.fn(() => {
          state = EditorState.create({ doc: milkdown.parse("") });
        }),
      },
    };
  }

  function useLiveComposer(milkdown: HeadlessMilkdown, markdown: string) {
    const { view, editor } = createLiveDoc(milkdown, markdown);
    const onSend = vi.fn<ComponentProps<typeof ChatComposer>["onSend"]>(() =>
      Promise.resolve(true),
    );
    const composer = useComposer(markdown, onSend, editor);
    return {
      ...composer,
      onSend,
      pick(item: typeof github | typeof gitlab, caret: number) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret)));
        const range = mentionQueryRange(view.state);
        if (range?.trigger !== "#") throw new Error("Missing # trigger at caret");
        const [row] = flattenMentionSections(
          buildReferenceSections({
            forgeItems: [item],
            category: "channels",
            hasForge: true,
            hasRepo: false,
            hasUploads: false,
            query: "",
            now: new Date(0),
          }),
        );
        if (!row?.forgeItem) throw new Error("Missing Channels picker result");
        expect(
          insertForgeItemPill(view, range, {
            ...row.forgeItem,
            url: row.url,
            label: row.text,
          }),
        ).toBe(true);
      },
      deletePillAt(pos: number) {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
        const plugin = forgeItemPillKeymap.plugin();
        return plugin.props.handleKeyDown?.call(plugin, view, { key: "Delete" } as KeyboardEvent);
      },
      typeAtStart(text: string) {
        view.dispatch(view.state.tr.insertText(text, 1));
      },
    };
  }

  it("sends GitHub and GitLab picks as Markdown links with deduplicated typed refs", async () => {
    const milkdown = await headlessMilkdown(forgeItemPillSchema());
    const composer = useLiveComposer(milkdown, "#a #b #c");
    expect(composer.attachesChannels).toBe(true);
    composer.pick(github, 9);
    composer.pick(gitlab, 6);
    composer.pick(github, 3);
    composer.submit();

    const [call] = composer.onSend.mock.calls;
    expect(call?.[1]).toEqual([
      { host: "github.com", repoId: "321", targetKind: "issue", number: 17 },
      { host: "gitlab.com", repoId: "654", targetKind: "pr", number: 42 },
    ]);
    expect(call?.[0]?.match(/\[[^\]]+\]\([^)]+\)/g)).toEqual([
      "[#17 Track validation](https://github.com/example/project/issues/17)",
      "[#42 Merge the change](https://gitlab.com/example/project/-/merge_requests/42)",
      "[#17 Track validation](https://github.com/example/project/issues/17)",
    ]);
    await Promise.resolve();
    expect(composer.editor.clear).toHaveBeenCalledOnce();
    composer.typeAtStart("Follow-up");
    composer.submit();
    expect(composer.onSend).toHaveBeenLastCalledWith("Follow-up");
  });

  it("sends no channel refs after the picked pill is deleted", async () => {
    const milkdown = await headlessMilkdown([...forgeItemPillSchema(), forgeItemPillKeymap]);
    const composer = useLiveComposer(milkdown, "Continue #a");
    composer.pick(github, 12);
    expect(composer.deletePillAt(10)).toBe(true);
    composer.submit();
    expect(composer.onSend).toHaveBeenCalledExactlyOnceWith("Continue");
  });

  it("treats a pasted forge URL and a draft's serialized pill link as plain links", async () => {
    const milkdown = await headlessMilkdown(forgeItemPillSchema());
    const composer = useLiveComposer(
      milkdown,
      `See ${gitlab.url} and [#17 Track validation](${github.url})`,
    );
    composer.submit();
    expect(composer.onSend).toHaveBeenCalledOnce();
    const [call] = composer.onSend.mock.calls;
    expect(call).toHaveLength(1);
    expect(call?.[0]).toContain(gitlab.url);
    expect(call?.[0]).toContain(github.url);
  });

  it("remounts task chat on task switch rather than carrying live pill intent across tasks", async () => {
    const milkdown = await headlessMilkdown(forgeItemPillSchema());
    function taskChatKey(taskId: string) {
      route.taskId = taskId;
      const tree = TaskRoute();
      if (!isValidElement<{ children?: ReactNode }>(tree)) throw new Error("Missing task route");
      const chat = tree.props.children;
      if (!isValidElement(chat) || chat.type !== TaskChatView) throw new Error("Missing task chat");
      return chat.key;
    }
    expect(taskChatKey("task-1")).toBe("task-1");
    const first = useLiveComposer(milkdown, "#a");
    first.pick(github, 3);
    expect(taskChatKey("task-2")).toBe("task-2");
    first.unmountEditor();
    const next = useLiveComposer(milkdown, "Different task");
    next.submit();
    expect(next.onSend).toHaveBeenCalledExactlyOnceWith("Different task");
    route.taskId = "task-1";
  });
});
