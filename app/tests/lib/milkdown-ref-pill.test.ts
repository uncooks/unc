import {
  type Decoration,
  DecorationSet,
  type EditorView,
  type MarkViewConstructor,
  type NodeViewConstructor,
} from "@milkdown/kit/prose/view";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type DOMOutputSpec,
  type Node as PMNode,
  type NodeType,
  Schema,
} from "@milkdown/kit/prose/model";
import {
  type Command,
  EditorState,
  TextSelection,
  type Transaction,
} from "@milkdown/kit/prose/state";
import { softBreakSchema } from "@/lib/milkdown-hardbreak-schema";
import { untitledImageSchema } from "@/lib/milkdown-image-schema";
import { customProtocolLinkSchema, linkView } from "@/lib/milkdown-link-schema";
import { mentionQueryRange } from "@/lib/milkdown-mention";
import {
  createRefPillContextPlugin,
  deleteAdjacentRefPill,
  fileLinksInert,
  foreignRefPillDecorations,
  inertFilePillDecorations,
  inertRefPillDOM,
  refPillPlugins,
  refPillSpec,
  refPillsTransaction,
  refPillView,
  refsMarkdown,
  removedRefs,
  setFileLinksInert,
  uploadRefs,
} from "@/lib/milkdown-ref-pill";
import { REF_PILL } from "@/lib/ref-pill-node";
import { headlessMilkdown, type HeadlessMilkdown } from "../helpers/milkdown-headless";
import {
  addUploadPlaceholders,
  releaseUploadReservation,
  reserveUploadPosition,
  resolveUploadPlaceholder,
  uploadPlaceholderPlugin,
  uploadPlaceholders,
  uploadReservation,
} from "@/lib/milkdown-upload-placeholder";
import { Transform } from "@milkdown/kit/prose/transform";
import { createValueSwapTransaction, planValueSwap } from "@/lib/milkdown-value-swap";

