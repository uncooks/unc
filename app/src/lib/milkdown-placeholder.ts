import { createTimer, type MilkdownPlugin } from "@milkdown/kit/ctx";
import {
  editorStateTimerCtx,
  editorViewOptionsCtx,
  inputRulesCtx,
  parserCtx,
  ParserReady,
  schemaCtx,
  serializerCtx,
  SerializerReady,
} from "@milkdown/kit/core";
import type { NodeSchema } from "@milkdown/kit/transformer";
import { InputRule } from "@milkdown/kit/prose/inputrules";
import { Plugin, TextSelection, type EditorState } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import type { Node as ProseMirrorNode } from "@milkdown/kit/prose/model";
import type { EditorView } from "@milkdown/kit/prose/view";
import { $inputRule, $nodeSchema, $prose, $remark } from "@milkdown/kit/utils";
import { slashFactory, type SlashProvider } from "@milkdown/kit/plugin/slash";
import type { Construct, Extension as SyntaxExtension, State } from "micromark-util-types";
import type { Extension as FromMarkdownExtension } from "mdast-util-from-markdown";
import type { Options as ToMarkdownOptions } from "mdast-util-to-markdown";
import type { PayloadSchema } from "@/server/db/json-types";
import {
  EVENT_ENVELOPE_SCHEMA,
  schemaAtPath,
} from "@/server/integrations/routing/template-language/schema";
import { MAX_PATH_DEPTH, parsePath } from "@/server/integrations/routing/template-language/paths";
import type { Literal } from "mdast";
import { flushPendingDomSelection } from "@/lib/milkdown-pending-selection";
import { isNoopViewUpdate } from "@/lib/milkdown-floating";

interface PlaceholderMdNode extends Literal {
  type: "templatePlaceholder" | "templateLiteral";
}

declare module "mdast" {
  interface RootContentMap {
    templatePlaceholder: PlaceholderMdNode;
    templateLiteral: PlaceholderMdNode;
  }
  interface PhrasingContentMap {
    templatePlaceholder: PlaceholderMdNode;
    templateLiteral: PlaceholderMdNode;
  }
}
declare module "micromark-util-types" {
  interface TokenTypeMap {
    templatePlaceholder: "templatePlaceholder";
    templateLiteral: "templateLiteral";
  }
}

export const PLACEHOLDER = "template_placeholder";
export const PLACEHOLDER_LITERAL = "template_literal";

export function validPlaceholderPath(path: string): boolean {
  try {
    parsePath(path);
    return true;
  } catch {
    return false;
  }
}

/** Claim braces before Markdown attention/escapes can consume their source. */
function braceConstruct(escaped: boolean): Construct {
  return {
    name: escaped ? "templateLiteral" : "templatePlaceholder",
    tokenize(effects, ok, nok) {
      const kind = escaped ? "templateLiteral" : "templatePlaceholder";
      let length = 0;
      const start: State = (code) => {
        effects.enter(kind);
        effects.consume(code);
        return escaped ? opening : body;
      };
      const opening: State = (code) => {
        if (code !== 123) return nok(code);
        effects.consume(code);
        return body;
      };
      const end: State = (code) => {
        if (code !== 125 || length === 0) return nok(code);
        effects.consume(code);
        effects.exit(kind);
        return ok;
      };
      const body: State = (code) => {
        if (code === null || code < 0 || /\s/.test(String.fromCodePoint(code)) || code === 123)
          return nok(code);
        if (escaped && code === 92) {
          effects.consume(code);
          return end;
        }
        if (code === 125) return escaped ? nok(code) : end(code);
        if (code === 92) return nok(code);
        length += 1;
        effects.consume(code);
        return body;
      };
      return start;
    },
  };
}

const syntax: SyntaxExtension = { text: { 123: braceConstruct(false), 92: braceConstruct(true) } };
const fromMarkdown: FromMarkdownExtension = {
  enter: {
    templatePlaceholder(token) {
      this.enter({ type: "templatePlaceholder", value: this.sliceSerialize(token) }, token);
    },
    templateLiteral(token) {
      this.enter({ type: "templateLiteral", value: this.sliceSerialize(token) }, token);
    },
  },
  exit: {
    templatePlaceholder(token) {
      this.exit(token);
    },
    templateLiteral(token) {
      this.exit(token);
    },
  },
};
const toMarkdown: ToMarkdownOptions = {
  handlers: {
    templatePlaceholder: (node: PlaceholderMdNode) => node.value,
    templateLiteral: (node: PlaceholderMdNode) => node.value,
  },
};

