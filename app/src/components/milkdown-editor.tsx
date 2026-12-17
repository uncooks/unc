"use client";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { useEventCallback } from "@/hooks/use-event-callback";
import {
  Editor,
  rootCtx,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  commandsCtx,
  parserCtx,
  prosePluginsCtx,
  serializerCtx,
} from "@milkdown/kit/core";
import type { MilkdownPlugin } from "@milkdown/kit/ctx";
import { undoDepth as _undoDepth } from "@milkdown/kit/prose/history";
import type { EditorState } from "@milkdown/kit/prose/state";
// undoDepth is typed as returning `any`; cast to number for safe usage.
const undoDepth = _undoDepth as (state: EditorState) => number;
import { Selection, TextSelection } from "@milkdown/kit/prose/state";
import { useEscapeWithin } from "@/hooks/use-escape-within";
import { claimDroppedFiles, droppedFilesClaimed } from "@/hooks/use-file-drop";
import type { EditorView } from "@milkdown/kit/prose/view";
import { Milkdown, MilkdownProvider, useEditor } from "@milkdown/react";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import { listener, listenerCtx } from "@milkdown/kit/plugin/listener";
import { clipboard } from "@milkdown/kit/plugin/clipboard";
import { history } from "@milkdown/kit/plugin/history";
import { trailing } from "@milkdown/kit/plugin/trailing";
import { cursor } from "@milkdown/kit/plugin/cursor";
import {
  clearTextInCurrentBlockCommand,
  setBlockTypeCommand,
  wrapInBlockTypeCommand,
  addBlockTypeCommand,
  headingSchema,
  bulletListSchema,
  orderedListSchema,
  blockquoteSchema,
  codeBlockSchema,
  hrSchema,
  toggleLinkCommand,
} from "@milkdown/kit/preset/commonmark";
import { slashFactory, SlashProvider } from "@milkdown/kit/plugin/slash";
import { tooltipFactory, TooltipProvider } from "@milkdown/kit/plugin/tooltip";
import {
  Code,
  Eraser,
  Heading1,
  Heading2,
  Link,
  List,
  ListChecks,
  ListOrdered,
  type LucideIcon,
  Minus,
  PanelsTopLeft,
  Paperclip,
  TextQuote,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useProjectSlug } from "@/contexts/project-slugs";
import type { ForgeChannelRef } from "@/lib/forge-channel-ref";
import {
  forgeChannelRefsIn,
  forgeItemPillKeymap,
  forgeItemPillSchema,
} from "@/lib/milkdown-forge-item-pill";
import { mentionArmedPlugin, mentionFactory } from "@/lib/milkdown-mention";
import {
  isNoopViewUpdate,
  MenuDismissal,
  milkdownPopoverPositioning,
} from "@/lib/milkdown-floating";
import { softBreakSchema } from "@/lib/milkdown-hardbreak-schema";
import { untitledImageSchema } from "@/lib/milkdown-image-schema";
import { webkitCaretPlugin } from "@/lib/milkdown-webkit-caret";
import { customProtocolLinkSchema, linkMarkView } from "@/lib/milkdown-link-schema";
import type { RepositoryFileLinks, RepositoryFileSource } from "@/lib/task-repository-pair";
import {
  insertRefPills,
  type RefPillInput,
  refPillPlugins,
  setRefPillContext,
  setFileLinksInert,
  refsRemovedCtx,
} from "@/lib/milkdown-ref-pill";
import {
  addUploadPlaceholders,
  releaseUploadReservation,
  reserveUploadPosition,
  resolveUploadPlaceholder,
  uploadPlaceholderProse,
} from "@/lib/milkdown-upload-placeholder";
import { codeBlockKeymapPlugin } from "@/lib/milkdown-code-block";
import { submitKeymapPlugin } from "@/lib/milkdown-submit-keymap";
import { createValueSwapTransaction } from "@/lib/milkdown-value-swap";
import { EchoGate, liveEmptiness, markdownChangeEmitter } from "@/lib/milkdown-change-emitter";
import { flushPendingDomSelection } from "@/lib/milkdown-pending-selection";
import { MentionBridge, MentionPopover } from "@/components/mention-popover";
import { MENTION_POPOVER_CLASS } from "@/components/mention-rows";
import { useCustomLinkInterceptor } from "@/hooks/use-custom-link-interceptor";
import { useAppUrlRefContext } from "@/hooks/use-app-url-ref-context";
import { appUrlRefCtx } from "@/lib/milkdown-ref-input";
import { useCommentLayer } from "@/components/comments/comment-layers";
import "./milkdown-editor.css";

// ---------------------------------------------------------------------------
// Slash menu
// ---------------------------------------------------------------------------

type SlashCtx = Parameters<Parameters<Editor["action"]>[0]>[0];

interface SlashItem {
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  /** Runs with the typed `/` already removed and the editor focused. */
  onRun: (ctx: SlashCtx) => void;
}

interface SlashSection {
  label: string;
  items: SlashItem[];
}

/**
 * The block formats `/` offers. Heading 3 stays a typed `###` only, so the
 * whole menu fits one screen.
 */
const formatItems: SlashItem[] = [
  {
    label: "Heading 1",
    icon: Heading1,
    shortcut: "#",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(setBlockTypeCommand.key, {
        nodeType: headingSchema.type(ctx),
        attrs: { level: 1 },
      });
    },
  },
  {
    label: "Heading 2",
    icon: Heading2,
    shortcut: "##",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(setBlockTypeCommand.key, {
        nodeType: headingSchema.type(ctx),
        attrs: { level: 2 },
      });
    },
  },
  {
    label: "Bullet list",
    icon: List,
    shortcut: "-",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(wrapInBlockTypeCommand.key, { nodeType: bulletListSchema.type(ctx) });
    },
  },
  {
    label: "Ordered list",
    icon: ListOrdered,
    shortcut: "1.",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(wrapInBlockTypeCommand.key, { nodeType: orderedListSchema.type(ctx) });
    },
  },
  {
    label: "Blockquote",
    icon: TextQuote,
    shortcut: ">",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(wrapInBlockTypeCommand.key, { nodeType: blockquoteSchema.type(ctx) });
    },
  },
  {
    label: "Code block",
    icon: Code,
    shortcut: "```",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(setBlockTypeCommand.key, { nodeType: codeBlockSchema.type(ctx) });
    },
  },
  {
    label: "Divider",
    icon: Minus,
    shortcut: "---",
    onRun: (ctx) => {
      const cmds = ctx.get(commandsCtx);
      cmds.call(clearTextInCurrentBlockCommand.key);
      cmds.call(addBlockTypeCommand.key, { nodeType: hrSchema.type(ctx) });
    },
  },
];

/**
 * What a composer needs from its editor that React state cannot give it in
 * time. See the `composerRef` prop.
 */
/**
 * Inserts at the caret. A string is Markdown, parsed and inserted (a trailing
 * space survives). An array inserts one pill per ref with a literal label,
 * each followed by a space, replacing any selection.
 */
export interface InsertRef {
  (ref: string | readonly RefPillInput[]): void;
  /**
   * One pending pill per label at the caret: a spinner and the filename,
   * outside the document's Markdown. Each handle settles its own pill.
   */
  pending: (labels: readonly string[]) => PendingRef[];
}

/** A pending pill shown while its file uploads. */
export interface PendingRef {
  /**
   * Put `ref`'s pill where the pending pill is. False when the pending pill is
   * gone (its text was deleted or the editor unmounted) and the caller has to
   * place the ref itself.
   */
  resolve: (ref: RefPillInput) => boolean;
  /** Remove the pending pill: the upload failed. */
  cancel: () => void;
}

/**
 * How an editable editor names itself to assistive tech and to `getByLabel`,
 * `getByRole("textbox")` and `<label htmlFor>`. Applied to the ProseMirror
 * element, which is what holds focus; a read-only editor carries none of it.
 */
export interface MilkdownFieldProps {
  /** Suspend input while keeping the editor and its editing plugins mounted. */
  readOnly?: boolean;
  /** `id` of the ProseMirror element, for `<label htmlFor>`. */
  id?: string;
  ariaLabel?: string;
  ariaLabelledBy?: string;
  /** Sets `aria-required`. Blocking a blank submit is the caller's job. */
  required?: boolean;
  /**
   * Escape with no popover open. Handled Escapes stop propagating, so a drawer
   * or dialog around the editor stays open. The mention popover consumes an
   * Escape that closes it before this runs.
   */
  onEscape?: () => void;
  /**
   * The user's "Enter sends" preference: with `onMetaEnter` set, Enter submits
   * and Alt+Enter starts a new line. See `lib/milkdown-submit-keymap.ts`.
   */
  enterSubmits?: boolean;
}

