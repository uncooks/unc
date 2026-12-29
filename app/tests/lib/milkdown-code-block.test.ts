import { afterEach, beforeEach, describe, expect, it, beforeAll, vi } from "vitest";
import { Schema, type Node as PMNode } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection, type Transaction } from "@milkdown/kit/prose/state";
import { exitCodeBlockOnBlankLines } from "@/lib/milkdown-code-block";
import { enterSubmitKeyDown } from "@/lib/milkdown-submit-keymap";
import { type EditorView } from "@milkdown/kit/prose/view";
import { isNoopViewUpdate, MenuDismissal } from "@/lib/milkdown-floating";
import { customProtocolLinkSchema } from "@/lib/milkdown-link-schema";
import {
  type AppUrlRefContext,
  convertRange,
  findRefTokens,
  refInputRuleTransaction,
} from "@/lib/milkdown-ref-input";
import { refPillPlugins } from "@/lib/milkdown-ref-pill";
import { REF_PILL } from "@/lib/ref-pill-node";
import { headlessMilkdown, type HeadlessMilkdown } from "../helpers/milkdown-headless";

describe("milkdown-code-block", () => {
  /**
   * The Enter-to-leave rule for code blocks (`src/lib/milkdown-code-block.ts`),
   * driven as a plain ProseMirror command against a hand-built schema, so it
   * needs no Milkdown runtime or DOM.
   */

  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "inline*" },
      code_block: { group: "block", content: "text*", marks: "", code: true },
      text: { group: "inline" },
    },
  });

  const exit = exitCodeBlockOnBlankLines({
    codeBlock: schema.nodes.code_block,
    paragraph: schema.nodes.paragraph,
  });

  /** A state whose caret sits at `offset` inside the code block's text. */
  function inCodeBlock(code: string, offset = code.length, ...after: string[]) {
    const doc = schema.node("doc", null, [
      schema.node("code_block", null, code ? [schema.text(code)] : []),
      ...after.map((t) => schema.node("paragraph", null, t ? [schema.text(t)] : [])),
    ]);
    return EditorState.create({ doc, selection: TextSelection.create(doc, 1 + offset) });
  }

  /** Run the command for real and hand back what it dispatched. */
  function run(state: EditorState): Transaction {
    const dispatched: Transaction[] = [];
    const handled = exit(state, (tr) => {
      dispatched.push(tr);
    });
    const tr = dispatched[0];
    if (!handled || !tr) throw new Error("command did not handle the key");
    return tr;
  }

  /** Dry run: a command asked without a dispatcher only reports whether it applies. */
  function applies(state: EditorState): boolean {
    return exit(state, undefined);
  }

  describe("exitCodeBlockOnBlankLines", () => {
    it("leaves the block from an empty last line under an empty line", () => {
      const tr = run(inCodeBlock("const a = 1;\n\n"));
      const { doc } = tr;
      expect(doc.childCount).toBe(2);
      expect(doc.child(0).textContent).toBe("const a = 1;");
      expect(doc.child(1).type.name).toBe("paragraph");
      // The caret is inside the new paragraph.
      expect(tr.selection.$from.parent).toBe(doc.child(1));
    });

    it("places the paragraph directly after the block, ahead of what follows", () => {
      const tr = run(inCodeBlock("x\n\n", 3, "next"));
      expect(tr.doc.childCount).toBe(3);
      expect(tr.doc.child(1).textContent).toBe("");
      expect(tr.doc.child(2).textContent).toBe("next");
      expect(tr.selection.$from.parent).toBe(tr.doc.child(1));
    });

    it("moves into an empty paragraph that already follows the block", () => {
      // The trailing plugin keeps one after a block that ends the document; a
      // second would leave an empty line the user did not ask for.
      const tr = run(inCodeBlock("x\n\n", 3, ""));
      expect(tr.doc.childCount).toBe(2);
      expect(tr.selection.$from.parent).toBe(tr.doc.child(1));
    });

    it("stays a newline with a single trailing blank line", () => {
      expect(applies(inCodeBlock("const a = 1;\n"))).toBe(false);
    });

    it("stays a newline when the caret is not at the end", () => {
      expect(applies(inCodeBlock("a\n\nb", 3))).toBe(false);
    });

    it("does nothing in a paragraph", () => {
      const doc = schema.node("doc", null, [
        schema.node("paragraph", null, [schema.text("a\n\n")]),
      ]);
      const state = EditorState.create({ doc, selection: TextSelection.create(doc, 4) });
      expect(applies(state)).toBe(false);
    });

    it("does nothing with a range selected", () => {
      const state = inCodeBlock("a\n\n");
      const ranged = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, 4)));
      expect(applies(ranged)).toBe(false);
    });
  });
});