describe("milkdown-ref-pill", () => {
  /**
   * Unit tests for the ref pill node (`src/lib/milkdown-ref-pill.ts`) and the
   * mention range helper (`src/lib/milkdown-mention.ts`).
   *
   * The Markdown cases run the real commonmark + gfm parser and serializer
   * headless (see `tests/helpers/milkdown-headless.ts`). Click behaviour, the
   * keymap's registration order and the popover live in the e2e specs, because
   * vitest runs `environment: "node"` and a composed editor view needs a DOM.
   */

  let md: HeadlessMilkdown;
  let schema: Schema;

  beforeAll(async () => {
    md = await headlessMilkdown(
      [customProtocolLinkSchema, untitledImageSchema, refPillPlugins].flat(),
    );
    schema = md.schema;
  });

  interface PillView {
    href: string;
    label: string;
    title: string | null;
    bare: boolean;
  }

  function pillsIn(doc: PMNode): PillView[] {
    const out: PillView[] = [];
    doc.descendants((node) => {
      if (node.type.name !== REF_PILL) return true;
      out.push(node.attrs as PillView);
      return false;
    });
    return out;
  }

  function linkMarkHrefs(doc: PMNode): string[] {
    const out: string[] = [];
    doc.descendants((node) => {
      for (const mark of node.marks) {
        if (mark.type.name === "link") out.push(String(mark.attrs.href));
      }
    });
    return out;
  }

  /** A state over `markdown` with the caret at `caret` (default: end of the first paragraph). */
  function stateOf(markdown: string, caret?: number): EditorState {
    const doc = md.parse(markdown);
    const pos = caret ?? paragraphEnd(doc);
    return EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
  }

  function pillType(): NodeType {
    const type = schema.nodes[REF_PILL];
    if (!type) throw new Error("ref_pill is not in the schema");
    return type;
  }

  /** End of the first paragraph's content. */
  function paragraphEnd(doc: PMNode): number {
    return doc.firstChild ? doc.firstChild.nodeSize - 1 : 0;
  }

  /** Run a command and return the state it dispatched, or null. */
  function run(command: Command, state: EditorState): EditorState | null {
    let next: EditorState | null = null;
    command(state, (tr) => {
      next = state.apply(tr);
    });
    return next;
  }

  function apply(state: EditorState, tr: Transaction | null): EditorState {
    if (!tr) throw new Error("expected a transaction");
    return state.apply(tr);
  }

  describe("ref pill Markdown round trip", () => {
    it.each([
      "See [a memory](memory://1) here.",
      "See memory://717 here.",
      "Bare at the end unc://p/task/7",
      '[titled](memory://1 "The title")',
      "<unc://p/task/2>",
      "**bold [x](agent://coordinator)** and file://src/a.ts.",
      "hi [a](memory://1) **b** foo_bar_baz unc://p/task/1 <unc://p/task/2> [x *y*](memory://3)",
    ])("%s", (source) => {
      expect(md.serialize(md.parse(source))).toBe(`${source}\n`);
    });

    it("parses a plain-label link into a pill with its label and title", () => {
      expect(pillsIn(md.parse('[a memory](memory://1 "t")'))).toEqual([
        { href: "memory://1", label: "a memory", title: "t", bare: false },
      ]);
    });

    it("parses a bare ref into a bare pill labelled with the ref", () => {
      expect(pillsIn(md.parse("See memory://717 here."))).toEqual([
        { href: "memory://717", label: "memory://717", title: null, bare: true },
      ]);
    });

    it("parses an autolink into a pill that is not bare", () => {
      expect(pillsIn(md.parse("<unc://p/task/2>"))).toEqual([
        { href: "unc://p/task/2", label: "unc://p/task/2", title: null, bare: false },
      ]);
    });

    it("keeps a link mark when the label has formatting", () => {
      const doc = md.parse("[x *y*](memory://3)");
      expect(pillsIn(doc)).toEqual([]);
      expect(linkMarkHrefs(doc)).toEqual(["memory://3", "memory://3"]);
    });

    it("leaves ordinary links as link marks", () => {
      const doc = md.parse("[site](https://example.com)");
      expect(pillsIn(doc)).toEqual([]);
      expect(linkMarkHrefs(doc)).toEqual(["https://example.com"]);
    });
  });

  // The boundary rules run over a block's whole visible text, so a formatting
  // edge cannot hide the character they decide on, in either direction.
  describe("bare refs", () => {
    const bareHrefs = (source: string) => pillsIn(md.parse(source)).map((pill) => pill.href);

    it("finds every ref in a block and every block in a document", () => {
      expect(bareHrefs("unc://p/task/7 and file://a.ts\n\nthen memory://12")).toEqual([
        "unc://p/task/7",
        "file://a.ts",
        "memory://12",
      ]);
    });

    it("reads across a formatting edge", () => {
      expect(bareHrefs("**x**memory://12")).toEqual([]);
      expect(bareHrefs("*file://src/a*(b).ts")).toEqual([]);
    });

    it("still finds a ref that merely follows a formatted run", () => {
      expect(bareHrefs("**bold** memory://12")).toEqual(["memory://12"]);
    });

    it("drops a ref split across a formatting edge rather than linking half of it", () => {
      expect(bareHrefs("file://**src**/a.ts")).toEqual([]);
    });

    it("leaves code alone", () => {
      expect(bareHrefs("`memory://12`")).toEqual([]);
      expect(bareHrefs("```\nmemory://12\n```")).toEqual([]);
    });

    it("does not split the label of an existing link", () => {
      expect(pillsIn(md.parse("[see memory://12](memory://13)"))).toEqual([
        { href: "memory://13", label: "see memory://12", title: null, bare: false },
      ]);
    });

    it("treats an image as a boundary", () => {
      const doc = md.parse("file://src/a![i](x.png)(b).ts");
      expect(pillsIn(doc).map((pill) => pill.href)).toEqual(["file://src/a"]);
      expect(doc.firstChild?.child(1).type.name).toBe("image");
    });

    it("keeps an image with no title or alt, and writes it back without one", () => {
      for (const source of ["![i](x.png)", "![](x.png)", '![i](x.png "T")']) {
        const doc = md.parse(source);
        expect(doc.firstChild?.firstChild?.type.name).toBe("image");
        expect(md.serialize(doc).trim()).toBe(source);
      }
    });

    it("applies the trailing-punctuation trim", () => {
      expect(bareHrefs("See memory://717.")).toEqual(["memory://717"]);
    });
  });

  describe("ref pill DOM", () => {
    it("renders kind, icon and label, and omits a non-custom href", () => {
      const pill = pillType().create({ href: "unc://p/task/7", label: "Plan" });
      expect(refPillSpec.toDOM?.(pill)).toEqual([
        "a",
        {
          class: "md-ref",
          "data-ref-kind": "task",
          contenteditable: "false",
          href: "unc://p/task/7",
          "data-ref-project": "p",
        },
        [
          "http://www.w3.org/2000/svg svg",
          { class: "md-ref-icon", "aria-hidden": "true", focusable: "false" },
          ["http://www.w3.org/2000/svg use", { href: "#ref-icon-task" }],
        ],
        ["span", { class: "md-ref-label" }, "Plan"],
      ]);
      const hostile = pillType().create({ href: "javascript:alert(1)", label: "x" });
      const [, attrs] = refPillSpec.toDOM?.(hostile) as [string, Record<string, string>];
      expect(attrs.href).toBeUndefined();
      expect(attrs["data-ref-kind"]).toBe("link");
    });

    const fakeAnchor = (attrs: Record<string, string>, label: string) => ({
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => name in attrs,
      querySelector: (selector: string) =>
        selector === ".md-ref-label" ? { textContent: label } : null,
      textContent: `icon${label}`,
    });

    it("parses the label from the label span and rejects other protocols", () => {
      const rule = refPillSpec.parseDOM?.[0];
      const getAttrs = rule && "tag" in rule ? rule.getAttrs : undefined;
      expect(rule && "priority" in rule ? rule.priority : undefined).toBe(60);
      expect(
        getAttrs?.(fakeAnchor({ href: "memory://1", "data-ref-bare": "" }, "memory://1") as never),
      ).toEqual({ href: "memory://1", label: "memory://1", title: null, bare: true });
      expect(getAttrs?.(fakeAnchor({ href: "https://x.test" }, "x") as never)).toBe(false);
    });
  });

  describe("foreign project pills", () => {
    const foreignPositions = (markdown: string, slug: string | null) => {
      const doc = md.parse(markdown);
      return foreignRefPillDecorations(doc, slug)
        .find()
        .map((decoration) => doc.nodeAt(decoration.from)?.attrs.href as string);
    };

    it("decorates labeled task pills outside the context project only", () => {
      const markdown =
        "[#6 Hub](unc://hub/task/6) [#7 Go](unc://go/task/7) unc://hub/task/8 [Doc](unc://hub/document/2)";
      expect(foreignPositions(markdown, "go")).toEqual(["unc://hub/task/6"]);
      expect(foreignPositions(markdown, "hub")).toEqual(["unc://go/task/7"]);
      expect(foreignPositions(markdown, null)).toEqual([]);
    });

    it("titles a foreign pill with its authored title, else its label, and the full slug", () => {
      // A node decoration keeps its DOM attributes on its (untyped) `type`.
      const foreignAttrs = (markdown: string) =>
        (
          foreignRefPillDecorations(md.parse(markdown), "go").find() as (Decoration & {
            type: { attrs: Record<string, string> };
          })[]
        ).map((decoration) => decoration.type.attrs);
      expect(foreignAttrs("[#6 Hub](unc://hub/task/6)")).toEqual([
        { "data-ref-foreign": "", title: "#6 Hub · hub" },
      ]);
      expect(foreignAttrs('[Runbook](unc://hub/task/6 "Run after staging")')).toEqual([
        { "data-ref-foreign": "", title: "Run after staging · hub" },
      ]);
    });

    it("names the project on a labeled task pill, never on a bare one", () => {
      const labeled = pillType().create({ href: "unc://hub/task/6", label: "#6 Hub" });
      const bare = pillType().create({
        href: "unc://hub/task/6",
        label: "unc://hub/task/6",
        bare: true,
      });
      const attrsOf = (node: PMNode) =>
        (refPillSpec.toDOM?.(node) as [string, Record<string, string>])[1];
      expect(attrsOf(labeled)["data-ref-project"]).toBe("hub");
      expect(attrsOf(bare)["data-ref-project"]).toBeUndefined();
    });
  });

  describe("inert file references", () => {
    /**
     * The editor view needs a DOM, which vitest's node environment lacks, so
     * the views run against a minimal document and a view stand-in that keeps
     * what ProseMirror would: the state, the plugin decorations, and the view
     * constructors `setProps` hands over. The e2e spec clicks the real thing.
     */
    interface FakeElement {
      nodeType: number;
      nodeName: string;
      attributes: Map<string, string>;
      childNodes: FakeElement[];
      text?: string;
      setAttribute: (name: string, value: string) => void;
      setAttributeNS: (ns: string, name: string, value: string) => void;
      appendChild: (child: FakeElement) => FakeElement;
    }
    const element = (nodeName: string): FakeElement => {
      const node: FakeElement = {
        nodeType: 1,
        nodeName: nodeName.toUpperCase(),
        attributes: new Map(),
        childNodes: [],
        setAttribute: (name, value) => {
          node.attributes.set(name, value);
        },
        setAttributeNS: (_ns, name, value) => {
          node.attributes.set(name, value);
        },
        appendChild: (child) => {
          node.childNodes.push(child);
          return child;
        },
      };
      return node;
    };
    const fakeDocument = {
      createElement: element,
      createElementNS: (_ns: string, name: string) => element(name),
      createTextNode: (text: string) => ({ ...element("#text"), nodeType: 3, text }),
    };
    const textOf = (node: FakeElement): string =>
      node.text ?? node.childNodes.map((child) => textOf(child)).join("");

    const markdown =
      "See [README](file://README.md), [*README*](file://README.md) and [Plan](unc://p/task/7).";

    interface ViewConstructors {
      nodeViews: Record<string, NodeViewConstructor>;
      markViews: Record<string, MarkViewConstructor>;
    }
    interface FakeView {
      isDestroyed: boolean;
      composing: boolean;
      state: EditorState;
      dom: {
        ownerDocument: typeof fakeDocument;
        addEventListener: (type: string, listener: () => void) => void;
      };
      props: ViewConstructors;
      setProps: (next: Partial<ViewConstructors>) => void;
      dispatch: (tr: Transaction) => void;
    }
    /** The fake DOM a view constructor drew into. */
    const drawnElement = (dom: Node | undefined): FakeElement => dom as never;

    function mountedView() {
      const plugin = createRefPillContextPlugin();
      const listeners = new Map<string, () => void>();
      const view: FakeView = {
        isDestroyed: false,
        composing: false,
        state: EditorState.create({ doc: md.parse(markdown), plugins: [plugin] }),
        dom: {
          ownerDocument: fakeDocument,
          addEventListener: (type: string, listener: () => void) => {
            listeners.set(type, listener);
          },
        },
        props: { nodeViews: { [REF_PILL]: refPillView }, markViews: { link: linkView } },
        setProps(next) {
          view.props = { ...view.props, ...next };
        },
        dispatch(tr) {
          view.state = view.state.apply(tr);
        },
      };
      const asView = (): EditorView => view as never;
      /** Every file reference as the view's current constructors draw it. */
      const render = () => {
        const decorations = plugin.props.decorations?.call(plugin, view.state) as
          | DecorationSet
          | undefined;
        const out: { pill: FakeElement[]; link: FakeElement[]; linkText: string[] } = {
          pill: [],
          link: [],
          linkText: [],
        };
        view.state.doc.descendants((node, pos) => {
          if (node.type.name === REF_PILL) {
            const pillView = view.props.nodeViews[REF_PILL];
            const found = decorations?.find(pos, pos + node.nodeSize) ?? [];
            const drawn = pillView?.(node, asView(), () => pos, found, DecorationSet.empty);
            if (drawn && String(node.attrs.href).startsWith("file:"))
              out.pill.push(drawnElement(drawn.dom));
            return false;
          }
          const link = node.marks.find((mark) => mark.type.name === "link");
          if (link) {
            const drawn = view.props.markViews.link?.(link, asView(), true);
            out.link.push(drawnElement(drawn?.dom));
            out.linkText.push(
              `${node.text ?? ""}:${node.marks.map((mark) => mark.type.name).join("+")}`,
            );
          }
          return true;
        });
        return out;
      };
      return { view, asView, render, listeners };
    }

    it("draws file pills and formatted file links as spans while inert, as links otherwise", () => {
      const { view, asView, render } = mountedView();
      const saved = md.serialize(view.state.doc);
      const live = render();
      expect(live.pill.map((dom) => [dom.nodeName, dom.attributes.get("href")])).toEqual([
        ["A", "file://README.md"],
      ]);
      expect(live.link.map((dom) => [dom.nodeName, dom.attributes.get("href")])).toEqual([
        ["A", "file://README.md"],
      ]);

      const constructors = view.props;
      setFileLinksInert(asView(), true);
      expect(fileLinksInert(asView())).toBe(true);
      // New constructors are what makes ProseMirror redraw the mark views.
      expect(view.props.nodeViews).not.toBe(constructors.nodeViews);
      expect(view.props.markViews.link).not.toBe(constructors.markViews.link);
      const inert = render();
      const [pill] = inert.pill;
      const [link] = inert.link;
      expect(pill?.nodeName).toBe("SPAN");
      expect(Object.fromEntries(pill?.attributes ?? [])).toEqual({
        class: "md-ref",
        "data-ref-kind": "file",
        contenteditable: "false",
        "data-ref-inert": "",
      });
      expect(textOf(pill ?? element("x"))).toBe("README");
      expect(link?.nodeName).toBe("SPAN");
      expect(Object.fromEntries(link?.attributes ?? [])).toEqual({ "data-ref-inert": "" });
      // The emphasis is its own mark inside the link: it keeps rendering.
      expect(inert.linkText).toEqual(["README:emphasis+link"]);
      // No href, role or tab stop: a span is neither a link nor focusable.
      for (const dom of [pill, link]) {
        expect(dom?.attributes.has("href")).toBe(false);
        expect(dom?.attributes.has("role")).toBe(false);
        expect(dom?.attributes.has("tabindex")).toBe(false);
      }
      expect(md.serialize(view.state.doc)).toBe(saved);

      setFileLinksInert(asView(), false);
      const again = render();
      expect(again.pill.map((dom) => dom.nodeName)).toEqual(["A"]);
      expect(again.link.map((dom) => dom.attributes.get("href"))).toEqual(["file://README.md"]);
      expect(md.serialize(view.state.doc)).toBe(saved);
    });

    it("rebuilds a pill whose inertness changed and keeps every other pill's DOM", () => {
      const doc = md.parse(markdown);
      const positions: { node: PMNode; pos: number }[] = [];
      doc.descendants((node, pos) => {
        if (node.type.name === REF_PILL) positions.push({ node, pos });
        return node.type.name !== REF_PILL;
      });
      const view: EditorView = { dom: { ownerDocument: fakeDocument } } as never;
      const inert = inertFilePillDecorations(doc);
      const [file, task] = positions;
      if (!file || !task) throw new Error("Expected a file pill and a task pill");
      const drawn = refPillView(file.node, view, () => file.pos, [], DecorationSet.empty);
      expect(drawn.update?.(file.node, inert, DecorationSet.empty)).toBe(false);
      expect(drawn.update?.(file.node, [], DecorationSet.empty)).toBe(true);
      const plan = refPillView(task.node, view, () => task.pos, [], DecorationSet.empty);
      expect(
        inert.map((decoration) => doc.nodeAt(decoration.from)?.attrs.href as string | undefined),
      ).toEqual(["file://README.md"]);
      expect(plan.update?.(task.node, [], DecorationSet.empty)).toBe(true);
      expect(inertRefPillDOM(file.node)).toEqual([
        "span",
        {
          class: "md-ref",
          "data-ref-kind": "file",
          contenteditable: "false",
          "data-ref-inert": "",
        },
        ...(refPillSpec.toDOM?.(file.node) as readonly DOMOutputSpec[]).slice(2),
      ]);
    });

    it("waits for a composition to end before redrawing", () => {
      const { view, asView, listeners } = mountedView();
      view.composing = true;
      setFileLinksInert(asView(), true);
      expect(fileLinksInert(asView())).toBe(false);
      view.composing = false;
      listeners.get("compositionend")?.();
      expect(fileLinksInert(asView())).toBe(true);
    });

    it.each([
      [false, [true, false]],
      [true, [false, true]],
    ])(
      "applies only the latest request when a composition ends (inert at start: %s)",
      (initial, requests) => {
        const { view, asView, render, listeners } = mountedView();
        setFileLinksInert(asView(), initial);
        view.composing = true;
        for (const inert of requests) setFileLinksInert(asView(), inert);
        expect(fileLinksInert(asView())).toBe(initial);
        view.composing = false;
        listeners.get("compositionend")?.();
        expect(fileLinksInert(asView())).toBe(initial);
        const drawn = render();
        expect([...drawn.pill, ...drawn.link].map((dom) => dom.nodeName)).toEqual(
          initial ? ["SPAN", "SPAN"] : ["A", "A"],
        );
      },
    );
  });

  describe("deleteAdjacentRefPill", () => {
    const source = "a [p](memory://1) b";

    it("Backspace right after a pill removes the whole pill", () => {
      // Paragraph content: "a " (pos 1-3), pill (3-4), " b". The caret sits at 4.
      const next = run(deleteAdjacentRefPill("backward"), stateOf(source, 4));
      expect(next && md.serialize(next.doc)).toBe("a  b\n");
    });

    it("Delete right before a pill removes the whole pill", () => {
      const next = run(deleteAdjacentRefPill("forward"), stateOf(source, 3));
      expect(next && pillsIn(next.doc)).toEqual([]);
    });

    it("leaves other positions to the default handlers", () => {
      expect(deleteAdjacentRefPill("backward")(stateOf(source, 3))).toBe(false);
      expect(deleteAdjacentRefPill("forward")(stateOf(source, 4))).toBe(false);
    });
  });

  describe("removedRefs", () => {
    it("reports hrefs whose last pill is gone", () => {
      const prev = md.parse("[a](memory://1) [b](memory://2) memory://2 [c](memory://3)");
      const next = md.parse("[b](memory://2) [c](memory://3)");
      expect(removedRefs(prev, next)).toEqual(["memory://1"]);
    });

    it("does not report an href that still has a pill", () => {
      const prev = md.parse("[a](memory://1) memory://1");
      const next = md.parse("memory://1");
      expect(removedRefs(prev, next)).toEqual([]);
    });
  });

  describe("refPillsTransaction", () => {
    it.each([
      ["a`b.txt", "[a\\`b.txt](upload://u1) \n"],
      ["a*b*.txt", "[a\\*b\\*.txt](upload://u1) \n"],
      ["a]b.txt", "[a\\]b.txt](upload://u1) \n"],
    ])("stores the label %s literally", (label, markdown) => {
      const state = stateOf("");
      const next = apply(
        state,
        refPillsTransaction(state, { from: 1, to: 1, refs: [{ href: "upload://u1", label }] }),
      );
      expect(pillsIn(next.doc)).toEqual([{ href: "upload://u1", label, title: null, bare: false }]);
      const serialized = md.serialize(next.doc);
      expect(serialized).toBe(markdown);
      expect(pillsIn(md.parse(serialized)).map((pill) => pill.label)).toEqual([label]);
    });

    it("replaces the range, adds a space after each pill and parks the caret after the last", () => {
      const state = stateOf("see @me");
      const next = apply(
        state,
        refPillsTransaction(state, {
          from: 5,
          to: 8,
          refs: [
            { href: "memory://1", label: "one" },
            { href: "memory://2", label: "two" },
          ],
        }),
      );
      expect(md.serialize(next.doc)).toBe("see [one](memory://1) [two](memory://2) \n");
      expect(next.selection.from).toBe(paragraphEnd(next.doc));
    });

    it("skips hrefs outside the custom protocols", () => {
      const state = stateOf("");
      expect(
        refPillsTransaction(state, {
          from: 1,
          to: 1,
          refs: [{ href: "javascript:x", label: "x" }],
        }),
      ).toBeNull();
    });
  });

  describe("upload ref helpers", () => {
    it("builds pill inputs and escaped Markdown", () => {
      const refs = uploadRefs([{ id: "u1", filename: "a]b*c.txt" }]);
      expect(refs).toEqual([{ href: "upload://u1", label: "a]b*c.txt" }]);
      expect(refsMarkdown(refs)).toBe("[a\\]b\\*c.txt](upload://u1) ");
    });
  });

  describe("mentionQueryRange", () => {
    it("maps the query to positions across an earlier pill", () => {
      // "x " (1-3), pill (3-4), " @que" (4-9).
      const state = stateOf("x [p](memory://1) @que");
      expect(mentionQueryRange(state)).toEqual({ from: 5, to: 9, query: "que", trigger: "@" });
      expect(state.doc.textBetween(5, 9)).toBe("@que");
    });

    it("returns null without an @, across whitespace, or across a pill", () => {
      expect(mentionQueryRange(stateOf("plain"))).toBeNull();
      expect(mentionQueryRange(stateOf("@a b"))).toBeNull();
      expect(mentionQueryRange(stateOf("@a[p](memory://1)b"))).toBeNull();
    });
  });
});