export interface MilkdownComposerHandle {
  /** The document, serialised as it stands right now. */
  getMarkdown: () => string;
  /** Present on chat editors that can insert channel attachments. */
  getChannelSubmission?: () => { text: string; channelRefs: ForgeChannelRef[] };
  /**
   * `markdown` parsed and serialised by this editor's own pipeline: the
   * spelling the editor would give the same text if nobody touched it.
   */
  roundTrip: (markdown: string) => string;
  /**
   * Focus the editable document after its owning composer moves or remounts.
   * `"end"` also puts the caret after the last character.
   */
  focus: (at?: "end") => void;
  /** Replace the document synchronously when moving a shared draft between editors. */
  setMarkdown?: (markdown: string) => void;
  /** Empty the document in the caller's own turn, not on a later render. */
  clear: () => void;
  /**
   * Open an empty paragraph at the top of the document, put the caret in it and
   * focus. Markdown has no leading blank line, so a caller that wants the caret
   * above prefilled text asks the editor. False when the editor is not ready.
   */
  insertParagraphAtStart: () => boolean;
}

// Mutable ref holder: created once per editor, shared between config and SlashMenu.
export class SlashBridge {
  provider: SlashProvider | null = null;
}

/**
 * What the `/` menu's Insert group can do in this editor. Each action is
 * offered only when its handler is there; the handlers are read at run time,
 * so they need not be stable.
 */
export interface SlashInsertActions {
  /** Opens the file picker; the files go to the editor's `onFiles`. */
  uploadFile?: () => void;
  newWireframe?: () => void;
  /** Hands the `/` over to the `#` reference menu. */
  reference?: boolean;
}

function slashSections(insert: SlashInsertActions): SlashSection[] {
  const insertItems: SlashItem[] = [];
  const { uploadFile, newWireframe } = insert;
  if (uploadFile) {
    insertItems.push({
      label: "Upload file",
      icon: Paperclip,
      // The files land where the `/` was, not wherever the caret is once the
      // picker closes: a tap or a mobile browser's refocus can move it.
      onRun: (ctx) => {
        const view = ctx.get(editorViewCtx);
        view.dispatch(reserveUploadPosition(view.state));
        uploadFile();
      },
    });
  }
  if (newWireframe) {
    insertItems.push({ label: "New wireframe", icon: PanelsTopLeft, onRun: newWireframe });
  }
  if (insert.reference) {
    insertItems.push({
      label: "Reference…",
      icon: ListChecks,
      shortcut: "#",
      // A typed `#` opens the reference menu: the same edit, so the same menu.
      onRun: (ctx) => {
        const view = ctx.get(editorViewCtx);
        view.dispatch(view.state.tr.insertText("#"));
      },
    });
  }
  return [
    ...(insertItems.length > 0 ? [{ label: "Insert", items: insertItems }] : []),
    { label: "Format", items: formatItems },
  ];
}

