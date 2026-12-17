import { createElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CommentCard } from "@/components/comments/comment-card";
import { CommentBar } from "@/components/comments/comment-bar";
import { CommentNavigator, commentCountLabel } from "@/components/comments/comment-navigator";
import { pressDismisses } from "@/components/comments/use-outside-press";
import { CommandDraftStore } from "@/lib/command-drafts";
import { useTrayNote } from "@/components/comments/use-tray-note";
import { SurfaceNoteField } from "@/components/comments/surface-note-field";
import {
  createCommentCommitLifecycle,
  appendCommittedUpload,
} from "@/components/comments/comment-commit";

import { AnchoredCommentPopover } from "@/components/comments/anchored-comment-popover";
import { createCommentLayerScope } from "@/components/comments/comment-layers";
import {
  placeCommentBody,
  commentRevealDelta,
  toggleCommentPopover,
} from "@/components/comments/popover-layout";

vi.mock("react-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-dom")>();
  return { ...actual, createPortal: (children: ReactNode) => children };
});

// Content is portaled only on open. Render whether it is anchored inline to
// test the navigator's choice without needing a browser DOM for this unit check.
vi.mock("@/components/ui/popover", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/popover")>();
  return {
    ...actual,
    PopoverContent: ({ anchor }: { anchor?: object }) =>
      createElement("span", { "data-probe-popup-anchored": anchor ? "joined" : "trigger" }),
  };
});