describe("milkdown-upload-placeholder", () => {
  /**
   * Unit tests for pending upload pills (`src/lib/milkdown-upload-placeholder.ts`):
   * plugin state over a plain `EditorState` built on the headless schema. The
   * widget DOM and the empty-field prompt live in `e2e/prose-input.spec.ts`.
   */

  let md: HeadlessMilkdown;

  beforeAll(async () => {
    md = await headlessMilkdown(
      [customProtocolLinkSchema, untitledImageSchema, refPillPlugins].flat(),
    );
  });

  const plugin = uploadPlaceholderPlugin();

  /**
   * A state over `markdown` with the caret at `caret`, by default the end of the
   * first block's content.
   */
  function stateOf(markdown: string, at?: number): EditorState {
    const doc = md.parse(markdown);
    const caret = at ?? (doc.firstChild ? doc.firstChild.nodeSize - 1 : 0);
    return EditorState.create({
      doc,
      selection: TextSelection.create(doc, caret),
      plugins: [plugin],
    });
  }

  function labels(state: EditorState): string[] {
    return uploadPlaceholders(state).map((entry) => entry.label);
  }

  function pillLabels(doc: PMNode): string[] {
    const out: string[] = [];
    doc.descendants((node) => {
      if (node.type.name === REF_PILL) out.push(String(node.attrs.label));
      return true;
    });
    return out;
  }

  function add(state: EditorState, names: string[]): { state: EditorState; ids: number[] } {
    const { tr, ids } = addUploadPlaceholders(state, names);
    return { state: state.apply(tr), ids };
  }

  function resolve(state: EditorState, id: number | undefined, name: string | null): EditorState {
    if (id === undefined) throw new Error("no id");
    const result = resolveUploadPlaceholder(
      state,
      id,
      name === null ? null : { href: `upload://${name}`, label: name },
    );
    if (!result) throw new Error("placeholder is gone");
    return state.apply(result.tr);
  }

  function attributes(state: EditorState): Record<string, string> {
    const attrs = plugin.props.attributes;
    return typeof attrs === "function" ? attrs.call(plugin, state) : (attrs ?? {});
  }

  function serialize(state: EditorState): string {
    return md.serialize(state.doc);
  }

  describe("upload placeholders", () => {
    it("adds one placeholder per file at the caret without touching the document", () => {
      const start = stateOf("Hello");
      const { state } = add(start, ["a.log", "b.log"]);
      expect(labels(state)).toEqual(["a.log", "b.log"]);
      expect(uploadPlaceholders(state).map((entry) => entry.pos)).toEqual([6, 6]);
      expect(state.doc.eq(start.doc)).toBe(true);
      expect(serialize(state)).toBe("Hello\n");
    });

    it("turns a placeholder into the upload pill in place and keeps the caret after it", () => {
      const { state, ids } = add(stateOf("Hello"), ["a.log"]);
      const next = resolve(state, ids[0], "a.log");
      expect(labels(next)).toEqual([]);
      expect(serialize(next)).toBe("Hello[a.log](upload://a.log) \n");
      expect(next.selection.from).toBe(next.doc.firstChild ? next.doc.firstChild.nodeSize - 1 : -1);
    });

    it.each([
      ["bullet", "- target text\n- sibling"],
      ["ordered", "1. target text\n2. sibling"],
      ["nested", "- parent\n  - target text\n  - sibling"],
    ])("keeps upload insertions and deletion inside a %s list paragraph", (_kind, markdown) => {
      const doc = md.parse(markdown);
      let paragraphStart = -1;
      doc.descendants((node, pos) => {
        if (node.type.name === "paragraph" && node.textContent === "target text")
          paragraphStart = pos + 1;
      });
      expect(paragraphStart).toBeGreaterThan(0);
      for (const offset of [0, 7, 11]) {
        const start = stateOf(markdown, paragraphStart + offset);
        const { state, ids } = add(start, ["a.log"]);
        const next = resolve(state, ids[0], "a.log");
        const expected = markdown.replace(
          "target text",
          `${"target text".slice(0, offset)}[a.log](upload://a.log) ${"target text".slice(offset)}`,
        );
        expect(md.parse(serialize(next)).eq(md.parse(expected))).toBe(true);
        expect(next.selection.$from.parent.type.name).toBe("paragraph");
        expect(next.selection.$from.node(-1).type.name).toBe("list_item");
        // First Backspace takes the separator space, then the adjacent atom.
        const caret = next.selection.from;
        const withoutSpace = next.apply(next.tr.delete(caret - 1, caret));
        let restored = withoutSpace;
        expect(
          deleteAdjacentRefPill("backward")(withoutSpace, (tr) => {
            restored = withoutSpace.apply(tr);
          }),
        ).toBe(true);
        expect(restored.doc.eq(start.doc)).toBe(true);
      }
    });

    it("drops a placeholder on cancel and leaves the text alone", () => {
      const { state, ids } = add(stateOf("Hello"), ["a.log"]);
      const next = resolve(state, ids[0], null);
      expect(labels(next)).toEqual([]);
      expect(serialize(next)).toBe("Hello\n");
    });

    it("keeps text typed at the caret after the placeholder", () => {
      const { state, ids } = add(stateOf("Hello"), ["a.log"]);
      const typed = state.apply(state.tr.insertText("more"));
      expect(uploadPlaceholders(typed)[0]?.pos).toBe(6);
      const next = resolve(typed, ids[0], "a.log");
      expect(serialize(next)).toBe("Hello[a.log](upload://a.log) more\n");
    });

    it("maps through edits before it", () => {
      const { state, ids } = add(stateOf("Hello"), ["a.log"]);
      const edited = state.apply(state.tr.insertText("Oh, ", 1));
      const next = resolve(edited, ids[0], "a.log");
      expect(serialize(next)).toBe("Oh, Hello[a.log](upload://a.log) \n");
    });

    it("goes when an edit deletes across it, and resolving it then returns null", () => {
      const { state, ids } = add(stateOf("Hello"), ["a.log"]);
      const cleared = state.apply(state.tr.delete(1, 6));
      // The caret was at the end of the deleted range: the deletion took the
      // placeholder's left side only, so it survives.
      expect(labels(cleared)).toEqual(["a.log"]);
      const all = state.apply(
        state.tr.replaceWith(0, state.doc.content.size, md.parse("Other").content),
      );
      expect(labels(all)).toEqual([]);
      expect(resolveUploadPlaceholder(all, ids[0] ?? -1, null)).toBeNull();
    });

    it.each([
      ["first file lands first", ["a", "b"]],
      ["second file lands first", ["b", "a"]],
    ])("keeps creation order within one batch when the %s", (_name, landing) => {
      const { state, ids } = add(stateOf("x"), ["a", "b"]);
      const idOf = { a: ids[0], b: ids[1] } as Record<string, number | undefined>;
      let next = state;
      for (const name of landing) next = resolve(next, idOf[name], name);
      expect(pillLabels(next.doc)).toEqual(["a", "b"]);
    });

    it.each([
      ["the earlier batch lands first", ["a", "b"]],
      ["the later batch lands first", ["b", "a"]],
    ])("keeps creation order across overlapping batches when %s", (_name, landing) => {
      const first = add(stateOf("x"), ["a"]);
      const second = add(first.state, ["b"]);
      const idOf = { a: first.ids[0], b: second.ids[0] } as Record<string, number | undefined>;
      let next = second.state;
      for (const name of landing) next = resolve(next, idOf[name], name);
      expect(pillLabels(next.doc)).toEqual(["a", "b"]);
      expect(serialize(next)).toBe("x[a](upload://a) [b](upload://b) \n");
    });

    it("does not cross a placeholder created earlier at the same spot", () => {
      const first = add(stateOf("x"), ["a"]);
      const second = add(first.state, ["b"]);
      const afterB = resolve(second.state, second.ids[0], "b");
      expect(uploadPlaceholders(afterB)[0]?.pos).toBe(2);
      const done = resolve(afterB, first.ids[0], "a");
      expect(pillLabels(done.doc)).toEqual(["a", "b"]);
    });

    // A code block takes text only, so each insert splits it around a new
    // paragraph and spans more than the pill itself.
    it.each([
      ["one batch, first file lands first", false, ["a", "b"]],
      ["one batch, second file lands first", false, ["b", "a"]],
      ["two batches, earlier lands first", true, ["a", "b"]],
      ["two batches, later lands first", true, ["b", "a"]],
    ])("keeps creation order inside a code block: %s", (_name, separate, landing) => {
      // Caret between "a" and "b" of the code text.
      const start = stateOf("```\nab\n```", 2);
      let state: EditorState;
      let idOf: Record<string, number | undefined>;
      if (separate) {
        const first = add(start, ["a"]);
        const second = add(first.state, ["b"]);
        state = second.state;
        idOf = { a: first.ids[0], b: second.ids[0] };
      } else {
        const batch = add(start, ["a", "b"]);
        state = batch.state;
        idOf = { a: batch.ids[0], b: batch.ids[1] };
      }
      for (const name of landing) state = resolve(state, idOf[name], name);
      expect(pillLabels(state.doc)).toEqual(["a", "b"]);
      expect(labels(state)).toEqual([]);
    });

    it("marks the editor while any placeholder exists", () => {
      const start = stateOf("");
      expect(attributes(start)).toEqual({});
      const { state, ids } = add(start, ["a.log"]);
      expect(attributes(state)).toEqual({ "data-upload-pending": "" });
      const failed = resolve(state, ids[0], null);
      expect(attributes(failed)).toEqual({});
      expect(serialize(failed)).toBe("");
    });

    it("keeps placeholder transactions out of the undo history", () => {
      const { tr } = addUploadPlaceholders(stateOf("x"), ["a"]);
      expect(tr.getMeta("addToHistory")).toBe(false);
      expect(reserveUploadPosition(stateOf("x")).getMeta("addToHistory")).toBe(false);
    });
  });

  describe("upload reservation", () => {
    /** `state` with the caret moved to `at`. */
    function caretAt(state: EditorState, at: number): EditorState {
      return state.apply(state.tr.setSelection(TextSelection.create(state.doc, at)));
    }

    it("places the next batch at the reserved position, mapped, wherever the caret went", () => {
      // "/" was typed and deleted between "Hello " and "world": position 7.
      const reserved = (() => {
        const start = stateOf("Hello world", 7);
        return start.apply(reserveUploadPosition(start));
      })();
      expect(uploadReservation(reserved)).toBe(7);
      // The picker is open: a tap moves the caret to the end and text lands
      // before the reservation.
      const moved = caretAt(reserved, 12);
      const typed = moved.apply(moved.tr.insertText("Oh ", 1));
      expect(uploadReservation(typed)).toBe(10);

      const { state, ids } = add(typed, ["a.log", "b.log"]);
      expect(uploadPlaceholders(state).map((entry) => entry.pos)).toEqual([10, 10]);
      expect(uploadReservation(state)).toBeNull();
      const landed = resolve(resolve(state, ids[0], "a.log"), ids[1], "b.log");
      expect(serialize(landed)).toMatch(/^Oh Hello \[a\.log\]\(upload:\/\/a\.log\) \[b\.log\]/);
      expect(serialize(landed)).toMatch(/\) world\n$/);
    });

    it("is consumed once: the next upload goes to the caret", () => {
      const start = stateOf("Hello world", 7);
      const { state: first } = add(start.apply(reserveUploadPosition(start)), ["a.log"]);
      const { state } = add(caretAt(first, 12), ["b.log"]);
      expect(uploadPlaceholders(state).map((entry) => entry.pos)).toEqual([7, 12]);
    });

    it("goes when released, and releasing nothing is no transaction", () => {
      const start = stateOf("Hello world", 7);
      expect(releaseUploadReservation(start)).toBeNull();
      const reserved = start.apply(reserveUploadPosition(start));
      const release = releaseUploadReservation(reserved);
      if (!release) throw new Error("no release transaction");
      const released = reserved.apply(release);
      expect(uploadReservation(released)).toBeNull();
      const { state } = add(caretAt(released, 12), ["a.log"]);
      expect(uploadPlaceholders(state)[0]?.pos).toBe(12);
    });

    it("goes when an edit deletes across it, and the upload falls back to the caret", () => {
      const start = stateOf("Hello world", 7);
      const reserved = start.apply(reserveUploadPosition(start));
      const cleared = reserved.apply(reserved.tr.delete(4, 10));
      expect(uploadReservation(cleared)).toBeNull();
      const { state } = add(caretAt(cleared, 2), ["a.log"]);
      expect(uploadPlaceholders(state)[0]?.pos).toBe(2);
    });

    it("leaves an upload without a reservation at the caret", () => {
      // What a paperclip pick or a paste does after any other slash action.
      const { state } = add(stateOf("Hello world", 3), ["a.log"]);
      expect(uploadPlaceholders(state)[0]?.pos).toBe(3);
      expect(uploadReservation(state)).toBeNull();
    });
  });
});