function stopPress(event: React.PointerEvent | React.MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

function SlashMenu({
  getEditor,
  slashBridge,
  insert,
}: {
  getEditor: () => Editor | undefined;
  slashBridge: SlashBridge;
  insert: SlashInsertActions;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState(false);
  // An open menu holds a review surface's primary action, like any other popover.
  useCommentLayer(show);
  const [selected, setSelected] = useState(0);
  const selectedRef = useRef(0);
  const bridgeRef = useRef(slashBridge);
  const dismissalRef = useRef(new MenuDismissal());
  const { uploadFile, newWireframe, reference } = insert;
  const sections = useMemo(
    () => slashSections({ uploadFile, newWireframe, reference }),
    [uploadFile, newWireframe, reference],
  );
  const items = useMemo(() => sections.flatMap((section) => section.items), [sections]);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });

  useEffect(() => {
    const el = menuRef.current;
    if (!el) return;

    const dismissal = dismissalRef.current;
    const provider: SlashProvider = new SlashProvider({
      content: el,
      trigger: "/",
      debounce: 50,
      ...milkdownPopoverPositioning(),
      // Milkdown's own check (the text before the caret ends in the trigger),
      // refused for the state an Escape dismissed.
      shouldShow: (view) =>
        !dismissal.holds(view.state) && provider.getContent(view)?.at(-1) === "/",
    });
    provider.onShow = () => {
      setShow(true);
      setSelected(0);
      selectedRef.current = 0;
    };
    provider.onHide = () => {
      setShow(false);
    };
    const bridge = bridgeRef.current;
    bridge.provider = provider;

    return () => {
      provider.destroy();
      bridge.provider = null;
    };
  }, []);

  const run = useCallback(
    (item: SlashItem) => {
      const editor = getEditor();
      if (!editor) return;

      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const { dispatch, state } = view;
        const { tr, selection } = state;
        dispatch(tr.deleteRange(selection.from - 1, selection.from));
        view.focus();
        item.onRun(ctx);
      });
      bridgeRef.current.provider?.hide();
    },
    [getEditor],
  );

  // `size` caps the menu against the space the caret leaves, so on a short
  // window it scrolls — keep the row Enter would run in that scrollport.
  useEffect(() => {
    if (!show) return;
    menuRef.current
      ?.querySelector(`[data-slash-index="${String(selected)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [show, selected]);

  // Keyboard navigation — capture: true to intercept before ProseMirror
  useEffect(() => {
    if (!show) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const count = itemsRef.current.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelected((prev) => {
          const next = prev < count - 1 ? prev + 1 : 0;
          selectedRef.current = next;
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelected((prev) => {
          const next = prev > 0 ? prev - 1 : count - 1;
          selectedRef.current = next;
          return next;
        });
      } else if (e.key === "Enter") {
        e.preventDefault();
        const item = itemsRef.current[selectedRef.current];
        if (item) run(item);
      } else if (e.key === "Escape") {
        e.preventDefault();
        const state = getEditor()?.action((ctx) => ctx.get(editorViewCtx).state);
        if (state) dismissalRef.current.dismiss(state);
        bridgeRef.current.provider?.hide();
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [show, run, getEditor]);

  let index = 0;
  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Insert or format"
      data-testid="slash-menu"
      // `fixed` matters twice over: without a position the coordinates
      // floating-ui writes are inert and the menu sits in the composer's flow,
      // inflating it. `invisible` rather than `hidden` because SlashProvider
      // measures this element before `onShow` renders it — a `display: none`
      // box measures 0x0 and `flip()` has nothing to work with. The `#` menu's
      // surface and rows, so the two read as one family.
      className={cn(MENTION_POPOVER_CLASS, "w-75", !show && "invisible pointer-events-none")}
    >
      {sections.map((section) => (
        <div key={section.label} role="group" aria-label={section.label} className="not-first:mt-1">
          <div className="sect px-2.5 pt-1.5 pb-1">{section.label}</div>
          {section.items.map((item) => {
            const i = index++;
            const Icon = item.icon;
            return (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                data-slash-index={i}
                className={cn("itm w-full min-w-0 outline-none", i === selected && "sel")}
                onMouseMove={() => {
                  setSelected(i);
                  selectedRef.current = i;
                }}
                // The press must not reach the editor. Its default would take
                // focus from it, and the editor's surface handler (React
                // bubbling follows the component tree, though Milkdown moved
                // this element) would put the caret under the press. Cancelling
                // pointerdown also drops a touch's compatibility mousedown.
                onPointerDown={stopPress}
                onMouseDown={stopPress}
                // Activation waits for the click, so on touch no click is left
                // over to land on the editor once the menu hides.
                onClick={() => {
                  run(item);
                }}
              >
                <Icon aria-hidden />
                <span className="min-w-0 truncate">{item.label}</span>
                {item.shortcut && (
                  <span className="ml-auto font-mono text-12 text-t3">{item.shortcut}</span>
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Selection toolbar (tooltip)
// ---------------------------------------------------------------------------

class TooltipBridge {
  provider: TooltipProvider | null = null;
}

function SelectionToolbar({
  getEditor,
  tooltipBridge,
}: {
  getEditor: () => Editor | undefined;
  tooltipBridge: TooltipBridge;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [show, setShow] = useState(false);
  // An open toolbar holds its review surface's shortcut, like the pickers.
  useCommentLayer(show);
  const [mode, setMode] = useState<"buttons" | "link-input">("buttons");
  const [linkUrl, setLinkUrl] = useState("");
  const savedSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const suppressHideRef = useRef(false);
  const bridgeRef = useRef(tooltipBridge);
  const inputRef = useRef<HTMLInputElement>(null);
  const getEditorRef = useRef(getEditor);
  useEffect(() => {
    getEditorRef.current = getEditor;
  });

  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;

    const provider = new TooltipProvider({
      content: el,
      debounce: 200,
      // Fixed, like the slash and mention menus: the provider mounts the
      // toolbar next to the editor, and comment cards, composers and diff panes
      // wrap that in scrollers that would clip an absolutely positioned one.
      floatingUIOptions: { strategy: "fixed" },
      shift: { padding: 8 },
      shouldShow: (view) => {
        // The toolbar outlives an `editable` flip (see the render note below);
        // a read-only view has nothing it could apply.
        if (!view.editable) return false;
        if (suppressHideRef.current) return true;
        // Keep hidden if editor lost focus (unless toolbar itself is focused)
        const isTooltipChild = el.contains(document.activeElement);
        if (!view.hasFocus() && !isTooltipChild) return false;
        const { selection } = view.state;
        if (selection.empty) return false;
        // Don't show inside code blocks
        const { $from } = selection;
        if ($from.parent.type.name === "code_block") return false;
        return true;
      },
    });
    provider.onShow = () => {
      setShow(true);
      setMode("buttons");
      setLinkUrl("");
    };
    provider.onHide = () => {
      if (suppressHideRef.current) return;
      setShow(false);
      setMode("buttons");
      setLinkUrl("");
    };
    const bridge = bridgeRef.current;
    bridge.provider = provider;

    // The provider re-checks `shouldShow` only on a ProseMirror update, and a
    // click outside blurs the editor without one. Once focus settles, hide the
    // toolbar unless focus rests in the editor or the toolbar. A window switch
    // leaves `activeElement` on the editor, so the toolbar survives it.
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const onFocusOut = () => {
      if (el.dataset.show !== "true") return;
      clearTimeout(focusTimer);
      focusTimer = setTimeout(() => {
        const active = document.activeElement;
        if (active && el.contains(active)) return;
        const editor = getEditorRef.current();
        if (editor && active) {
          try {
            if (editor.ctx.get(editorViewCtx).dom.contains(active)) return;
          } catch {
            /* editor torn down */
          }
        }
        suppressHideRef.current = false;
        provider.hide();
      }, 0);
    };
    document.addEventListener("focusout", onFocusOut, { capture: true });

    return () => {
      document.removeEventListener("focusout", onFocusOut, { capture: true });
      clearTimeout(focusTimer);
      provider.destroy();
      bridge.provider = null;
    };
  }, []);

  const clearFormatting = useCallback(() => {
    const editor = getEditor();
    if (!editor) return;
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { state, dispatch } = view;
      const { from, to } = state.selection;
      let tr = state.tr;
      for (const markName in state.schema.marks) {
        const markType = state.schema.marks[markName];
        if (markType) tr = tr.removeMark(from, to, markType);
      }
      dispatch(tr);
      view.focus();
    });
    bridgeRef.current.provider?.hide();
  }, [getEditor]);

  const startLinkInput = useCallback(() => {
    const editor = getEditor();
    if (!editor) return;
    let existingHref = "";
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { from, to } = view.state.selection;
      savedSelectionRef.current = { from, to };
      // Check if selection already has a link mark and extract its href
      const { state } = view;
      const linkType = state.schema.marks.link;
      if (linkType) {
        state.doc.nodesBetween(from, to, (node) => {
          if (existingHref) return false;
          const linkMark = node.marks.find((m) => m.type === linkType);
          if (linkMark) {
            existingHref = (linkMark.attrs as { href?: string }).href ?? "";
          }
          return true;
        });
      }
    });
    suppressHideRef.current = true;
    setMode("link-input");
    setLinkUrl(existingHref);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [getEditor]);

  const applyLink = useCallback(() => {
    const editor = getEditor();
    const saved = savedSelectionRef.current;
    if (!editor || !saved || !linkUrl.trim()) return;
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      // Restore the saved selection
      const tr = view.state.tr.setSelection(
        TextSelection.create(view.state.doc, saved.from, saved.to),
      );
      view.dispatch(tr);
      view.focus();
      // Now apply the link
      ctx.get(commandsCtx).call(toggleLinkCommand.key, { href: linkUrl.trim() });
    });
    suppressHideRef.current = false;
    bridgeRef.current.provider?.hide();
  }, [getEditor, linkUrl]);

  const cancelLinkInput = useCallback(() => {
    suppressHideRef.current = false;
    setMode("buttons");
    setLinkUrl("");
    // Refocus the editor
    const editor = getEditor();
    if (!editor) return;
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const saved = savedSelectionRef.current;
      if (saved) {
        const tr = view.state.tr.setSelection(
          TextSelection.create(view.state.doc, saved.from, saved.to),
        );
        view.dispatch(tr);
      }
      view.focus();
    });
  }, [getEditor]);

  // Keyboard handling for link-input mode
  useEffect(() => {
    if (!show || mode !== "link-input") return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        applyLink();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancelLinkInput();
      }
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [show, mode, applyLink, cancelLinkInput]);

  return (
    <div ref={toolbarRef} className={cn("milkdown-selection-toolbar", show ? "flex" : "hidden")}>
      {mode === "buttons" ? (
        <>
          <button
            type="button"
            title="Clear formatting"
            onMouseDown={(e) => {
              e.preventDefault();
              clearFormatting();
            }}
          >
            <Eraser className="size-3.5" />
          </button>
          <button
            type="button"
            title="Add link"
            onMouseDown={(e) => {
              e.preventDefault();
              startLinkInput();
            }}
          >
            <Link className="size-3.5" />
          </button>
        </>
      ) : (
        <div className="milkdown-selection-toolbar-link-input">
          <input
            ref={inputRef}
            type="url"
            placeholder="Paste link..."
            value={linkUrl}
            onChange={(e) => {
              setLinkUrl(e.target.value);
            }}
          />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Editor inner (must be inside MilkdownProvider)
// ---------------------------------------------------------------------------

/**
 * remark-stringify ends every document with one "\n". Stored values do not,
 * so every Markdown the editor hands out drops it: an untouched field then
 * reads back equal to the value it was given.
 */
function withoutFinalNewline(markdown: string): string {
  return markdown.endsWith("\n") ? markdown.slice(0, -1) : markdown;
}

interface MilkdownLinkEnvironment {
  readAppUrlRefContext: ReturnType<typeof useAppUrlRefContext>;
  linkInterceptor: ReturnType<typeof useCustomLinkInterceptor>;
  /** Slug of the project links resolve against, resolved outside the memo. */
  refContextSlug: string | null;
}

function MilkdownInner({
  value,
  onChange,
  captureChange,
  editable = false,
  readOnly = false,
  placeholder,
  streaming,
  className,
  onMetaEnter,
  enterSubmits = false,
  onEscape,
  onBlur,
  onUndoAll,
  onFiles,
  onNewWireframe,
  enableMentions,
  taskId,
  repoFiles,
  fileLinks,
  uploadScope,
  onDocumentSelect,
  attachesDocuments,
  attachesChannels,
  offerJoinableRoles,
  onInsertRef,
  onRefsRemoved,
  highlightText,
  composerRef,
  onEmptyChange,
  onReady,
  id,
  ariaLabel,
  ariaLabelledBy,
  required,
  extraPlugins = [],
  singleLine = false,
  readAppUrlRefContext,
  linkInterceptor,
  refContextSlug,
}: MilkdownFieldProps &
  MilkdownLinkEnvironment & {
    /** Plugins are installed once on mount; keep this array stable. */
    extraPlugins?: MilkdownPlugin[];
    singleLine?: boolean;
    value: string;
    onChange?: (md: string) => void;
    captureChange?: MilkdownEditorProps["captureChange"];
    editable?: boolean;
    placeholder?: string;
    streaming?: boolean;
    className?: string;
    onMetaEnter?: () => void;
    onBlur?: () => void;
    /** Called when Cmd/Ctrl+Z is pressed and ProseMirror's undo history is exhausted but the draft is non-empty. */
    onUndoAll?: () => void;
    /**
     * Called with every pasted or dropped file, whatever its type. Upload and insert as pills.
     * Without it the editor takes no dropped files.
     */
    onFiles?: (files: File[]) => void | Promise<void>;
    /** Offers "New wireframe" in the `/` menu. */
    onNewWireframe?: () => void;
    enableMentions?: boolean;
    projectId?: string;
    /** Task ID for agent wire-name links. When set, clicking one navigates to the task page. */
    taskId?: string;
    repoUrl?: string | null;
    defaultBranch?: string | null;
    repoFiles?: RepositoryFileSource | null;
    fileLinks?: RepositoryFileLinks;
    uploadScope?: import("@/hooks/use-file-uploader").UploadScope;
    /** Records the exact canonical ref chosen from the document mention picker. */
    onDocumentSelect?: (ref: string) => void;
    /** Sending this text grants its document refs, so the picker marks attached ones. */
    attachesDocuments?: boolean;
    attachesChannels?: boolean;
    /** Task chat only: the mention popover lists roles a mention adds to the task. */
    offerJoinableRoles?: boolean;
    /** If provided, this ref is populated with a function that inserts at the caret. See {@link InsertRef}. */
    onInsertRef?: React.RefObject<InsertRef | null>;
    /** Called with the hrefs whose last pill a user edit removed. */
    onRefsRemoved?: (hrefs: string[]) => void;
    /**
     * Optional chunk text to highlight and scroll to. When provided, the editor
     * finds the first occurrence of this text in the document, selects it, and
     * scrolls it into view. Useful for surfacing related-region suggestions.
     */
    highlightText?: string;
    /** Receives an act-on-the-document-now handle. See the wrapper's prop docs. */
    composerRef?: React.RefObject<MilkdownComposerHandle | null>;
    /** Called when the document flips between empty and non-empty. */
    onEmptyChange?: (isEmpty: boolean) => void;
    /** Called once, after the editor view exists and holds the initial value. */
    onReady?: () => void;
  }) {
  const valueRef = useRef(value);
  const onChangeRef = useRef(onChange);
  const captureChangeRef = useRef(captureChange);
  const scheduledChange = useRef<((markdown: string) => void) | undefined>(undefined);
  const onMetaEnterRef = useRef(onMetaEnter);
  const enterSubmitsRef = useRef(enterSubmits);
  const onBlurRef = useRef(onBlur);
  const onUndoAllRef = useRef(onUndoAll);
  const onFilesRef = useRef(onFiles);
  const onRefsRemovedRef = useRef(onRefsRemoved);
  const onEmptyChangeRef = useRef(onEmptyChange);
  const editableRef = useRef(editable && !readOnly);
  // Effective taskId: explicit prop takes precedence, then derive from uploadScope
  const scopedTaskId =
    taskId ??
    (uploadScope?.type === "task"
      ? uploadScope.taskId
      : uploadScope?.type === "draft"
        ? null
        : undefined);
  /**
   * The document the value-sync effect (or `clear`) last wrote. A flush
   * carrying exactly that document is our own write echoing back and must not
   * reach `onChange`; anything else is a user edit and must.
   *
   * Doc identity rather than a one-shot boolean, because the change flush is
   * debounced 200ms and COALESCES: a programmatic write and a keystroke landing
   * in the same window arrive as a single flush, which a boolean would swallow
   * whole. The record also disarms on the first change to a different
   * document, so an edit that leaves the written document and comes back to it
   * inside one window (type, submit, clear) still reaches the consumer.
   */
  const [echoGate] = useState(() => new EchoGate());
  useEffect(() => {
    onChangeRef.current = onChange;
    captureChangeRef.current = captureChange;
    onMetaEnterRef.current = onMetaEnter;
    enterSubmitsRef.current = enterSubmits;
    onBlurRef.current = onBlur;
    onUndoAllRef.current = onUndoAll;
    onFilesRef.current = onFiles;
    onRefsRemovedRef.current = onRefsRemoved;
    onEmptyChangeRef.current = onEmptyChange;
    editableRef.current = editable && !readOnly;
  });

  /**
   * The placeholder is CSS on `[data-empty]` — `:has()` does not reliably
   * invalidate for contenteditable DOM mutations, so the attribute is written by
   * hand.
   *
   * NEVER write it from inside a ProseMirror dispatch. The editor's DOMObserver
   * watches attributes on this element, and a write landing while the view is
   * mid-update makes it flush and re-read a DOM that does not match the state
   * yet, which reorders characters as they are typed. Every caller here is well
   * clear of the dispatch.
   */
  const setEmptyAttr = useCallback((view: EditorView, markdown: string) => {
    view.dom.toggleAttribute("data-empty", !markdown.trim());
  }, []);

  /**
   * The one route from the document to `onChange`. Stable identity — the editor
   * is configured once and captures this.
   */
  const emitMarkdown = useCallback(
    (view: EditorView, markdown: string) => {
      if (echoGate.isEcho(view.state.doc)) return;
      if (markdown === valueRef.current) return;
      valueRef.current = markdown;
      if (captureChangeRef.current) scheduledChange.current?.(markdown);
      else onChangeRef.current?.(markdown);
    },
    [echoGate],
  );

  const [slashState] = useState(() => {
    if (!editable) return null;
    const plugin = slashFactory("slash");
    const bridge = new SlashBridge();
    return { plugin, bridge };
  });
  const [mentionState] = useState(() => {
    if (!enableMentions || !editable) return null;
    const bridge = new MentionBridge();
    return { plugin: mentionFactory, bridge };
  });
  const [channelPlugins] = useState(() =>
    mentionState && attachesChannels ? [forgeItemPillSchema(), forgeItemPillKeymap].flat() : [],
  );
  const [tooltipState] = useState(() => {
    if (!editable) return null;
    const plugin = tooltipFactory("selection-toolbar");
    const bridge = new TooltipBridge();
    return { plugin, bridge };
  });
  // `customProtocolLinkSchema` MUST stay after `commonmark`: it replaces the
  // preset's link mark (upsert by id + insertion order) so app-specific protocols
  // survive 7.22.0's href sanitizer. Reordering breaks every custom link in the
  // app with no type error and no unit-test failure. `untitledImageSchema`
  // and `softBreakSchema` follow it for the same reason. `refPillPlugins` turns plain-label custom
  // links and bare refs into atomic pills.
  const plugins = [
    commonmark,
    customProtocolLinkSchema,
    untitledImageSchema,
    softBreakSchema,
    ...refPillPlugins,
    linkMarkView,
    ...channelPlugins,
    gfm,
    clipboard,
    listener,
    ...extraPlugins,
    ...(slashState ? [slashState.plugin] : []),
    ...(mentionState ? [mentionState.plugin, mentionArmedPlugin] : []),
    ...(tooltipState ? [tooltipState.plugin] : []),
  ];

  const { loading, get: getEditor } = useEditor((root) => {
    // Editing affordances a reader never needs. `history` is the undo stack
    // (`undoDepth` below reads 0 without it, so Cmd+Z would fall through to
    // the browser's own undo and `onUndoAll` would fire on the first press).
    // `trailing` keeps an empty paragraph after a code block, table or divider
    // that ends the document, so there is always somewhere to go; an empty
    // last paragraph serialises to nothing. `cursor` is the gap cursor for the
    // seam between two such blocks. The submit keymap is the "Enter sends"
    // preference (`milkdown-submit-keymap.ts`); it runs first so Enter submits
    // before anything splits or exits a block. The code-block keymap is the
    // Enter and Mod-Enter behaviour documented in `milkdown-code-block.ts`.
    const editingPlugins = editable
      ? [
          history,
          uploadPlaceholderProse,
          trailing,
          cursor,
          submitKeymapPlugin({
            active: () => enterSubmitsRef.current && onMetaEnterRef.current !== undefined,
            submit: () => onMetaEnterRef.current?.(),
          }),
          codeBlockKeymapPlugin({ submits: () => onMetaEnterRef.current !== undefined }),
        ]
      : [];
    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, value);
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          editable: () => editableRef.current,
          attributes: {
            ...(placeholder ? { "data-placeholder": placeholder } : {}),
            ...(editable
              ? {
                  role: "textbox",
                  "aria-multiline": singleLine ? "false" : "true",
                  ...(id ? { id } : {}),
                  ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
                  ...(ariaLabelledBy ? { "aria-labelledby": ariaLabelledBy } : {}),
                  ...(required ? { "aria-required": "true" } : {}),
                  ...(placeholder ? { "aria-placeholder": placeholder } : {}),
                }
              : {}),
            spellcheck: editable ? "true" : "false",
            // The prose stylesheet is keyed on `.md-prose` so the editor and
            // the static read-only renderer (`markdown-view.tsx`) share it.
            // prosemirror-view concatenates this onto its own `ProseMirror`
            // class, so the element ends up carrying both.
            class: "md-prose",
          },
          handleDOMEvents: {
            // A key acts on the selection the browser shows. A selection made
            // outside ProseMirror's handlers reaches its state through a
            // queued `selectionchange`, which a key event can overtake on a
            // busy page. Without this flush, Delete after a scripted select-all
            // hits the old caret and deletes nothing. Returning false leaves
            // the key to ProseMirror's own handling.
            keydown: (view: EditorView, event: KeyboardEvent) => {
              if (event.isComposing || view.composing) return false;
              flushPendingDomSelection(view);
              if (singleLine && event.key === "Enter") {
                event.preventDefault();
                return true;
              }
              return false;
            },
            // Pasted files → upload and insert as pills. Any file counts, so
            // a copied PDF or log uploads the same way an image does, and the
            // default paste (a filename or an inline image) is suppressed.
            paste: (_view: EditorView, event: ClipboardEvent) => {
              // A paste lands at the caret the browser shows. A caret moved by
              // a native key (End, arrows) reaches ProseMirror through a queued
              // `selectionchange` the paste can overtake on a busy page, the
              // same race the keydown handler flushes for.
              flushPendingDomSelection(_view);
              const data = event.clipboardData;
              if (singleLine && data && /[\r\n]/.test(data.getData("text/plain"))) {
                event.preventDefault();
                const text = data.getData("text/plain").replace(/[\r\n]+/g, " ");
                const paragraph = ctx.get(parserCtx)(text).firstChild;
                _view.dispatch(
                  paragraph?.isTextblock
                    ? _view.state.tr.replaceWith(
                        _view.state.selection.from,
                        _view.state.selection.to,
                        paragraph.content,
                      )
                    : _view.state.tr.insertText(text),
                );
                return true;
              }
              const files = Array.from(data?.items ?? [])
                .filter((item) => item.kind === "file")
                .map((item) => item.getAsFile())
                .filter((f): f is File => f !== null);
              if (files.length === 0) return false;
              const handler = onFilesRef.current;
              if (handler && editableRef.current) {
                event.preventDefault();
                void handler(files);
                return true;
              }
              // No upload path. A clipboard with text pastes the text, as an
              // office document's copy carries a rendered image beside it. A
              // file-only clipboard is refused: ProseMirror finds nothing to
              // parse and falls back to the browser's paste, which inlines
              // the file as a `data:` image in Firefox.
              if (data?.getData("text/plain") || data?.getData("text/html")) return false;
              event.preventDefault();
              return true;
            },
            // Dropped files → the same upload path as pasted ones. ProseMirror
            // ignores a file-only drop, and the browser's own drop inlines the
            // file (Firefox inserts `<img src="data:...">`), so a drop carrying
            // files never reaches the default. Without a handler, or while
            // read-only, nothing is inserted here and the event stays
            // unclaimed for an enclosing `useFileDrop` target.
            drop: (_view: EditorView, event: DragEvent) => {
              const files = Array.from(event.dataTransfer?.files ?? []);
              if (files.length === 0) return false;
              event.preventDefault();
              const handler = onFilesRef.current;
              if (handler && editableRef.current && !droppedFilesClaimed(event)) {
                claimDroppedFiles(event);
                void handler(files);
              }
              return true;
            },
          },
        }));
        // Configure slash plugin view to delegate to the bridge
        if (slashState) {
          ctx.set(slashState.plugin[0].key, {
            view: () => ({
              update: (
                view: import("@milkdown/kit/prose/view").EditorView,
                prevState?: import("@milkdown/kit/prose/state").EditorState,
              ) => {
                if (isNoopViewUpdate(view, prevState)) return;
                slashState.bridge.provider?.update(view, prevState);
              },
              destroy: () => {
                slashState.bridge.provider?.destroy();
              },
            }),
          });
        }
        // Configure mention plugin view to delegate to the bridge
        if (mentionState) {
          ctx.set(mentionState.plugin[0].key, {
            view: () => ({
              update: (
                view: import("@milkdown/kit/prose/view").EditorView,
                prevState?: import("@milkdown/kit/prose/state").EditorState,
              ) => {
                mentionState.bridge.update(view, prevState);
              },
              destroy: () => {
                mentionState.bridge.provider?.destroy();
              },
            }),
          });
        }
        // Configure tooltip plugin view to delegate to the bridge
        if (tooltipState) {
          ctx.set(tooltipState.plugin[0].key, {
            view: () => ({
              update: (
                view: import("@milkdown/kit/prose/view").EditorView,
                prevState?: import("@milkdown/kit/prose/state").EditorState,
              ) => {
                tooltipState.bridge.provider?.update(view, prevState);
              },
              destroy: () => {
                tooltipState.bridge.provider?.destroy();
              },
            }),
          });
        }
        ctx.set(refsRemovedCtx.key, (hrefs) => onRefsRemovedRef.current?.(hrefs));
        ctx.set(appUrlRefCtx.key, readAppUrlRefContext);
        // Emptiness, live, for every editable field: the placeholder leaves
        // with the first character instead of waiting out the change flush.
        // `onChange` stays on its 200ms debounce on purpose: it feeds React
        // state, and a chat view is a big tree to re-render on every keystroke
        // — doing that made ProseMirror drop and reorder characters under load.
        if (editable) {
          ctx.update(prosePluginsCtx, (prosePlugins) =>
            prosePlugins.concat(
              liveEmptiness({
                serialize: (doc) => ctx.get(serializerCtx)(doc),
                onEmptyChange: (isEmpty) => {
                  onEmptyChangeRef.current?.(isEmpty);
                },
              }),
            ),
          );
        }
        // WebKit stretches the caret on a wrapped line up through the line gap;
        // see `milkdown-webkit-caret.ts`. A no-op outside desktop WebKit.
        if (editable) {
          ctx.update(prosePluginsCtx, (prosePlugins) => prosePlugins.concat(webkitCaretPlugin()));
        }
        // The document's route to `onChange`: 200ms trailing, coalesced, and
        // judged against what the consumer holds (`valueRef`), never against
        // the document last flushed. See `milkdown-change-emitter.ts`.
        ctx.update(prosePluginsCtx, (prosePlugins) =>
          prosePlugins.concat(
            markdownChangeEmitter({
              delay: 200,
              onDocChange: (doc) => {
                echoGate.docChanged(doc);
                scheduledChange.current = captureChangeRef.current?.();
              },
              onFlush: (view) => {
                try {
                  const markdown = ctx.get(serializerCtx)(view.state.doc);
                  setEmptyAttr(view, markdown);
                  emitMarkdown(view, withoutFinalNewline(markdown));
                } catch {
                  /* editor torn down */
                }
              },
            }),
          ),
        );
        ctx.get(listenerCtx).blur(() => {
          onBlurRef.current?.();
        });
      })
      .use([...plugins, ...editingPlugins].flat());

    return editor;
  }, []);

  // `getEditor` is a new function on every render (`@milkdown/react`), so it
  // stays out of the deps. And `setProps` runs only on a real flip: every call
  // pushes an unchanged state through each plugin view, which is the no-op
  // update `isNoopViewUpdate` describes.
  const getEditorRef = useRef(getEditor);
  useEffect(() => {
    getEditorRef.current = getEditor;
  });
  useEffect(() => {
    if (loading) return;
    getEditorRef.current()?.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (view.editable === editableRef.current) return;
      view.setProps({ editable: () => editableRef.current });
    });
  }, [editable, readOnly, loading]);

  const setMarkdown = useCallback(
    (markdown: string) => {
      const editor = getEditorRef.current();
      if (!editor) return;
      try {
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const doc = ctx.get(parserCtx)(markdown);
          // Keep the part of the selection that survives an external draft write.
          const tr = createValueSwapTransaction(view.state, doc);
          if (tr) {
            view.dispatch(tr);
            echoGate.record(view.state.doc);
          }
          valueRef.current = markdown;
          setEmptyAttr(view, markdown);
        });
      } catch {
        /* editor not ready */
      }
    },
    [echoGate, setEmptyAttr],
  );

  // The composer handle: act on the document now, not through React state.
  useEffect(() => {
    if (!composerRef) return;
    const ref = composerRef;
    // `onChange` runs 200ms behind the caret. Take the text and attachment intent from the same live document.
    const readComposer = (includeChannels: boolean) => {
      let result: { text: string; channelRefs: ForgeChannelRef[] } = {
        text: valueRef.current,
        channelRefs: [],
      };
      try {
        getEditorRef.current()?.action((ctx) => {
          const { doc } = ctx.get(editorViewCtx).state;
          result = {
            text: withoutFinalNewline(ctx.get(serializerCtx)(doc)),
            channelRefs: includeChannels ? forgeChannelRefsIn(doc) : [],
          };
        });
      } catch {
        /* editor not ready — use the last text, without attachment intent */
      }
      return result;
    };
    ref.current = {
      getMarkdown: () => readComposer(false).text,
      setMarkdown,
      getChannelSubmission: channelPlugins.length > 0 ? () => readComposer(true) : undefined,
      roundTrip: (markdown: string) => {
        const editor = getEditorRef.current();
        if (!editor) return markdown;
        let result = markdown;
        try {
          editor.action((ctx) => {
            result = withoutFinalNewline(ctx.get(serializerCtx)(ctx.get(parserCtx)(markdown)));
          });
        } catch {
          /* editor not ready — the text as given is the best answer */
        }
        return result;
      },
      focus: (at) => {
        const editor = getEditorRef.current();
        if (!editor) return;
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            if (at === "end") {
              view.dispatch(
                view.state.tr
                  .setSelection(Selection.atEnd(view.state.doc))
                  .setMeta("addToHistory", false),
              );
            }
            view.focus();
          });
        } catch {
          /* editor not ready */
        }
      },
      // Emptying React state is NOT enough to clear a composer. A pending
      // change flush serialises the live document when it fires; a document
      // that still holds the sent text hands it straight back to `onChange`,
      // and the message reappears in the composer and in localStorage. So this
      // empties the live document at once, resets `valueRef`, and records the
      // emptied document in the echo gate, which drops the flush of it.
      clear: () => {
        const editor = getEditorRef.current();
        if (!editor) return;
        valueRef.current = "";
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const { doc } = view.state;
            // Already empty — an empty paragraph is 2 positions.
            if (!doc.textContent && doc.content.size <= 2) return;
            // Not an undo step: Cmd+Z after Send must not bring the sent
            // message back into the composer.
            const tr = view.state.tr.delete(0, doc.content.size).setMeta("addToHistory", false);
            view.dispatch(tr);
            // Read the document back from the view rather than keeping `tr.doc`:
            // a plugin's appended transaction (the trailing paragraph) lands in
            // the same dispatch, and the echo check must match what is there.
            echoGate.record(view.state.doc);
            setEmptyAttr(view, "");
          });
        } catch {
          /* editor not ready — nothing to clear */
        }
      },
      insertParagraphAtStart: () => {
        const editor = getEditorRef.current();
        if (!editor) return false;
        let inserted = false;
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            const paragraph = view.state.schema.nodes.paragraph;
            if (!paragraph) return;
            let tr = view.state.tr.insert(0, paragraph.create()).setMeta("addToHistory", false);
            tr = tr.setSelection(TextSelection.create(tr.doc, 1)).scrollIntoView();
            view.dispatch(tr);
            // The empty paragraph serialises to nothing, so the markdown and
            // the `value` prop stay as they were. Recording the document makes
            // the debounced flush of it read as our own write.
            echoGate.record(view.state.doc);
            view.focus();
            inserted = true;
          });
        } catch {
          /* editor not ready */
        }
        return inserted;
      },
    };
    return () => {
      ref.current = null;
    };
  }, [channelPlugins, composerRef, echoGate, setEmptyAttr, setMarkdown]);

  // Populate onInsertRef with a function that inserts at the caret, and clear
  // it when this editor goes, so an upload that lands later takes the owner's
  // fallback (`useProseUploads` `onFallback`) instead of a dead view.
  useEffect(() => {
    if (!onInsertRef) return;
    const insertAtCaret = (ref: string | readonly RefPillInput[]) => {
      const editor = getEditor();
      if (!editor) return;
      try {
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const { from, to } = view.state.selection;
          if (typeof ref !== "string") {
            if (insertRefPills(view, { from, to, refs: ref })) view.focus();
            return;
          }
          const parsedDoc = ctx.get(parserCtx)(ref);
          const content = parsedDoc.firstChild?.content;
          if (!content) return;
          const tr = view.state.tr.replaceWith(from, from, content);
          // The CommonMark parser strips trailing whitespace, so a caller's
          // trailing separator space is lost. Re-add it as an unmarked text
          // node and park the caret after it.
          let caret = from + content.size;
          if (/\s$/.test(ref)) {
            tr.insert(caret, view.state.schema.text(" "));
            caret += 1;
          }
          tr.setSelection(TextSelection.create(tr.doc, caret));
          view.dispatch(tr);
          view.focus();
        });
      } catch {
        /* editor not ready */
      }
    };
    // Settle one pending pill. False when the editor or the pill is gone.
    const settle = (id: number, ref: RefPillInput | null): boolean => {
      const editor = getEditor();
      if (!editor) return false;
      let inserted = false;
      try {
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          if (view.isDestroyed) return;
          const result = resolveUploadPlaceholder(view.state, id, ref);
          if (!result) return;
          view.dispatch(result.tr);
          inserted = result.inserted;
        });
      } catch {
        /* editor gone */
      }
      return inserted;
    };
    const pending = (labels: readonly string[]): PendingRef[] => {
      const editor = getEditor();
      if (!editor || labels.length === 0) return [];
      let ids: number[] = [];
      try {
        editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const added = addUploadPlaceholders(view.state, labels);
          view.dispatch(added.tr);
          // A drop or a file picker leaves focus elsewhere; typing goes on
          // after the pending pills.
          view.focus();
          ids = added.ids;
        });
      } catch {
        /* editor not ready */
      }
      return ids.map((id) => ({
        resolve: (ref) => settle(id, ref),
        cancel: () => {
          settle(id, null);
        },
      }));
    };
    const insert: InsertRef = Object.assign(insertAtCaret, { pending });
    onInsertRef.current = insert;
    return () => {
      if (onInsertRef.current === insert) onInsertRef.current = null;
    };
  });

  // Set initial data-empty attribute for placeholder CSS
  useEffect(() => {
    if (loading) return;
    const editor = getEditorRef.current();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        view.dom.toggleAttribute("data-empty", !view.state.doc.textContent.trim());
      });
    } catch {
      /* editor not ready */
    }
  }, [loading]);

  // ——— Highlight: find `highlightText` in the document, select + scroll ————
  // Walk all text nodes in the doc; find the first run that contains the search
  // text (a chunk's plain text stripped of markdown markup). When found, create
  // a TextSelection on that range and scroll it into view.
  const getEditorRefForHighlight = useRef(getEditor);
  useEffect(() => {
    getEditorRefForHighlight.current = getEditor;
  });

  useEffect(() => {
    if (!highlightText || loading) return;
    const editor = getEditorRefForHighlight.current();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const { doc } = view.state;
        // Walk text nodes and find the first one containing the highlight text.
        // ProseMirror positions count node open/close tokens, not raw chars —
        // so we use `descendants` to get each text node's absolute PM position
        // directly and search within it.
        let pmFrom = -1;
        let pmTo = -1;
        doc.descendants((node, pos) => {
          if (pmFrom !== -1) return false; // already found — stop traversal
          if (!node.isText) return undefined;
          const text = node.text ?? "";
          const idx = text.indexOf(highlightText);
          if (idx !== -1) {
            pmFrom = pos + idx;
            pmTo = pos + idx + highlightText.length;
          }
          return undefined;
        });
        if (pmFrom === -1 || pmTo === -1) return;
        const sel = TextSelection.create(doc, pmFrom, pmTo);
        view.dispatch(view.state.tr.setSelection(sel).scrollIntoView());
        view.focus();
      });
    } catch {
      /* editor not ready */
    }
  }, [highlightText, loading]);

  // Sync value prop → editor content (for streaming / external updates).
  // Keyed on the prop alone, editor read through a ref: a consumer may drop or
  // rewrite an `onChange`, leaving `value` behind `valueRef`, and a re-render
  // for any other reason (a socket frame) must not write that stale value over
  // what the user typed since.
  useEffect(() => {
    if (value === valueRef.current) return;
    // Wait for the editor before touching `valueRef`: while `loading`, the
    // content still comes from `defaultValueCtx`, so claiming the value here
    // would drop any prop change that arrived mid-create. Bailing leaves it
    // pending and the re-run on `loading` applies it.
    if (loading) return;
    setMarkdown(value);
  }, [value, loading, setMarkdown]);

  // Labeled task pills into another project name its slug. The slug can
  // arrive after the editor.
  useEffect(() => {
    if (loading) return;
    const editor = getEditorRef.current();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        setRefPillContext(ctx.get(editorViewCtx), refContextSlug);
      });
    } catch {
      // Editor may not be ready yet
    }
  }, [refContextSlug, loading]);

  const fileLinksAreInert = fileLinks === "inert";
  useEffect(() => {
    if (loading) return;
    const editor = getEditorRef.current();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        setFileLinksInert(ctx.get(editorViewCtx), fileLinksAreInert);
      });
    } catch {
      // Editor may not be ready yet
    }
  }, [fileLinksAreInert, loading]);

  // Declared after the value sync so a caller acting on ready sees the value.
  const onReadyRef = useRef(onReady);
  useEffect(() => {
    onReadyRef.current = onReady;
  });
  const readyFired = useRef(false);
  useEffect(() => {
    if (loading || readyFired.current) return;
    readyFired.current = true;
    onReadyRef.current?.();
  }, [loading]);

  // Handle Cmd/Ctrl+Enter and Cmd/Ctrl+Z on the wrapper.
  // Note: this fires after ProseMirror has already processed keyboard events on
  // the inner contenteditable, so for Cmd+Z we check the resulting undo depth.
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent) => {
      // A handled Cmd/Ctrl+Enter stops here, so a review root or dialog around
      // the editor never acts on the same press a second time. An auto-repeat
      // is the same press and submits nothing. Escape is `useEscapeWithin`'s:
      // a dialog acts on it before this handler runs.
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        const submit = onMetaEnterRef.current;
        if (!submit) return;
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) submit();
        return;
      }
      if (e.key === "z" && (e.metaKey || e.ctrlKey) && !e.shiftKey && onUndoAllRef.current) {
        // ProseMirror has already run its undo. Check remaining depth.
        const editor = getEditor();
        if (!editor) return;
        let depth = 0;
        try {
          editor.action((ctx) => {
            const view = ctx.get(editorViewCtx);
            depth = undoDepth(view.state);
          });
        } catch {
          /* editor not ready */
        }
        // Only fire onUndoAll when nothing is left to undo and draft is non-empty.
        if (depth === 0 && valueRef.current.trim()) {
          onUndoAllRef.current();
        }
      }
    },
    [getEditor],
  );

  // The whole surface is the editor. ProseMirror only owns its own element, so
  // a press on the wrapper's padding, or on the space under the last block,
  // did nothing unless it hit a block. Route it to the nearest position the
  // view can name, and to the document's end when the point is outside every
  // block, then focus — what a textarea does with the same click.
  const focusFromSurface = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement;
      if (target.closest(".ProseMirror")) return;
      if (target.closest(".milkdown-selection-toolbar, [role='menu'], [role='listbox']")) return;
      const editor = getEditor();
      if (!editor) return;
      const view = editor.ctx.get(editorViewCtx);
      if (!view.editable) return;
      event.preventDefault();
      const found = view.posAtCoords({ left: event.clientX, top: event.clientY });
      const selection = found
        ? TextSelection.near(view.state.doc.resolve(found.pos))
        : Selection.atEnd(view.state.doc);
      view.dispatch(view.state.tr.setSelection(selection));
      view.focus();
    },
    [getEditor],
  );

  // Toggle pointer cursor on links when cmd/ctrl is held (window-level so it works without focus)
  const wrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pickFiles = useCallback(() => {
    fileInputRef.current?.click();
  }, []);
  const releaseSlashUploadReservation = useCallback(() => {
    const editor = getEditor();
    if (!editor) return;
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        if (view.isDestroyed) return;
        const tr = releaseUploadReservation(view.state);
        if (tr) view.dispatch(tr);
      });
    } catch {
      /* editor gone */
    }
  }, [getEditor]);
  // A dismissed picker fires `cancel` and no `change`. React does not listen
  // for `cancel` on an input, so it is attached here.
  const hasSlashFileInput = Boolean(slashState && onFiles);
  useEffect(() => {
    const input = fileInputRef.current;
    if (!hasSlashFileInput || !input) return;
    input.addEventListener("cancel", releaseSlashUploadReservation);
    return () => {
      input.removeEventListener("cancel", releaseSlashUploadReservation);
    };
  }, [hasSlashFileInput, releaseSlashUploadReservation]);
  // The memo boundary in `MilkdownEditor` is observable only as an ABSENCE of
  // renders, so the count goes on the wrapper: a socket frame that re-renders
  // a parent must leave it alone (`e2e/question-free-text-draft.spec.ts`).
  // The wrapper is outside the contenteditable, so this write never reaches
  // ProseMirror's DOM observer.
  const renderCount = useRef(0);
  useEffect(() => {
    renderCount.current += 1;
    wrapRef.current?.setAttribute("data-editor-renders", String(renderCount.current));
  });
  useEscapeWithin(wrapRef, editable ? onEscape : undefined);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Meta" || e.key === "Control") {
        wrapRef.current?.classList.add("milkdown-cmd-held");
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Meta" || e.key === "Control") {
        wrapRef.current?.classList.remove("milkdown-cmd-held");
      }
    };
    const onBlur = () => {
      wrapRef.current?.classList.remove("milkdown-cmd-held");
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  return (
    <div
      ref={wrapRef}
      data-editor-ready={loading ? "false" : "true"}
      className={cn(
        "milkdown-wrap min-w-0",
        editable && "milkdown-editable",
        streaming && "animate-pulse",
        className,
      )}
      onKeyDown={editable ? handleKeyDown : undefined}
      onMouseDown={editable ? focusFromSurface : undefined}
      onMouseDownCapture={linkInterceptor.onMouseDownCapture}
      onClickCapture={linkInterceptor.onClickCapture}
      onTouchStartCapture={linkInterceptor.onTouchStartCapture}
      onTouchEndCapture={linkInterceptor.onTouchEndCapture}
      onTouchMoveCapture={linkInterceptor.onTouchMoveCapture}
    >
      <Milkdown />
      {/* The popovers stay mounted for the life of the editor, whatever
          `editable` says later. Milkdown's slash and tooltip providers move
          their content element into the ProseMirror root on first update, so
          the element React rendered here is no longer React's child; an
          unmount on an `editable` flip then fails with `removeChild` and takes
          the page down. Each provider already refuses to show on a read-only
          view, and the state objects exist only when the editor mounted
          editable, so nothing is offered that the view cannot take. */}
      {!loading && slashState && (
        <SlashMenu
          getEditor={getEditor}
          slashBridge={slashState.bridge}
          insert={{
            uploadFile: onFiles ? pickFiles : undefined,
            newWireframe: onNewWireframe,
            reference: Boolean(mentionState && linkInterceptor.effectiveProjectId),
          }}
        />
      )}
      {/* Outside the editor root: the slash menu's element is moved into the
          ProseMirror DOM, and a file input there would sit in contenteditable. */}
      {slashState && onFiles && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-hidden
          data-testid="slash-file-input"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            const handler = onFilesRef.current;
            // The handler places its pending pills synchronously, consuming the
            // reservation; whatever is left (no files, or a handler that took
            // none) must not redirect a later upload.
            if (files.length > 0 && handler && editableRef.current) void handler(files);
            releaseSlashUploadReservation();
          }}
        />
      )}
      {!loading && mentionState && linkInterceptor.effectiveProjectId && (
        <MentionPopover
          getEditor={getEditor}
          mentionBridge={mentionState.bridge}
          projectId={linkInterceptor.effectiveProjectId}
          uploadScope={uploadScope}
          taskId={scopedTaskId ?? null}
          onDocumentSelect={onDocumentSelect}
          attachesDocuments={attachesDocuments}
          attachesChannels={channelPlugins.length > 0}
          offerJoinableRoles={offerJoinableRoles}
          repoFiles={repoFiles}
        />
      )}
      {!loading && tooltipState && (
        <SelectionToolbar getEditor={getEditor} tooltipBridge={tooltipState.bridge} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Public component
// ---------------------------------------------------------------------------

export type MilkdownEditorProps = MilkdownFieldProps & {
  /** Plugins are installed once on mount; keep this array stable. */
  extraPlugins?: MilkdownPlugin[];
  singleLine?: boolean;
  value: string;
  onChange?: (md: string) => void;
  /** Capture the writer at the edit, not when its debounced flush fires. */
  captureChange?: () => ((markdown: string) => void) | undefined;
  editable?: boolean;
  placeholder?: string;
  /** Subtle pulse while streaming token deltas. */
  streaming?: boolean;
  className?: string;
  /** Callback for Cmd/Ctrl+Enter (chat send). */
  onMetaEnter?: () => void;
  /** Callback when the editor loses focus. */
  onBlur?: () => void;
  /** Called when Cmd/Ctrl+Z is pressed and ProseMirror's undo history is exhausted but the draft is non-empty. */
  onUndoAll?: () => void;
  /**
   * Called with every pasted or dropped file, whatever its type. Upload and insert as pills.
   * Without it the editor takes no dropped files.
   */
  onFiles?: (files: File[]) => void | Promise<void>;
  /** Offers "New wireframe" in the `/` menu; the caller opens the dialog and inserts the ref. */
  onNewWireframe?: () => void;
  /** Enable @-mention popover (requires projectId). */
  enableMentions?: boolean;
  projectId?: string;
  /** Task ID for agent wire-name links. When set, clicking one navigates to the task page. */
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  /**
   * The file tree `#` searches, scoped to one repository pair. Null offers no
   * files; absent searches the project's repository.
   */
  repoFiles?: RepositoryFileSource | null;
  /**
   * Where path-only file references open. `inert` renders them as plain text;
   * absent opens them on `repoUrl` at `defaultBranch`. Keep the object stable.
   */
  fileLinks?: RepositoryFileLinks;
  /** Upload scope for the mention popover upload section. */
  uploadScope?: import("@/hooks/use-file-uploader").UploadScope;
  /** Records the exact canonical ref chosen from the document mention picker. */
  onDocumentSelect?: (ref: string) => void;
  /** Sending this text grants its document refs, so the picker marks attached ones. */
  attachesDocuments?: boolean;
  /** Task chat only: support issue and PR/MR pills in the reference picker. */
  attachesChannels?: boolean;
  /** Task chat only: the mention popover lists roles a mention adds to the task. */
  offerJoinableRoles?: boolean;
  /** If provided, this ref is populated with a function that inserts at the caret. See {@link InsertRef}. */
  onInsertRef?: React.RefObject<InsertRef | null>;
  /**
   * Called with the hrefs whose last pill a user edit removed (Backspace,
   * Delete, cut, typing over a selection). Clearing the editor and value swaps
   * never call it.
   */
  onRefsRemoved?: (hrefs: string[]) => void;
  /**
   * Optional chunk text to find, select, and scroll into view on mount / change.
   * Used by the concept graph view to surface a suggested region in the editor.
   */
  highlightText?: string;
  /**
   * Receives a handle for acting on the document NOW rather than through React
   * state. `onChange` runs on a 200ms-debounced change flush, so the state
   * always trails the caret: a send path reading it ships a message missing
   * whatever was typed in the last fifth of a second. A clear that only
   * empties the state leaves the text in the document, and the pending flush
   * serialises that document and hands the text back; `clear()` empties the
   * document itself.
   */
  composerRef?: React.RefObject<MilkdownComposerHandle | null>;
  /**
   * Called when the document flips between empty and non-empty, in the edit's
   * own dispatch. The cheap half of the same problem: a send button gated on
   * debounced state is missing for 200ms after the first character.
   */
  onEmptyChange?: (isEmpty: boolean) => void;
  /**
   * Called once when the editor view exists. Handle methods on `composerRef`
   * are no-ops before then.
   */
  onReady?: () => void;
};

/** The editor proper, behind a memo boundary fed by `MilkdownEditor`. */
const MilkdownEditorInner = memo(function MilkdownEditorInner(
  props: MilkdownEditorProps & MilkdownLinkEnvironment,
) {
  return (
    <MilkdownProvider>
      <MilkdownInner {...props} />
    </MilkdownProvider>
  );
});

/**
 * A live ProseMirror tree must not re-render with every parent render: socket
 * frames re-render task and chat views many times a second, and re-rendering
 * the editor under them is what makes typed characters arrive out of order.
 * Callers pass inline closures and inline scope objects freely, so this
 * component normalizes them before React's default `memo` equality: each
 * callback becomes a stable wrapper over the current prop (present only while
 * the prop is), and `uploadScope` is rebuilt from its ids. Every other prop,
 * the handle refs included, compares by identity.
 */
export function MilkdownEditor(props: MilkdownEditorProps) {
  // Ambient query/drawer contexts update outside the live editor's memo
  // boundary. Stable event readers retain current link authority without
  // re-rendering ProseMirror for unrelated project metadata or drawer changes.
  const readAppUrlRefContext = useAppUrlRefContext(props.projectId, props.editable ?? false);
  const links = useCustomLinkInterceptor({
    editable: props.editable ?? false,
    projectId: props.projectId,
    taskId:
      props.taskId ??
      (props.uploadScope?.type === "task"
        ? props.uploadScope.taskId
        : props.uploadScope?.type === "draft"
          ? null
          : undefined),
    repoUrl: props.repoUrl,
    defaultBranch: props.defaultBranch,
    fileLinks: props.fileLinks,
  });
  const onMouseDownCapture = useEventCallback(links.onMouseDownCapture);
  const onClickCapture = useEventCallback(links.onClickCapture);
  const onTouchStartCapture = useEventCallback(links.onTouchStartCapture);
  const onTouchEndCapture = useEventCallback(links.onTouchEndCapture);
  const onTouchMoveCapture = useEventCallback(links.onTouchMoveCapture);
  const refContextSlug = useProjectSlug(links.effectiveProjectId);
  const linkInterceptor = useMemo(
    () => ({
      effectiveProjectId: links.effectiveProjectId,
      effectiveTaskId: links.effectiveTaskId,
      onMouseDownCapture,
      onClickCapture,
      onTouchStartCapture,
      onTouchEndCapture,
      onTouchMoveCapture,
    }),
    [
      links.effectiveProjectId,
      links.effectiveTaskId,
      onMouseDownCapture,
      onClickCapture,
      onTouchStartCapture,
      onTouchEndCapture,
      onTouchMoveCapture,
    ],
  );
  const {
    onChange,
    captureChange,
    onMetaEnter,
    onEscape,
    onBlur,
    onUndoAll,
    onFiles,
    onNewWireframe,
    onDocumentSelect,
    onRefsRemoved,
    onEmptyChange,
    onReady,
    uploadScope,
  } = props;
  const change = useEventCallback((markdown: string) => {
    onChange?.(markdown);
  });
  const capture = useEventCallback(() => captureChange?.());
  const metaEnter = useEventCallback(() => {
    onMetaEnter?.();
  });
  const escape = useEventCallback(() => {
    onEscape?.();
  });
  const blur = useEventCallback(() => {
    onBlur?.();
  });
  const undoAll = useEventCallback(() => {
    onUndoAll?.();
  });
  const takeFiles = useEventCallback((files: File[]) => onFiles?.(files));
  const newWireframe = useEventCallback(() => {
    onNewWireframe?.();
  });
  const documentSelect = useEventCallback((ref: string) => {
    onDocumentSelect?.(ref);
  });
  const refsRemoved = useEventCallback((hrefs: string[]) => {
    onRefsRemoved?.(hrefs);
  });
  const emptyChange = useEventCallback((isEmpty: boolean) => {
    onEmptyChange?.(isEmpty);
  });
  const ready = useEventCallback(() => {
    onReady?.();
  });
  const scopeType = uploadScope?.type;
  const scopeId = uploadScope?.type === "task" ? uploadScope.taskId : uploadScope?.draftId;
  const scope = useMemo(
    (): MilkdownEditorProps["uploadScope"] =>
      scopeId === undefined
        ? undefined
        : scopeType === "task"
          ? { type: "task", taskId: scopeId }
          : { type: "draft", draftId: scopeId },
    [scopeType, scopeId],
  );
  return (
    <MilkdownEditorInner
      {...props}
      readAppUrlRefContext={readAppUrlRefContext}
      linkInterceptor={linkInterceptor}
      refContextSlug={refContextSlug}
      onChange={onChange ? change : undefined}
      captureChange={captureChange ? capture : undefined}
      onMetaEnter={onMetaEnter ? metaEnter : undefined}
      onEscape={onEscape ? escape : undefined}
      onBlur={onBlur ? blur : undefined}
      onUndoAll={onUndoAll ? undoAll : undefined}
      onFiles={onFiles ? takeFiles : undefined}
      onNewWireframe={onNewWireframe ? newWireframe : undefined}
      onDocumentSelect={onDocumentSelect ? documentSelect : undefined}
      onRefsRemoved={onRefsRemoved ? refsRemoved : undefined}
      onEmptyChange={onEmptyChange ? emptyChange : undefined}
      onReady={onReady ? ready : undefined}
      uploadScope={scope}
    />
  );
}