describe("shared comment surface", () => {
  it("renders an editable card without header, hints or close control", () => {
    const html = renderToStaticMarkup(
      createElement(CommentCard, {
        body: "Keep this precise.",
        onSave: vi.fn(),
        onRemove: vi.fn(),
      }),
    );
    expect(html).toContain("What should change?");
    expect(html).toContain("Keep this precise.");
    expect(html).toContain('aria-label="Delete comment"');
    expect(html).toContain(">Save</button>");
    expect(html).not.toContain("Draft comment");
    expect(html).not.toContain("Not sent yet");
    expect(html).not.toContain("Close comment");
    expect(html).not.toContain("autofocus");
  });
  it("focuses new authoring only when requested and gates footer actions during uploads", () => {
    const html = renderToStaticMarkup(
      createElement(CommentCard, {
        body: "",
        onSave: vi.fn(),
        onRemove: vi.fn(),
        autoFocus: true,
        uploading: true,
      }),
    );
    expect(html).toContain("autofocus");
    // A blank draft offers only delete; Save appears once there is text.
    expect(html).not.toContain(">Save</button>");
    expect(html.match(/disabled=""/g)).toHaveLength(1);
  });
  it("renders count + host actions without a separate Clear button", () => {
    const html = renderToStaticMarkup(
      createElement(
        CommentBar,
        {
          items: [{ id: "legacy", label: "Overall legacy comment" }],
          onReveal: vi.fn(),
          onClear: vi.fn(),
        },
        createElement("button", null, "Send"),
      ),
    );
    expect(html).toContain('aria-label="1 comment"');
    expect(html).toContain("Send");
    expect(html).not.toContain(">Clear</button>");
  });
  it("renders the leading slot before the note and trailing actions", () => {
    const html = renderToStaticMarkup(
      createElement(
        CommentBar,
        {
          items: [],
          onReveal: vi.fn(),
          onClear: vi.fn(),
          leading: createElement("button", null, "Approve"),
          surfaceNote: createElement("span", null, "Note"),
          action: { label: "Comment", onClick: vi.fn() },
        },
        createElement("button", null, "Validate"),
      ),
    );
    expect(html.indexOf(">Approve<")).toBeLessThan(html.indexOf(">Note<"));
    expect(html.indexOf(">Note<")).toBeLessThan(html.indexOf(">Comment<"));
    expect(html.indexOf(">Comment<")).toBeLessThan(html.indexOf(">Validate<"));
  });
  it("renders a tray field, action and decision row in that order with an inline reason", () => {
    function Tray() {
      const note = useTrayNote({
        owner: "tray-preview",
        field: "note",
        root: null,
        layers: createCommentLayerScope(),
        prose: null,
        prepare: () => ({ kind: "submit", payload: "oversize" }),
        limits: () => "Keep the comment shorter.",
        submit: vi.fn(),
        discardUploads: vi.fn(),
      });
      return createElement(CommentBar, {
        verb: "request-changes",
        surfaceNote: createElement(SurfaceNoteField, note.fieldProps),
        hint: "Select text to comment.",
        decisions: createElement("button", null, "Accept"),
        action: { onClick: note.runPrimary },
        disabledReason: note.disabledReason,
      });
    }
    const html = renderToStaticMarkup(createElement(Tray));
    expect(html).toContain("comment-bar--tray");
    expect(html.indexOf("textarea")).toBeLessThan(html.indexOf("Request changes"));
    expect(html.indexOf("Request changes")).toBeLessThan(html.indexOf(">Accept<"));
    expect(html).toContain("Select text to comment.");
    const reasonId = /class="comment-bar-reason" id="([^"]+)"/.exec(html)?.[1];
    expect(reasonId).toBeTruthy();
    expect(html).toContain(`aria-describedby="${reasonId}"`);
    expect(html).toContain('disabled=""');
  });
  it("joins the host action to the list chevron, and renders nothing at zero", () => {
    const base = { onReveal: vi.fn(), onClear: vi.fn() };
    expect(renderToStaticMarkup(createElement(CommentNavigator, { ...base, items: [] }))).toBe("");
    const alone = renderToStaticMarkup(
      createElement(CommentNavigator, {
        ...base,
        items: [],
        action: { label: "Send", count: 0, onClick: vi.fn() },
      }),
    );
    expect(alone).toContain(">Send</button>");
    const listOnly = renderToStaticMarkup(
      createElement(CommentNavigator, { ...base, items: [{ id: "a", label: "One" }] }),
    );
    expect(listOnly).toContain('data-testid="comment-list-trigger"');
    expect(listOnly).toContain('data-probe-popup-anchored="trigger"');
    expect(listOnly).toContain("bg-tint");
    expect(listOnly).not.toContain("bg-primary");
    expect(alone).not.toContain("comment-list-trigger");
    expect(alone).not.toContain("0 comments");
    const joined = renderToStaticMarkup(
      createElement(CommentNavigator, {
        ...base,
        items: [
          { id: "a", label: "One" },
          { id: "b", label: "Two" },
        ],
        listLabel: "2 comments sent with rejection",
        action: { label: "Reject", count: 1, variant: "outline", onClick: vi.fn() },
      }),
    );
    expect(joined).toContain('data-testid="comment-split"');
    expect(joined).toContain('data-probe-popup-anchored="joined"');
    expect(joined).toContain('aria-label="2 comments sent with rejection"');
    expect(joined).toContain('<span class="btn-count" aria-hidden="true">1</span>');
    expect(joined).toContain("rounded-r-none");
    expect(commentCountLabel(1)).toBe("1 comment");
    expect(commentCountLabel(3)).toBe("3 comments");
  });
  it("dismisses only on primary presses outside the surface that the host does not claim", () => {
    const inside = Object.assign(new EventTarget(), { nodeType: 1 });
    const outside = Object.assign(new EventTarget(), { nodeType: 1 });
    const surface = { contains: (node: Node | null) => node === inside };
    const press = (target: EventTarget, button = 0) => ({ button, target }) as PointerEvent;
    expect(pressDismisses(press(outside), surface)).toBe(true);
    expect(pressDismisses(press(inside), surface)).toBe(false);
    expect(pressDismisses(press(outside, 2), surface)).toBe(false);
    expect(pressDismisses(press(outside), surface, (event) => event.target === outside)).toBe(
      false,
    );
  });
  it("keeps surface notes plain without a provider, with one-row autogrow", () => {
    const html = renderToStaticMarkup(
      createElement(SurfaceNoteField, {
        value: "Overall feedback",
        onChange: vi.fn(),
        placeholder: "Anything else",
        prose: null,
      }),
    );
    expect(html).toContain("Overall feedback");
    expect(html).toContain('rows="1"');
    expect(html).toContain("comment-surface-note-input");
  });
});