export const remarkPlaceholders = $remark(
  "templatePlaceholders",
  () =>
    function () {
      const data = this.data();
      (data.micromarkExtensions ??= []).push(syntax);
      (data.fromMarkdownExtensions ??= []).push(fromMarkdown);
      (data.toMarkdownExtensions ??= []).push(toMarkdown);
    },
);

function makePlaceholderSpec(validPath: (path: string) => boolean): NodeSchema {
  return {
    group: "inline",
    inline: true,
    atom: true,
    attrs: {
      path: { default: "", validate: "string" },
      valid: { default: false, validate: "boolean" },
    },
    parseDOM: [
      {
        tag: "span[data-template-path]",
        getAttrs: (dom) => {
          const path = dom.getAttribute("data-template-path") ?? "";
          return { path, valid: validPath(path) };
        },
      },
    ],
    toDOM: (node) => {
      const { path, valid } = node.attrs as { path: string; valid: boolean };
      return [
        "span",
        {
          "data-template-path": path,
          "data-template-valid": String(valid),
          class:
            "rounded px-1 font-mono data-[template-valid=true]:bg-primary/10 data-[template-valid=true]:text-primary data-[template-valid=false]:bg-destructive/10 data-[template-valid=false]:text-destructive",
          title: valid ? path : `Invalid template path: ${path}`,
          contenteditable: "false",
        },
        `{${path}}`,
      ];
    },
    leafText: (node) => `{${String(node.attrs.path)}}`,
    parseMarkdown: {
      match: (node) => node.type === "templatePlaceholder",
      runner: (state, node, type) => {
        const path = String(node.value).slice(1, -1);
        state.addNode(type, { path, valid: validPath(path) });
      },
    },
    toMarkdown: {
      match: (node) => node.type.name === PLACEHOLDER,
      runner: (state, node) => {
        state.addNode("templatePlaceholder", undefined, `{${String(node.attrs.path)}}`);
      },
    },
  };
}
export const placeholderSpec = makePlaceholderSpec(validPlaceholderPath);
export const placeholderSchema = $nodeSchema(PLACEHOLDER, () => placeholderSpec);
export const placeholderLiteralSchema = $nodeSchema(PLACEHOLDER_LITERAL, () => ({
  group: "inline",
  inline: true,
  atom: true,
  attrs: { raw: { default: "", validate: "string" } },
  parseDOM: [
    {
      tag: "span[data-template-literal]",
      getAttrs: (dom) => ({ raw: dom.getAttribute("data-template-literal") ?? "" }),
    },
  ],
  toDOM: (node) => [
    "span",
    { "data-template-literal": String(node.attrs.raw) },
    String(node.attrs.raw).replace(/\\([{}])/g, "$1"),
  ],
  leafText: (node) => String(node.attrs.raw),
  parseMarkdown: {
    match: (node) => node.type === "templateLiteral",
    runner: (state, node, type) => {
      state.addNode(type, { raw: String(node.value) });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === PLACEHOLDER_LITERAL,
    runner: (state, node) => {
      state.addNode("templateLiteral", undefined, String(node.attrs.raw));
    },
  },
}));

export function placeholderInputTransaction(
  state: EditorState,
  match: RegExpMatchArray,
  start: number,
  end: number,
  validPath = validPlaceholderPath,
) {
  const path = match[1];
  const type = state.schema.nodes[PLACEHOLDER];
  if (!path || !type) return null;
  const before = state.doc.textBetween(Math.max(0, start - 1), start);
  if (before.endsWith("\\")) return null;
  return state.tr.replaceWith(start, end, type.create({ path, valid: validPath(path) }));
}
export const placeholderInputRule = $inputRule(
  () => new InputRule(/\{([^{}\s\\]+)\}$/, placeholderInputTransaction, { inCodeMark: false }),
);
export const placeholderPlugins: MilkdownPlugin[] = [
  placeholderSchema,
  placeholderLiteralSchema,
  remarkPlaceholders,
  placeholderInputRule,
].flat();

/** Plain templates are not Markdown. Preserve punctuation and malformed drafts verbatim. */
export const FixedTemplateReady = createTimer("FixedTemplateReady");

export function fixedTemplatePlugins(validPath: (path: string) => boolean): MilkdownPlugin[] {
  const raw: MilkdownPlugin = (ctx) => {
    ctx.record(FixedTemplateReady);
    ctx.update(editorStateTimerCtx, (timers) => [...timers, FixedTemplateReady]);
    return async () => {
      await ctx.wait(ParserReady);
      await ctx.wait(SerializerReady);
      const schema = ctx.get(schemaCtx);
      const parse = (source: string) => {
        const content: ProseMirrorNode[] = [];
        let offset = 0;
        for (const match of source.matchAll(/\{([^{}\s\\]+)\}/g)) {
          const start = match.index;
          if (start > offset) content.push(schema.text(source.slice(offset, start)));
          const path = match[1] ?? "";
          content.push(schema.node(PLACEHOLDER, { path, valid: validPath(path) }));
          offset = start + match[0].length;
        }
        if (source.length > offset) content.push(schema.text(source.slice(offset)));
        return schema.node("doc", null, [schema.node("paragraph", null, content)]);
      };
      ctx.set(parserCtx, parse);
      ctx.set(serializerCtx, (doc) => doc.textBetween(0, doc.content.size, "\n"));
      ctx.set(inputRulesCtx, [
        new InputRule(/\{([^{}\s\\]+)\}$/, (state, match, start, end) =>
          placeholderInputTransaction(state, match, start, end, validPath),
        ),
      ]);
      ctx.update(editorViewOptionsCtx, (options) => ({
        ...options,
        handleDOMEvents: {
          ...options.handleDOMEvents,
          paste: (view, event) => {
            if (!view.editable) return false;
            flushPendingDomSelection(view);
            const text = event.clipboardData?.getData("text/plain");
            if (text === undefined) return false;
            event.preventDefault();
            const paragraph = parse(text.replace(/[\r\n]+/g, " ")).firstChild;
            if (paragraph)
              view.dispatch(
                view.state.tr
                  .replaceWith(
                    view.state.selection.from,
                    view.state.selection.to,
                    paragraph.content,
                  )
                  .scrollIntoView(),
              );
            return true;
          },
        },
      }));
      ctx.done(FixedTemplateReady);
      return () => {
        ctx.clearTimer(FixedTemplateReady);
      };
    };
  };
  // The listener plugin can capture the original serializer at SerializerReady.
  // Its initial-state read must also understand our atoms.
  return [
    $nodeSchema(PLACEHOLDER, () => makePlaceholderSpec(validPath)),
    remarkPlaceholders,
    raw,
  ].flat();
}

export function placeholderQueryRange(state: EditorState) {
  if (!state.selection.empty || !state.selection.$from.parent.isTextblock) return null;
  const { $from } = state.selection;
  const text = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
  const match = /(?:^|[^\\])\{([^{}\s\ufffc]*)$/.exec(text);
  if (!match) return null;
  const query = match[1] ?? "";
  return { from: $from.pos - query.length - 1, to: $from.pos, query };
}
export function insertPlaceholder(
  view: Pick<EditorView, "state" | "dispatch" | "focus">,
  path: string,
  validPath = validPlaceholderPath,
): boolean {
  const range = placeholderQueryRange(view.state);
  const type = view.state.schema.nodes[PLACEHOLDER];
  if (!range || !type) return false;
  const tr = view.state.tr.replaceWith(
    range.from,
    range.to,
    type.create({ path, valid: validPath(path) }),
  );
  tr.setSelection(TextSelection.create(tr.doc, range.from + 1));
  view.dispatch(tr.scrollIntoView());
  view.focus();
  return true;
}
/** Re-evaluated against the live payload and event schemas; document atoms and source remain unchanged. */
export function placeholderPathDecorations(
  doc: ProseMirrorNode,
  schema: PayloadSchema,
  eventSchema: PayloadSchema = EVENT_ENVELOPE_SCHEMA,
  taskSchema?: PayloadSchema,
  validPath?: (path: string) => boolean,
): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, position) => {
    if (node.type.name !== PLACEHOLDER) return;
    const path = String(node.attrs.path);
    const valid =
      validPath?.(path) ??
      (validPlaceholderPath(path) &&
        !!schemaAtPath(path, { payload: schema, event: eventSchema, task: taskSchema }));
    const title = valid ? path : "Unknown path";
    decorations.push(
      Decoration.node(
        position,
        position + node.nodeSize,
        {
          "data-template-valid": String(valid),
          title,
        },
        { path, valid, title },
      ),
    );
  });
  return DecorationSet.create(doc, decorations);
}
export function placeholderPathValidation(bridge: PlaceholderBridge): MilkdownPlugin {
  return $prose(
    () =>
      new Plugin({
        props: {
          decorations: (state) =>
            placeholderPathDecorations(
              state.doc,
              bridge.payloadSchema,
              bridge.eventSchema,
              bridge.taskSchema,
              bridge.fixedValidPath,
            ),
        },
      }),
  );
}
export interface FixedTemplateToken {
  path: string;
  description: string;
}