describe("milkdown-value-swap", () => {
  /**
   * Unit tests for the minimal value swap (`src/lib/milkdown-value-swap.ts`).
   *
   * Runs against a minimal hand-built ProseMirror schema (doc / paragraph /
   * heading / text) so it needs no Milkdown runtime. Each plan is applied with a
   * real `Transform`, which is what proves the span and the caret mapping.
   */

  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "inline*" },
      heading: { group: "block", content: "inline*", attrs: { level: { default: 1 } } },
      text: { group: "inline" },
    },
  });

  function para(text: string): PMNode {
    return schema.node("paragraph", null, text === "" ? [] : [schema.text(text)]);
  }

  function heading(level: number, text: string): PMNode {
    return schema.node("heading", { level }, [schema.text(text)]);
  }

  function doc(...blocks: PMNode[]): PMNode {
    return schema.node("doc", null, blocks);
  }

  /** Apply the plan and return the resulting document plus the position mapping. */
  function apply(oldDoc: PMNode, newDoc: PMNode) {
    const swap = planValueSwap(oldDoc, newDoc);
    if (!swap) throw new Error("expected a swap");
    const tr = new Transform(oldDoc).replaceWith(swap.from, swap.to, swap.content);
    return { swap, tr };
  }

  describe("planValueSwap", () => {
    it("plans nothing for equal documents", () => {
      const a = doc(heading(1, "Plan"), para("Do the thing."));
      const b = doc(heading(1, "Plan"), para("Do the thing."));
      expect(planValueSwap(a, b)).toBeNull();
    });

    it("replaces only the changed block and maps a caret below it exactly", () => {
      const oldDoc = doc(para("one"), para("two"), para("three"));
      const newDoc = doc(para("one"), para("two, longer"), para("three"));
      const { swap, tr } = apply(oldDoc, newDoc);
      // "one" is 5 positions (open + 3 + close); the swap starts right after it.
      expect(swap.from).toBe(5);
      expect(swap.to).toBe(10);
      expect(tr.doc.eq(newDoc)).toBe(true);
      // A caret in "three" moves by the delta, a caret in "one" stays.
      const delta = newDoc.content.size - oldDoc.content.size;
      expect(tr.mapping.map(12)).toBe(12 + delta);
      expect(tr.mapping.map(2)).toBe(2);
    });

    it("inserts at the end without touching the prefix", () => {
      const oldDoc = doc(para("one"));
      const newDoc = doc(para("one"), para("two"));
      const { swap, tr } = apply(oldDoc, newDoc);
      expect(swap.from).toBe(5);
      expect(swap.to).toBe(5);
      expect(tr.doc.eq(newDoc)).toBe(true);
      expect(tr.mapping.map(3)).toBe(3);
    });

    it("deletes a leading block with an empty replacement", () => {
      const oldDoc = doc(para("gone"), para("kept"));
      const newDoc = doc(para("kept"));
      const { swap, tr } = apply(oldDoc, newDoc);
      expect(swap.from).toBe(0);
      expect(swap.to).toBe(6);
      expect(swap.content.childCount).toBe(0);
      expect(tr.doc.eq(newDoc)).toBe(true);
      expect(tr.mapping.map(9)).toBe(3);
    });

    it("replaces the whole document when nothing is shared", () => {
      const oldDoc = doc(para("a"), para("b"));
      const newDoc = doc(heading(2, "c"));
      const { swap, tr } = apply(oldDoc, newDoc);
      expect(swap.from).toBe(0);
      expect(swap.to).toBe(oldDoc.content.size);
      expect(tr.doc.eq(newDoc)).toBe(true);
    });

    it("does not count a block in both the prefix and the suffix", () => {
      // Old: [x]; new: [x, x]. The prefix takes the one shared block, so the
      // suffix must not claim it again and the middle is one inserted `x`.
      const oldDoc = doc(para("x"));
      const newDoc = doc(para("x"), para("x"));
      const { swap, tr } = apply(oldDoc, newDoc);
      expect(swap.from).toBe(3);
      expect(swap.to).toBe(3);
      expect(swap.content.childCount).toBe(1);
      expect(tr.doc.eq(newDoc)).toBe(true);
    });

    it("clamps a caret inside the replaced span instead of losing it", () => {
      const oldDoc = doc(para("one"), para("two"), para("three"));
      const newDoc = doc(para("one"), para("2"), para("three"));
      const { swap, tr } = apply(oldDoc, newDoc);
      const inside = 8;
      expect(inside).toBeGreaterThan(swap.from);
      expect(inside).toBeLessThan(swap.to);
      const mapped = tr.mapping.map(inside);
      expect(mapped).toBeGreaterThanOrEqual(swap.from);
      expect(mapped).toBeLessThanOrEqual(swap.from + swap.content.size);
    });
  });

  describe("createValueSwapTransaction", () => {
    it("keeps a caret at the start when an empty paragraph is restored", () => {
      const oldDoc = doc(para(""));
      const newDoc = doc(para("hello world"));
      const state = EditorState.create({
        schema,
        doc: oldDoc,
        selection: TextSelection.create(oldDoc, 1),
      });

      const tr = createValueSwapTransaction(state, newDoc);

      expect(tr).not.toBeNull();
      expect(tr?.doc.eq(newDoc)).toBe(true);
      expect(tr?.selection.anchor).toBe(1);
      expect(tr?.selection.head).toBe(1);
    });

    it("preserves the direction of a backward selection inside a replacement", () => {
      const oldDoc = doc(para("hello"));
      const newDoc = doc(para("hello world"));
      const state = EditorState.create({
        schema,
        doc: oldDoc,
        selection: TextSelection.create(oldDoc, 5, 2),
      });

      const tr = createValueSwapTransaction(state, newDoc);

      expect(tr?.selection.anchor).toBe(5);
      expect(tr?.selection.head).toBe(2);
    });

    it("clamps an offset to a text position in shorter inserted content", () => {
      const oldDoc = doc(para("hello"));
      const newDoc = doc(para("x"));
      const state = EditorState.create({
        schema,
        doc: oldDoc,
        selection: TextSelection.create(oldDoc, 6),
      });

      const tr = createValueSwapTransaction(state, newDoc);

      expect(tr?.selection.anchor).toBe(2);
      expect(tr?.selection.head).toBe(2);
    });

    it("uses normal mapping for a caret below an insertion", () => {
      const oldDoc = doc(para("one"), para("three"));
      const newDoc = doc(para("one"), para("two"), para("three"));
      const state = EditorState.create({
        schema,
        doc: oldDoc,
        selection: TextSelection.create(oldDoc, 8),
      });

      const tr = createValueSwapTransaction(state, newDoc);

      expect(tr?.selection.anchor).toBe(13);
      expect(tr?.selection.head).toBe(13);
    });
  });
});

describe("softBreakSchema", () => {
  it("draws a soft break as a <br> that parses back as one, and writes the newline", async () => {
    const md = await headlessMilkdown([softBreakSchema].flat());
    const doc = md.parse("first line\nsecond line");
    const hardbreak = md.schema.nodes.hardbreak;
    if (!hardbreak) throw new Error("hardbreak node is missing");
    const breaks: PMNode[] = [];
    doc.descendants((node) => {
      if (node.type === hardbreak) breaks.push(node);
    });
    expect(breaks.map((node) => node.attrs.isInline === true)).toEqual([true]);
    const [soft] = breaks;
    if (!soft) throw new Error("soft break is missing");
    expect(hardbreak.spec.toDOM?.(soft)).toEqual([
      "br",
      { "data-type": "hardbreak", "data-is-inline": "true" },
    ]);
    expect(hardbreak.spec.parseDOM?.[0]).toMatchObject({ tag: 'br[data-is-inline="true"]' });
    expect(md.serialize(doc)).toBe("first line\nsecond line\n");
  });
});