describe("repeatable comment commit lifecycle", () => {
  function fixture(initial = "Initial note") {
    let body = initial;
    let pending = false;
    let hold = false;
    const onSave = vi.fn<(body: string, options?: { uploading: boolean }) => void>();
    const onCancel = vi.fn();
    const onClose = vi.fn();
    const lifecycle = createCommentCommitLifecycle(initial, {
      onSave,
      onCancel,
      onClose,
      current: () => body,
      uploading: () => pending,
      holdBlur: () => hold,
    });
    return {
      lifecycle,
      onSave,
      onCancel,
      onClose,
      body: (next: string) => {
        body = next;
      },
      pending: (next: boolean) => {
        pending = next;
      },
      hold: (next: boolean) => {
        hold = next;
      },
    };
  }
  it("saves repeatedly without duplicate blur/unmount saves", () => {
    const f = fixture();
    f.lifecycle.focus();
    f.body("First edit");
    f.lifecycle.blur();
    f.lifecycle.save();
    f.body("Second edit");
    f.lifecycle.save();
    f.lifecycle.unmount();
    expect(f.onSave.mock.calls.map((call) => call[0])).toEqual(["First edit", "Second edit"]);
  });
  it("ignores unfocused blur and holds blur/footer Save for pickers and uploads", () => {
    const f = fixture();
    f.body("Editing");
    f.lifecycle.blur();
    expect(f.onSave).not.toHaveBeenCalled();
    f.lifecycle.focus();
    f.hold(true);
    f.lifecycle.blur();
    expect(f.lifecycle.save()).toBe(false);
    f.hold(false);
    f.pending(true);
    expect(f.lifecycle.save()).toBe(false);
    f.pending(false);
    f.lifecycle.blur();
    expect(f.onSave).toHaveBeenCalledWith("Editing", undefined);
  });
  it("Escape commits current text and closes rather than cancelling", () => {
    const f = fixture();
    f.body("Keep this change");
    f.lifecycle.close();
    f.lifecycle.unmount();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith("Keep this change", undefined);
    expect(f.onClose).toHaveBeenCalledOnce();
    expect(f.onCancel).not.toHaveBeenCalled();
  });
  it("explicit cancel suppresses unmount-save and late upload append", () => {
    const f = fixture();
    f.body("Discard this");
    f.lifecycle.cancel();
    f.lifecycle.unmount();
    expect(f.onCancel).toHaveBeenCalledOnce();
    expect(f.onSave).not.toHaveBeenCalled();
    expect(appendCommittedUpload(null, "unc://p/upload/1")).toBeNull();
  });
  it("retains blank uploading drafts on close and appends late refs", () => {
    const f = fixture("");
    f.pending(true);
    f.lifecycle.close();
    f.lifecycle.unmount();
    expect(f.onSave).toHaveBeenCalledExactlyOnceWith("", { uploading: true });
    expect(appendCommittedUpload("", "unc://p/upload/1")).toBe("unc://p/upload/1");
    expect(appendCommittedUpload("Saved note", "unc://p/upload/1")).toBe(
      "Saved note unc://p/upload/1",
    );
    expect(appendCommittedUpload("Saved note\n", "unc://p/upload/1")).toBe(
      "Saved note\nunc://p/upload/1",
    );
  });
  it("unmount after a prior save commits later edits with upload metadata", () => {
    const f = fixture();
    f.body("Saved");
    f.lifecycle.save();
    f.body("Typed after saving");
    f.pending(true);
    f.lifecycle.unmount();
    expect(f.onSave).toHaveBeenLastCalledWith("Typed after saving", { uploading: true });
  });
});