describe("milkdown-submit-keymap", () => {
  /**
   * The "Enter sends" preference's key handler (`src/lib/milkdown-submit-keymap.ts`),
   * driven with event-shaped objects and a view whose `someProp` records the
   * replayed Enter, so it needs no DOM.
   */

  /** Node has no KeyboardEvent; the Alt+Enter replay constructs one. */
  class FakeKeyboardEvent extends Event {
    readonly key: string;
    readonly code: string;
    readonly altKey = false;
    readonly shiftKey = false;
    readonly metaKey = false;
    readonly ctrlKey = false;
    readonly isComposing = false;
    constructor(type: string, init: { key: string; code: string } & EventInit) {
      super(type, init);
      this.key = init.key;
      this.code = init.code;
    }
  }
  beforeEach(() => {
    vi.stubGlobal("KeyboardEvent", FakeKeyboardEvent);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function key(init: Partial<KeyboardEvent> = {}): KeyboardEvent {
    return {
      key: "Enter",
      isTrusted: true,
      isComposing: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      ...init,
    } as KeyboardEvent;
  }

  function setup(active = true) {
    const submit = vi.fn();
    const replayed: KeyboardEvent[] = [];
    const handle = enterSubmitKeyDown({ active: () => active, submit });
    const someProp = (_name: string, f: (fn: typeof handle) => boolean) =>
      // The handler itself sits in the chain the replay runs through.
      f((v, event) => {
        replayed.push(event);
        return handle(v, event);
      });
    const view = Object.assign(Object.create(null) as EditorView, { someProp });
    return { submit, replayed, press: (event: KeyboardEvent) => handle(view, event) };
  }

  it("submits on a plain Enter", () => {
    const { submit, press } = setup();
    expect(press(key())).toBe(true);
    expect(submit).toHaveBeenCalledOnce();
  });

  it("swallows an auto-repeated Enter: one held press submits at most once", () => {
    const { submit, replayed, press } = setup();
    expect(press(key({ repeat: true }))).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect(replayed).toHaveLength(0);
  });

  it("replays Alt+Enter as a plain Enter for the editor's own chain, without submitting", () => {
    const { submit, replayed, press } = setup();
    expect(press(key({ altKey: true }))).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    expect(replayed).toHaveLength(1);
    const enter = replayed[0];
    expect(enter?.key).toBe("Enter");
    expect(enter).toHaveProperty("keyCode", 13);
    expect(enter?.altKey).toBe(false);
  });

  it("leaves Shift+Enter, Cmd+Enter and Ctrl+Enter to the existing handlers", () => {
    const { submit, press } = setup();
    expect(press(key({ shiftKey: true }))).toBe(false);
    expect(press(key({ metaKey: true }))).toBe(false);
    expect(press(key({ ctrlKey: true }))).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it("does nothing when the preference is off or the surface does not submit", () => {
    const { submit, press } = setup(false);
    expect(press(key())).toBe(false);
    expect(press(key({ altKey: true }))).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it("ignores composition, other keys, and ProseMirror's untrusted DOM-change Enter", () => {
    const { submit, press } = setup();
    expect(press(key({ isComposing: true }))).toBe(false);
    expect(press(key({ key: "a" }))).toBe(false);
    // A soft keyboard's Enter reaches handleKeyDown as an untrusted
    // `keyEvent(13, "Enter")`, past any open menu's capture listener.
    expect(press(key({ isTrusted: false }))).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("milkdown-floating", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*", toDOM: () => ["p", 0] },
      text: {},
    },
  });

  function stateWith(text: string, caret?: number): EditorState {
    const doc = schema.node("doc", null, [schema.node("paragraph", null, [schema.text(text)])]);
    const state = EditorState.create({ schema, doc });
    const pos = caret ?? doc.content.size - 1;
    return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
  }

  const viewOf = (state: EditorState, editable = true) => ({ state, editable }) as EditorView;

  describe("isNoopViewUpdate", () => {
    it("is false without a previous state", () => {
      expect(isNoopViewUpdate(viewOf(stateWith("a")), undefined)).toBe(false);
    });

    it("is true when doc and selection are unchanged", () => {
      const state = stateWith("@a");
      expect(isNoopViewUpdate(viewOf(state.apply(state.tr.setMeta("x", 1))), state)).toBe(true);
    });

    it("is false when the doc changed", () => {
      expect(isNoopViewUpdate(viewOf(stateWith("@a")), stateWith("@"))).toBe(false);
    });

    it("is false when only the selection moved", () => {
      expect(isNoopViewUpdate(viewOf(stateWith("@a", 1)), stateWith("@a"))).toBe(false);
    });

    it("is false on a read-only view, so the provider can hide", () => {
      const state = stateWith("@a");
      expect(isNoopViewUpdate(viewOf(state, false), state)).toBe(false);
    });
  });

  describe("MenuDismissal", () => {
    function dismissedAt(state: EditorState): MenuDismissal {
      const dismissal = new MenuDismissal();
      dismissal.dismiss(state);
      return dismissal;
    }

    it("holds nothing before an Escape", () => {
      expect(new MenuDismissal().holds(stateWith("#a"))).toBe(false);
    });

    it("holds the dismissed state and a meta-only successor", () => {
      const state = stateWith("#a");
      const dismissal = dismissedAt(state);
      expect(dismissal.holds(state)).toBe(true);
      expect(dismissal.holds(state.apply(state.tr.setMeta("x", 1)))).toBe(true);
    });

    it("releases on a doc change and stays released", () => {
      const state = stateWith("#a");
      const dismissal = dismissedAt(state);
      expect(dismissal.holds(state.apply(state.tr.insertText("b")))).toBe(false);
      expect(dismissal.holds(state)).toBe(false);
    });

    it("releases when only the selection moved", () => {
      const state = stateWith("#ab");
      const dismissal = dismissedAt(state);
      const moved = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 2)));
      expect(dismissal.holds(moved)).toBe(false);
    });

    it("releases a retyped doc equal to the dismissed one", () => {
      const state = stateWith("#a");
      const dismissal = dismissedAt(state);
      const typed = state.apply(state.tr.insertText("b"));
      const retyped = typed.apply(typed.tr.delete(typed.selection.from - 1, typed.selection.from));
      expect(retyped.doc.eq(state.doc)).toBe(true);
      expect(retyped.selection.eq(state.selection)).toBe(true);
      expect(dismissal.holds(retyped)).toBe(false);
    });
  });
});

describe("milkdown-ref-input", () => {
  /**
   * Unit tests for paste and trailing-space conversion of refs and app URLs
   * (`src/lib/milkdown-ref-input.ts`), over the real commonmark + gfm schema.
   * The paste event itself and the async revision swap need a DOM and live in
   * the e2e specs.
   */

  const ORIGIN = "https://unc.test";
  const CONTEXT: AppUrlRefContext = {
    policy: { canonicalOrigin: ORIGIN, subdomains: false },
    accountSlug: "acme",
    resolveRevision: () => Promise.resolve(null),
  };
  const REVISION_URL = `${ORIGIN}/acme/web/documents/doc_7/revisions/revision_01J8ZK7Q4N3M2V5X6Y7Z8A9B0C`;

  let md: HeadlessMilkdown;
  let schema: Schema;

  beforeAll(async () => {
    md = await headlessMilkdown([customProtocolLinkSchema, refPillPlugins].flat());
    schema = md.schema;
  });

  function pills(doc: PMNode): { href: string; label: string; bare: boolean }[] {
    const out: { href: string; label: string; bare: boolean }[] = [];
    doc.descendants((node) => {
      if (node.type.name === REF_PILL) {
        out.push({
          href: String(node.attrs.href),
          label: String(node.attrs.label),
          bare: node.attrs.bare === true,
        });
      }
      return true;
    });
    return out;
  }

  function paragraph(...content: PMNode[]): PMNode {
    const doc = schema.nodes.doc?.create(null, schema.nodes.paragraph?.create(null, content));
    if (!doc) throw new Error("schema has no doc/paragraph");
    return doc;
  }

  function link(text: string, href: string, title: string | null = null): PMNode {
    const mark = schema.marks.link?.create({ href, title });
    if (!mark) throw new Error("schema has no link mark");
    return schema.text(text, [mark]);
  }

  function convertAll(doc: PMNode, context: AppUrlRefContext | null = CONTEXT) {
    const state = EditorState.create({ doc });
    const tr = state.tr;
    const pending = convertRange(tr, 0, doc.content.size, context);
    return { doc: tr.doc, pending };
  }

  describe("findRefTokens", () => {
    it("finds app URLs and custom refs, trimming sentence punctuation", () => {
      const text = `see ${ORIGIN}/acme/web/42. and memory://3, ok`;
      expect(findRefTokens(text, CONTEXT).map((token) => token.text)).toEqual([
        `${ORIGIN}/acme/web/42`,
        "memory://3",
      ]);
    });

    it("finds no app URL without a context", () => {
      expect(findRefTokens(`${ORIGIN}/acme/web/42 memory://3`, null).map((t) => t.text)).toEqual([
        "memory://3",
      ]);
    });
  });

  describe("convertRange (paste)", () => {
    it("turns a pasted task URL into a bare task pill", () => {
      const { doc } = convertAll(paragraph(schema.text(`see ${ORIGIN}/acme/web/42 now`)));
      expect(pills(doc)).toEqual([
        { href: "unc://web/task/42", label: "unc://web/task/42", bare: true },
      ]);
      expect(md.serialize(doc).trim()).toBe("see unc://web/task/42 now");
    });

    it("turns a linked app URL into a pill that keeps the link text", () => {
      const { doc } = convertAll(
        paragraph(link("The runbook", `${ORIGIN}/acme/web/documents/doc_7`)),
      );
      expect(pills(doc)).toEqual([
        { href: "unc://web/document/7", label: "The runbook", bare: false },
      ]);
    });

    it("turns a custom-protocol link into a pill", () => {
      const { doc } = convertAll(paragraph(link("a memory", "memory://12")));
      expect(pills(doc)).toEqual([{ href: "memory://12", label: "a memory", bare: false }]);
    });

    it("never makes a pill from a javascript: link", () => {
      const { doc } = convertAll(paragraph(link("unc://web/task/1", "javascript:alert(1)")));
      expect(pills(doc)).toEqual([]);
      expect(String(doc.firstChild?.firstChild?.marks[0]?.attrs.href)).toBe("javascript:alert(1)");
    });

    it("leaves app URLs as text without a context, and other accounts' URLs always", () => {
      expect(pills(convertAll(paragraph(schema.text(`${ORIGIN}/acme/web/42`)), null).doc)).toEqual(
        [],
      );
      expect(pills(convertAll(paragraph(schema.text(`${ORIGIN}/other/web/42`))).doc)).toEqual([]);
    });

    it("does not touch code", () => {
      const code = schema.marks.inlineCode?.create();
      if (!code) throw new Error("schema has no inlineCode mark");
      const { doc } = convertAll(paragraph(schema.text(`${ORIGIN}/acme/web/42`, [code])));
      expect(pills(doc)).toEqual([]);
      const block = md.parse(`\`\`\`\n${ORIGIN}/acme/web/42 memory://3\n\`\`\``);
      expect(pills(convertAll(block).doc)).toEqual([]);
    });

    it("only converts what overlaps the pasted range", () => {
      const doc = paragraph(schema.text(`${ORIGIN}/acme/web/1 then ${ORIGIN}/acme/web/2`));
      const state = EditorState.create({ doc });
      const tr = state.tr;
      const secondAt = 1 + `${ORIGIN}/acme/web/1 then `.length;
      convertRange(tr, secondAt, doc.content.size, CONTEXT);
      expect(pills(tr.doc).map((pill) => pill.href)).toEqual(["unc://web/task/2"]);
    });

    it("keeps a revision URL as text and queues its lookup", () => {
      const { doc, pending } = convertAll(paragraph(schema.text(`at ${REVISION_URL}`)));
      expect(pills(doc)).toEqual([]);
      expect(pending).toHaveLength(1);
      const [entry] = pending;
      if (!entry) throw new Error("no pending lookup");
      expect(doc.textBetween(entry.from, entry.to)).toBe(REVISION_URL);
      expect(entry.lookup).toMatchObject({ projectSlug: "web", documentSeq: 7 });
    });

    it("keeps the link title on the pill it makes", () => {
      const { doc } = convertAll(paragraph(link("a memory", "memory://12", "keep title")));
      expect(md.serialize(doc).trim()).toBe('[a memory](memory://12 "keep title")');
    });

    it("unlinks a linked revision URL so the lookup can replace it", () => {
      const { doc, pending } = convertAll(paragraph(link(REVISION_URL, REVISION_URL)));
      expect(pending).toHaveLength(1);
      expect(doc.firstChild?.firstChild?.marks).toEqual([]);
    });
  });

  // Milkdown's clipboard plugin parses pasted plain text as Markdown, then the
  // paste's appendTransaction runs `convertRange` over what it wrote. These run
  // both steps, so stored Markdown must come out byte-identical.
  describe("parse then paste conversion", () => {
    const pasted = (markdown: string) => md.serialize(convertAll(md.parse(markdown)).doc);

    it.each([
      '[a **bold** label](memory://3 "keep title")\n',
      "[a *styled* ref](unc://web/task/4)\n",
      "[`code` label](memory://3)\n",
      '[plain label](memory://3 "keep title")\n',
      "see memory://3 and [a memory](memory://12)\n",
    ])("round-trips %j", (markdown) => {
      expect(pasted(markdown)).toBe(md.serialize(md.parse(markdown)));
      expect(pasted(markdown)).toBe(markdown);
    });

    it("leaves a formatted-label ref a link mark", () => {
      const { doc } = convertAll(md.parse('[a **bold** label](memory://3 "keep title")'));
      expect(pills(doc)).toEqual([]);
    });

    it("keeps formatting and title on a formatted app-URL link", () => {
      const { doc } = convertAll(md.parse(`[a **bold** page](${ORIGIN}/acme/web/42 "t")`));
      expect(pills(doc)).toEqual([]);
      expect(md.serialize(doc)).toBe(`[a **bold** page](${ORIGIN}/acme/web/42 "t")\n`);
    });
  });

  describe("refInputRuleTransaction (space)", () => {
    function typedSpace(text: string, context: AppUrlRefContext | null = CONTEXT) {
      const doc = paragraph(schema.text(text));
      const end = 1 + text.length;
      const state = EditorState.create({ doc, selection: TextSelection.create(doc, end) });
      const token = text.split(" ").pop() ?? "";
      return refInputRuleTransaction(state, token, end, end, context);
    }

    it("converts a typed app URL and keeps the space", () => {
      const tr = typedSpace(`see ${ORIGIN}/acme/web/42`);
      if (!tr) throw new Error("no transaction");
      expect(pills(tr.doc).map((pill) => pill.href)).toEqual(["unc://web/task/42"]);
      expect(md.serialize(tr.doc).trim()).toBe("see unc://web/task/42");
      expect(tr.doc.textBetween(0, tr.doc.content.size, "", "#")).toBe("see # ");
      expect(tr.selection.from).toBe(tr.doc.content.size - 1);
    });

    it("converts a typed custom ref and leaves trailing punctuation as text", () => {
      const tr = typedSpace("memory://3.");
      if (!tr) throw new Error("no transaction");
      expect(pills(tr.doc).map((pill) => pill.href)).toEqual(["memory://3"]);
      expect(tr.doc.textBetween(0, tr.doc.content.size, "", "#")).toBe("#. ");
    });

    it("lets the space through for ordinary words and foreign URLs", () => {
      expect(typedSpace("hello")).toBeNull();
      expect(typedSpace("https://example.com/acme/web/42")).toBeNull();
      expect(typedSpace(`${ORIGIN}/acme/web/42`, null)).toBeNull();
    });

    it("lets a multi-character input through whose token is not in the document yet", () => {
      // Inserting a memory ref followed by a space into an empty paragraph: the rule sees the
      // whole token, and the document holds none of it.
      const doc = paragraph();
      const state = EditorState.create({ doc, selection: TextSelection.create(doc, 1) });
      const token = "memory://3";
      expect(refInputRuleTransaction(state, token, 1 + token.length, 1, CONTEXT)).toBeNull();
    });

    it("queues a revision lookup and inserts only the space", () => {
      const tr = typedSpace(REVISION_URL);
      if (!tr) throw new Error("no transaction");
      expect(pills(tr.doc)).toEqual([]);
      expect(tr.doc.textContent).toBe(`${REVISION_URL} `);
    });
  });
});
