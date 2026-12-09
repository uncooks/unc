/**
 * Shows a raw prompt template as readable, wrapped markdown: conditional spans
 * become labelled ⟦…⟧ runs, placeholders become ‹names›, and the whole text is
 * quoted so its own headings and lists stay inside the quote.
 */
import { MANAGER_DOCUMENT_GUIDANCE_MARKER } from "@/server/engine/manager";
import { TEMPLATE_PLACEHOLDERS, type TemplatePlaceholder } from "@/server/engine/lifecycle";

export const SPAN_LABELS = {
  PLAN: "plan start",
  DIRECT: "direct start",
  MEM: "memory on",
  MEM_STAGE: "goal stages memory changes",
  FAN_OUT: "fan-out workflow",
  ROSTER: "colleagues at spawn",
} as const;

export type SpanTag = keyof typeof SPAN_LABELS;

/** The manager template's document-guidance marker, shown like a placeholder. */
export const DOCUMENT_GUIDANCE = "DOCUMENT_GUIDANCE";

export type ShownPlaceholder = TemplatePlaceholder | typeof DOCUMENT_GUIDANCE;

export const PLACEHOLDER_LABELS: Record<ShownPlaceholder, string> = {
  DELIVERABLE_GUIDANCE: "deliverable guidance",
  WORKSPACE_GUIDANCE: "workspace guidance",
  WORKSPACE_CANNOT: "workspace prohibitions",
  WORKSPACE_COMPLETION: "workspace completion",
  COLLAB_CONTRACT: "collab contract",
  COLLAB_HANDOFF: "collab handoff",
  ROLE: "role",
  COORDINATOR: "coordinator",
  COLLEAGUES: "colleagues",
  SUBAGENT_GUIDANCE: "subagent guidance",
  MEM_EDIT_LOOP: "memory edit loop",
  DOCUMENT_GUIDANCE: "document guidance",
};

type Node =
  | { kind: "text"; text: string }
  | { kind: "placeholder"; name: ShownPlaceholder; inCode: boolean }
  | { kind: "span"; tag: SpanTag; children: Node[] };

const TOKEN = new RegExp(
  `\\[(\\/?)([A-Z][A-Z_]*)\\]|${MANAGER_DOCUMENT_GUIDANCE_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
  "g",
);

function isSpanTag(name: string): name is SpanTag {
  return name in SPAN_LABELS;
}

function isPlaceholder(name: string): name is TemplatePlaceholder {
  return (TEMPLATE_PLACEHOLDERS as readonly string[]).includes(name);
}

/**
 * Offsets inside markdown code: fenced blocks, and inline code spans (a run of
 * N backticks closed by the next run of exactly N on the same line).
 */
function codeOffsets(text: string): (offset: number) => boolean {
  const ranges: [number, number][] = [];
  let offset = 0;
  let fence: string | null = null;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      ranges.push([offset, end]);
      if (fenceMatch?.[1]?.startsWith(fence)) fence = null;
    } else if (fenceMatch?.[1]) {
      fence = fenceMatch[1];
      ranges.push([offset, end]);
    } else {
      let open: { at: number; width: number } | null = null;
      for (const run of line.matchAll(/`+/g)) {
        const width = run[0].length;
        const at = offset + run.index;
        if (open === null) open = { at, width };
        else if (open.width === width) {
          ranges.push([open.at, at + width]);
          open = null;
        }
      }
    }
    offset = end + 1;
  }
  return (at) => ranges.some(([from, to]) => at >= from && at < to);
}

function parse(template: string, where: string, allowSpans: boolean): Node[] {
  const inCode = codeOffsets(template);
  const root: Node[] = [];
  const stack: { tag: SpanTag | null; children: Node[] }[] = [{ tag: null, children: root }];
  const top = () => {
    const frame = stack[stack.length - 1];
    if (!frame) throw new Error(`${where}: unbalanced spans`);
    return frame;
  };
  let last = 0;
  for (const match of template.matchAll(TOKEN)) {
    top().children.push({ kind: "text", text: template.slice(last, match.index) });
    last = match.index + match[0].length;
    const [token, slash, name] = match;
    const code = inCode(match.index);
    if (name === undefined) {
      top().children.push({ kind: "placeholder", name: DOCUMENT_GUIDANCE, inCode: code });
    } else if (isSpanTag(name)) {
      if (!allowSpans) throw new Error(`${where}: span tag ${token} in a value`);
      if (code) throw new Error(`${where}: span tag ${token} inside inline code`);
      if (slash === "/") {
        if (top().tag !== name) throw new Error(`${where}: ${token} closes no open [${name}]`);
        stack.pop();
      } else {
        const children: Node[] = [];
        top().children.push({ kind: "span", tag: name, children });
        stack.push({ tag: name, children });
      }
    } else if (isPlaceholder(name) && slash === "") {
      top().children.push({ kind: "placeholder", name, inCode: code });
    } else {
      throw new Error(`${where}: unknown template token ${token}`);
    }
  }
  top().children.push({ kind: "text", text: template.slice(last) });
  if (stack.length !== 1) throw new Error(`${where}: [${String(top().tag)}] is never closed`);
  return root;
}