describe("comment layer scope", () => {
  it("stays open until every card, list and picker registration is released once", () => {
    const scope = createCommentLayerScope();
    expect(scope.isOpen()).toBe(false);
    const releaseCard = scope.open();
    const releaseList = scope.open();
    expect(scope.isOpen()).toBe(true);
    releaseCard();
    releaseCard();
    expect(scope.isOpen()).toBe(true);
    releaseList();
    expect(scope.isOpen()).toBe(false);
  });
});

describe("anchored comment popover", () => {
  const container = {} as HTMLElement;
  const anchor = {
    id: "region-1",
    top: 100,
    bottom: 144,
    fragments: [
      { left: 30, top: 100, right: 300, bottom: 120 },
      { left: 30, top: 124, right: 140, bottom: 144 },
    ],
    last: { left: 30, top: 124, right: 140, bottom: 144 },
  };
  function render(mode: "read" | "edit", measurement: typeof anchor | null = anchor) {
    return renderToStaticMarkup(
      createElement(AnchoredCommentPopover, {
        anchor: measurement,
        scrollRoot: container,
        contentRoot: container,
        host: container,
        mode,
        narrow: false,
        card: { body: "Tighten this section", onSave: vi.fn(), onRemove: vi.fn() },
        onClose: vi.fn(),
      }),
    );
  }
  it("toggles the same highlight closed and switches to a different anchor in read mode", () => {
    const first = toggleCommentPopover(null, "region-1");
    expect(first).toEqual({ id: "region-1", mode: "read" });
    expect(toggleCommentPopover(first, "region-1")).toBeNull();
    expect(toggleCommentPopover(first, "region-2")).toEqual({ id: "region-2", mode: "read" });
    expect(toggleCommentPopover(null, "new-selection", "edit")).toEqual({
      id: "new-selection",
      mode: "edit",
    });
    expect(render("read", null)).toBe("");
  });
  it("leaves typing focus alone for read navigation but autofocuses a new selection", () => {
    const read = render("read");
    expect(read).toContain('data-mode="read"');
    expect(read).toContain('role="dialog"');
    expect(read).toContain("comment-union-layer");
    expect(read).toContain("Tighten this section");
    expect(read).not.toContain("autofocus");
    expect(render("edit")).toContain("autofocus");
  });
  it("attaches below the last line, clamping width without moving native prose", () => {
    expect(
      placeCommentBody(
        anchor.last,
        { left: 8, top: 8, right: 320, bottom: 700 },
        { width: 360, height: 88 },
        false,
      ),
    ).toEqual({ left: 8, top: 148, right: 320, bottom: 236 });
  });
  it("docks the sheet above the keyboard and reveals the last fragment above it", () => {
    const bounds = { left: 8, top: 8, right: 382, bottom: 392 };
    const body = placeCommentBody(anchor.last, bounds, { width: 448, height: 100 }, true);
    expect(body).toEqual({ left: 8, top: 292, right: 382, bottom: 392 });
    expect(
      commentRevealDelta(
        { left: 30, top: 300, right: 140, bottom: 320 },
        { ...bounds, bottom: body.top - 12 },
      ),
    ).toEqual({ x: 0, y: 40 });
    expect(commentRevealDelta(anchor.last, { ...bounds, bottom: body.top - 12 })).toEqual({
      x: 0,
      y: 0,
    });
  });
});