export class PlaceholderBridge {
  readonly fixedValidPath?: (path: string) => boolean;
  constructor(tokens?: readonly FixedTemplateToken[]) {
    if (tokens) {
      const paths = new Set(tokens.map(({ path }) => path));
      this.fixedValidPath = (path) => paths.has(path);
    }
  }

  provider: SlashProvider | null = null;
  onViewUpdate: ((view: EditorView) => void) | null = null;
  view: EditorView | null = null;
  armed = false;
  payloadSchema: PayloadSchema = { type: "object" };
  eventSchema: PayloadSchema = EVENT_ENVELOPE_SCHEMA;
  taskSchema: PayloadSchema | undefined;
  setTaskSchema(schema: PayloadSchema | undefined): void {
    if (schema === this.taskSchema) return;
    this.taskSchema = schema;
    this.view?.dispatch(this.view.state.tr.setMeta("templateTaskSchema", true));
  }
  setEventSchema(schema: PayloadSchema): void {
    if (schema === this.eventSchema) return;
    this.eventSchema = schema;
    this.view?.dispatch(this.view.state.tr.setMeta("templateEventSchema", true));
  }
  setPayloadSchema(schema: PayloadSchema): void {
    if (schema === this.payloadSchema) return;
    this.payloadSchema = schema;
    this.view?.dispatch(this.view.state.tr.setMeta("templatePayloadSchema", true));
  }
  setProvider(provider: SlashProvider | null): void {
    this.provider = provider;
    if (provider && this.view) provider.update(this.view);
  }
  setViewHandler(handler: ((view: EditorView) => void) | null): void {
    this.onViewUpdate = handler;
    if (handler && this.view) handler(this.view);
  }
  update(view: EditorView, prev?: EditorState): void {
    this.view = view;
    if (prev && !prev.doc.eq(view.state.doc)) this.armed = true;
    this.onViewUpdate?.(view);
    if (!isNoopViewUpdate(view, prev)) this.provider?.update(view, prev);
  }
}
export function placeholderAutocomplete(bridge: PlaceholderBridge): MilkdownPlugin[] {
  const factory = slashFactory("template-placeholder");
  const configure: MilkdownPlugin = (ctx) => {
    ctx.set(factory[0].key, {
      view: (view) => {
        bridge.update(view);
        return {
          update: (view, prev) => {
            bridge.update(view, prev);
          },
          destroy: () => {
            bridge.provider?.destroy();
            bridge.view = null;
          },
        };
      },
    });
    return () => undefined;
  };
  return [factory[0], configure, factory[1]];
}