function placeholders(nodes: readonly Node[]): ShownPlaceholder[] {
  return nodes.flatMap((node) =>
    node.kind === "placeholder"
      ? [node.name]
      : node.kind === "span"
        ? placeholders(node.children)
        : [],
  );
}

function spanTags(nodes: readonly Node[]): SpanTag[] {
  return nodes.flatMap((node) =>
    node.kind === "span" ? [node.tag, ...spanTags(node.children)] : [],
  );
}

// An inline span label is bold, or italic inside a bold run of its line.
const LABEL_OPEN = "\u0001";
const LABEL_CLOSE = "\u0002";

function emphasizeLabels(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let out = "";
      let bold = false;
      for (let i = 0; i < line.length;) {
        if (line[i] === LABEL_OPEN) {
          const end = line.indexOf(LABEL_CLOSE, i);
          const mark = bold ? "*" : "**";
          out += `${mark}${line.slice(i + 1, end)}${mark}`;
          i = end + 1;
        } else if (line.startsWith("**", i)) {
          bold = !bold;
          out += "**";
          i += 2;
        } else {
          out += line[i];
          i += 1;
        }
      }
      return out;
    })
    .join("\n");
}

function render(nodes: readonly Node[]): string {
  return nodes
    .map((node) => {
      if (node.kind === "text") return node.text;
      if (node.kind === "placeholder") {
        const label = `‹${PLACEHOLDER_LABELS[node.name]}›`;
        return node.inCode ? label : `*${label}*`;
      }
      const label = SPAN_LABELS[node.tag];
      const content = render(node.children);
      return content.includes("\n")
        ? `\n\n**⟦ ${label}**\n\n${content.replace(/^\n+|\n+$/g, "")}\n\n**⟧ end ${label}**\n\n`
        : `⟦${LABEL_OPEN}${label}:${LABEL_CLOSE} ${content.trimStart()}⟧`;
    })
    .join("");
}

/**
 * Quote text as markdown that wraps: headings, thematic-break lookalikes and
 * code fence delimiters are escaped so they read as the literal text, and
 * every line sits in one blockquote.
 */
export function quoteText(text: string): string {
  return text
    .replace(/\n{3,}/g, "\n\n")
    .split("\n")
    .map((line) => {
      if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) line = line.replace(/[`~]/g, "\\$&");
      else if (/^\s{0,3}(#|-{3,}\s*$|={3,}\s*$|_{3,}\s*$|\*{3,}\s*$)/.test(line))
        line = line.replace(/^(\s{0,3})/, "$1\\");
      return `> ${line}`.trimEnd();
    })
    .join("\n");
}

/** A template with its spans and placeholders made visible, and the tokens it uses. */
export function annotateTemplate(
  template: string,
  where: string,
): { text: string; placeholders: ShownPlaceholder[]; spans: SpanTag[] } {
  const nodes = parse(template, where, true);
  return {
    text: quoteText(emphasizeLabels(render(nodes))),
    placeholders: [...new Set(placeholders(nodes))],
    spans: [...new Set(spanTags(nodes))],
  };
}

/**
 * A placeholder value: it may carry only placeholders substituted after its
 * own (`renderSystemPrompt` resolves them in `TEMPLATE_PLACEHOLDERS` order).
 */
export function annotateValue(
  name: ShownPlaceholder,
  value: string,
): { text: string; placeholders: ShownPlaceholder[] } {
  const nodes = parse(value, `‹${PLACEHOLDER_LABELS[name]}› value`, false);
  const nested = [...new Set(placeholders(nodes))];
  const order = TEMPLATE_PLACEHOLDERS as readonly string[];
  for (const inner of nested)
    if (name === DOCUMENT_GUIDANCE || order.indexOf(inner) <= order.indexOf(name))
      throw new Error(
        `‹${PLACEHOLDER_LABELS[name]}› value carries [${inner}], which is substituted before it`,
      );
  return { text: quoteText(render(nodes)), placeholders: nested };
}