describe("shared tray draft lifetime", () => {
  const owner = "plan:one";
  const field = "note";

  function editor(initial = "") {
    let value = initial;
    return {
      read: () => value,
      refresh: (markdown: string) => {
        value = markdown;
      },
    };
  }

  it("counts a batch after unmount and appends against the reopened live document", () => {
    const store = new CommandDraftStore();
    const runtime = store.trayNotes;
    const chat = editor();
    const unmount = runtime.mount(owner, field, chat);
    chat.refresh("Text typed before closing");
    const batch = runtime.captureNoteUpload(owner, field, chat, vi.fn());

    unmount();
    expect(runtime.isUploading(owner)).toBe(true);
    expect(store.get(owner).note).toBe("Text typed before closing");

    const reopened = editor();
    runtime.mount(owner, field, reopened);
    expect(batch.canInsert()).toBe(false);
    reopened.refresh("Newer edits");
    batch.append("[file]");
    batch.finish();
    expect(runtime.isUploading(owner)).toBe(false);
    expect(reopened.read()).toBe("Newer edits [file]");
    expect(store.get(owner).note).toBe("Newer edits [file]");
  });

  it("deletes old-generation uploads without touching the reopened draft or batch", () => {
    const store = new CommandDraftStore();
    const runtime = store.trayNotes;
    const discard = vi.fn();
    const adopt = vi.fn();
    const closing = editor();
    const unmount = runtime.mount(owner, field, closing);
    closing.refresh("Old draft");
    const batch = runtime.captureNoteUpload(owner, field, closing, discard);
    store.discard(owner);
    unmount();

    const reopened = editor();
    runtime.mount(owner, field, reopened);
    expect(reopened.read()).toBe("");
    const next = runtime.captureNoteUpload(owner, field, reopened, discard);
    expect(batch.onUploaded(["late-file"], adopt)).toBe(false);
    batch.append("[old file]");
    batch.finish();
    expect(discard).toHaveBeenCalledExactlyOnceWith(["late-file"]);
    expect(adopt).not.toHaveBeenCalled();
    expect(store.get(owner)).toEqual({});
    expect(runtime.isUploading(owner)).toBe(true);
    next.finish();
    expect(runtime.isUploading(owner)).toBe(false);
  });

  it("flushes before transferring the lease and fences an old debounced emission", () => {
    const store = new CommandDraftStore();
    const runtime = store.trayNotes;
    const chat = editor();
    const unmount = runtime.mount(owner, field, chat);
    const drawer = editor();
    runtime.mount(owner, field, drawer);

    chat.refresh("Chat keystrokes");
    runtime.reportEmpty(owner, field, chat, false);
    expect(runtime.isEmpty(owner, field)).toBe(false);
    expect(store.get(owner)).toEqual({});
    const oldEmission = runtime.captureChange(owner, field, chat);
    expect(oldEmission).toBeDefined();
    runtime.takeLease(owner, field, drawer);
    expect(store.get(owner).note).toBe("Chat keystrokes");
    expect(drawer.read()).toBe("Chat keystrokes");

    drawer.refresh("Drawer keystrokes");
    runtime.takeLease(owner, field, chat);
    expect(chat.read()).toBe("Drawer keystrokes");
    oldEmission?.("Chat keystrokes");
    unmount();
    expect(store.get(owner).note).toBe("Drawer keystrokes");
  });

  it("scopes capture and settlement, preserving even an edit still in the debounce", () => {
    const store = new CommandDraftStore();
    const runtime = store.trayNotes;
    const chat = editor();
    store.set(owner, "note", "Send me");
    store.set(owner, "rejectFeedback", "Keep me");
    runtime.mount(owner, field, chat);
    const sent = store.capture(owner, "one", {}, ["note"]);
    expect(sent.values).toEqual({ note: "Send me" });
    chat.refresh("A newer note");
    store.settle("one", sent);
    expect(store.get(owner)).toEqual({ note: "A newer note", rejectFeedback: "Keep me" });

    const next = store.capture(owner, "two", {}, ["note"]);
    store.settle("two", next);
    expect(store.get(owner)).toEqual({ rejectFeedback: "Keep me" });
    expect(chat.read()).toBe("");
    store.restore(next);
    expect(store.get(owner)).toEqual({ note: "A newer note", rejectFeedback: "Keep me" });
    expect(chat.read()).toBe("A newer note");
    expect(store.capture(owner, "approve", { planRevision: 3 }, []).values).toEqual({
      planRevision: 3,
    });
  });
});