export interface TemplatePathOption {
  path: string;
  type: PayloadSchema["type"];
  description?: string;
}

/**
 * Leaf paths with their schema type and hint. `arrays: "index"` descends into a list through
 * its first index (placeholders); `"whole"` stops at the list itself (conditions).
 */
export function listTemplatePathOptions(
  schema: PayloadSchema,
  eventSchema: PayloadSchema = EVENT_ENVELOPE_SCHEMA,
  { arrays = "index", task }: { arrays?: "index" | "whole"; task?: PayloadSchema } = {},
): TemplatePathOption[] {
  const options: TemplatePathOption[] = [];
  function visit(shape: PayloadSchema, path: string, depth: number): void {
    if (depth > MAX_PATH_DEPTH || !validPlaceholderPath(path)) return;
    if (shape.type === "object" && Object.keys(shape.properties ?? {}).length) {
      for (const [key, child] of Object.entries(shape.properties ?? {}))
        visit(child, `${path}.${key}`, depth + 1);
    } else if (shape.type === "array" && shape.items && arrays === "index") {
      visit(shape.items, `${path}[0]`, depth + 1);
    } else options.push({ path, type: shape.type, description: shape.description });
  }
  visit(schema, "payload", 0);
  visit(eventSchema, "event", 0);
  if (task) visit(task, "task", 0);
  return options;
}

/** Leaf suggestions use a concrete first array index, accepted by the path grammar. */
export function listTemplateLeafPaths(
  schema: PayloadSchema,
  eventSchema: PayloadSchema = EVENT_ENVELOPE_SCHEMA,
  taskSchema?: PayloadSchema,
): string[] {
  return listTemplatePathOptions(schema, eventSchema, { task: taskSchema }).map(
    (option) => option.path,
  );
}
