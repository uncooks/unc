import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Schema } from "@milkdown/kit/prose/model";
import { EditorState, type Transaction } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";
import { EchoGate, markdownChangeEmitter } from "@/lib/milkdown-change-emitter";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
});

/** A view stand-in: the plugin view reads `view.state` and nothing else. */
function harness() {
  const flushed: string[] = [];
  const gate = new EchoGate();
  const plugin = markdownChangeEmitter({
    delay: 200,
    onDocChange: (doc) => {
      gate.docChanged(doc);
    },
    onFlush: (view) => {
      flushed.push(view.state.doc.textContent);
    },
  });
  const view = { state: EditorState.create({ schema, plugins: [plugin] }) } as EditorView;
  const pluginView = plugin.spec.view?.(view);
  if (!pluginView?.update || !pluginView.destroy) throw new Error("plugin view missing");
  const { update, destroy } = pluginView;
  const dispatch = (build: (tr: Transaction) => Transaction) => {
    const prev = view.state;
    (view as { state: EditorState }).state = prev.apply(build(prev.tr));
    update(view, prev);
  };
  const type = (text: string) => {
    dispatch((tr) => tr.insertText(text, tr.doc.content.size - 1));
  };
  const clear = (meta = false) => {
    dispatch((tr) => {
      const next = tr.delete(1, tr.doc.content.size - 1);
      return meta ? next.setMeta("addToHistory", false) : next;
    });
  };
  return { view, gate, flushed, type, clear, destroy };
}

describe("markdownChangeEmitter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("flushes the final document when an edit reverts inside the window", () => {
    const h = harness();
    h.type("answer");
    vi.advanceTimersByTime(100);
    h.clear();
    expect(h.flushed).toEqual([]);
    vi.advanceTimersByTime(200);
    expect(h.flushed).toEqual([""]);
  });

  it("flushes writes that stay out of the undo history", () => {
    const h = harness();
    h.type("answer");
    vi.advanceTimersByTime(250);
    h.clear(true);
    vi.advanceTimersByTime(250);
    expect(h.flushed).toEqual(["answer", ""]);
  });

  it("coalesces a window into one trailing flush", () => {
    const h = harness();
    h.type("a");
    vi.advanceTimersByTime(150);
    h.type("b");
    vi.advanceTimersByTime(150);
    h.type("c");
    vi.advanceTimersByTime(199);
    expect(h.flushed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.flushed).toEqual(["abc"]);
  });

  it("does not flush after destroy", () => {
    const h = harness();
    h.type("answer");
    h.destroy();
    vi.advanceTimersByTime(500);
    expect(h.flushed).toEqual([]);
  });
});

describe("EchoGate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops the flush of a recorded write", () => {
    const h = harness();
    h.type("synced");
    h.gate.record(h.view.state.doc);
    expect(h.gate.isEcho(h.view.state.doc)).toBe(true);
  });

  it("keeps a recorded write armed while the document stays equal to it", () => {
    const h = harness();
    h.type("synced");
    h.gate.record(h.view.state.doc);
    h.gate.docChanged(h.view.state.doc.copy(h.view.state.doc.content));
    expect(h.gate.isEcho(h.view.state.doc)).toBe(true);
  });

  it("reports an edit that leaves the recorded document and returns to it", () => {
    // A choice click syncs an empty document; a new answer, a submit and a
    // clear inside one window end on that same empty document.
    const h = harness();
    h.clear(true);
    h.gate.record(h.view.state.doc);
    h.type("new answer");
    h.clear();
    expect(h.gate.isEcho(h.view.state.doc)).toBe(false);
  });

  it("forgets the record after one check", () => {
    const h = harness();
    h.gate.record(h.view.state.doc);
    expect(h.gate.isEcho(h.view.state.doc)).toBe(true);
    expect(h.gate.isEcho(h.view.state.doc)).toBe(false);
  });
});
