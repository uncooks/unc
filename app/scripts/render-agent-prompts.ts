// Renders the "Agent prompts" catalogue: every spawn-time system prompt
// archetype with its template shown once, annotated, and every value and
// appended part listed once per distinct text with the conditions that select
// it.
//
//   pnpm docs:agent-prompts                 # to stdout
//   pnpm docs:agent-prompts --out FILE      # to a file
//
// The body it prints is what goes into the `Agent prompts` document. Run it
// again after changing a prompt template, a prompt composer or a block
// formatter, and republish.
//
// Cases are composed by the production composers (`coordinatorPromptParts`,
// `agentPromptParts`, `managerPromptParts`) from fixture rows, so every value
// and part shown is real output.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import { DOCUMENT_LIMITS, documentBodyHasAttachments } from "@/lib/document-markdown";
import { markdownEntityRefs } from "@/lib/markdown-render";
import { TEMPLATE_PLACEHOLDERS, type TemplatePlaceholder } from "@/server/engine/lifecycle";
import { MANAGER_DOCUMENT_GUIDANCE_MARKER, managerDocumentGuidance } from "@/server/engine/manager";
import { joinPromptParts, type PromptPart } from "@/server/engine/prompt-parts";
import {
  assertDocumentBody,
  chrome,
  compactBlankLines,
  fence,
  jsonBytes,
} from "./agent-messages/document";
import {
  annotateTemplate,
  annotateValue,
  DOCUMENT_GUIDANCE,
  PLACEHOLDER_LABELS,
  quoteText,
  SPAN_LABELS,
  type ShownPlaceholder,
  type SpanTag,
} from "./agent-prompts/annotate";
import {
  promptArchetypes,
  type CatalogueArchetype,
  type CatalogueCase,
} from "./agent-prompts/cases";
import { CONDITIONS, type ConditionId } from "./agent-prompts/conditions";
import type { PartInfo } from "./agent-prompts/parts";

const PROMPTS_DIR = path.join(import.meta.dirname, "..", "src", "server", "engine", "prompts");

/** Parts holding user-authored input verbatim; template tokens in them are not ours. */
const INPUT_PARTS = new Set(["role", "projectRules", "readOnlyMemories"]);

/** Parts shown as annotated templates rather than under Parts. */
const TEMPLATE_PARTS = new Set(["template", "managerContext"]);

/** Conditions that only keep or drop a template span. */
const SPAN_CONDITIONS: Partial<Record<ConditionId, SpanTag[]>> = {
  "start.plan": ["PLAN", "DIRECT"],
  "start.direct": ["PLAN", "DIRECT"],
  "memory.on": ["MEM"],
  "memory.off": ["MEM"],
  "stages.on": ["MEM_STAGE"],
  "stages.off": ["MEM_STAGE"],
  "delegation.focused": ["FAN_OUT"],
  "delegation.fan-out": ["FAN_OUT"],
  "roster.colleagues": ["ROSTER"],
  "roster.alone": ["ROSTER"],
};

const DEFAULT_LABEL = "Default";

export function casePrompt(c: CatalogueCase): string {
  return joinPromptParts(c.parts);
}

function casesOf(a: CatalogueArchetype): CatalogueCase[] {
  return [a.baseline, ...a.variants];
}

function fileName(file: string): string {
  return path.basename(file);
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

/** One archetype's text for a value or part, per case. */
interface Row {
  archetype: CatalogueArchetype;
  text: (c: CatalogueCase) => string;
}

interface Entry {
  labels: string[];
  text: string;
}

function visibilityKey(a: CatalogueArchetype, c: CatalogueCase): string {
  return `${a.id}\u0000${c.label}`;
}

/**
 * Distinct texts across archetypes. A variant counts only where it differs
 * from its own archetype's baseline. A label is qualified by archetype titles
 * when it yields more than one text; identical texts merge their labels.
 */
function groupEntries(rows: readonly Row[], visible: Set<string>): Entry[] {
  const contributions: { label: string; title: string; text: string }[] = rows.map((row) => ({
    label: DEFAULT_LABEL,
    title: row.archetype.title,
    text: row.text(row.archetype.baseline),
  }));
  for (const row of rows) {
    const baseline = row.text(row.archetype.baseline);
    for (const variant of row.archetype.variants) {
      const text = row.text(variant);
      if (text === baseline) continue;
      visible.add(visibilityKey(row.archetype, variant));
      contributions.push({ label: variant.label, title: row.archetype.title, text });
    }
  }
  const textsByLabel = new Map<string, Set<string>>();
  for (const c of contributions)
    textsByLabel.set(c.label, (textsByLabel.get(c.label) ?? new Set<string>()).add(c.text));
  const byText = new Map<string, Map<string, string[]>>();
  for (const c of contributions) {
    const labels = byText.get(c.text) ?? new Map<string, string[]>();
    byText.set(c.text, labels);
    const titles = labels.get(c.label) ?? [];
    labels.set(c.label, titles);
    if (!titles.includes(c.title)) titles.push(c.title);
  }
  return [...byText].map(([text, labels]) => ({
    text,
    labels: [...labels].map(([label, titles]) =>
      (textsByLabel.get(label)?.size ?? 0) > 1 ? `${label} (${titles.join(", ")})` : label,
    ),
  }));
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function labelLine(entry: Entry): string {
  return entry.labels.map((label) => `*${label}*`).join(", ");
}

/**
 * A value or part text. Quoted prose by default; a text citing an entity ref
 * (document writes refuse those in prose) is a fenced sample, and one carrying
 * an upload or artifact ref is a JSON string.
 */
function textBlock(text: string, quoted: string): string[] {
  if (documentBodyHasAttachments(text)) {
    const json = jsonBytes(text);
    const f = fence(json);
    return [
      chrome("As a JSON string: the text carries an attachment ref."),
      "",
      `${f}json`,
      json,
      f,
    ];
  }
  if (markdownEntityRefs(quoted).length > 0) {
    const literal = text
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n");
    const f = fence(literal);
    return [`${f}text`, literal, f];
  }
  return [quoted];
}

function entryBlocks(
  entries: readonly Entry[],
  empty: string,
  quote: (text: string) => string,
): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.text === "") out.push(`${labelLine(entry)}: ${empty}.`, "");
    else {
      // Edge newlines only separate the text from its neighbours in the prompt.
      const text = entry.text.replace(/^\n+|\n+$/g, "");
      out.push(`${labelLine(entry)}:`, "", ...textBlock(text, quote(text)), "");
    }
  }
  return out;
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function assemblyTable(a: CatalogueArchetype): string[] {
  const rows: string[] = ["| # | Part | Included when |", "| --- | --- | --- |"];
  a.baseline.parts.forEach((part, index) => {
    const info = a.partInfo[part.id];
    rows.push(
      `| ${String(index + 1)} | ${cell(info?.label ?? part.id)} | ${cell(info?.when ?? "")} |`,
    );
    if (part.id === "managerContext" && a.baseline.nested && a.nestedPartInfo) {
      a.baseline.nested.forEach((nested, nestedIndex) => {
        const nestedInfo = a.nestedPartInfo?.[nested.id];
        rows.push(
          `| ${String(index + 1)}.${String(nestedIndex + 1)} | ${cell(nestedInfo?.label ?? nested.id)} | ${cell(nestedInfo?.when ?? "")} |`,
        );
      });
    }
  });
  return rows;
}

function conditionLabels(c: CatalogueCase): string {
  return c.claims.map((id) => CONDITIONS[id]).join("; ");
}

interface Annotated {
  text: string;
  placeholders: ShownPlaceholder[];
  spans: SpanTag[];
}

interface Templates {
  annotated: ReadonlyMap<string, Annotated>;
  /** The archetype whose Prompt section shows a template file. */
  shownIn: ReadonlyMap<string, CatalogueArchetype>;
}

function annotateTemplates(archetypes: readonly CatalogueArchetype[]): Templates {
  const annotated = new Map<string, Annotated>();
  const shownIn = new Map<string, CatalogueArchetype>();
  for (const a of archetypes) {
    const [own] = a.templates;
    if (own && !shownIn.has(own.file)) shownIn.set(own.file, a);
    for (const t of a.templates)
      if (!annotated.has(t.file)) annotated.set(t.file, annotateTemplate(t.text, t.file));
  }
  return { annotated, shownIn };
}

function renderArchetype(a: CatalogueArchetype, templates: Templates): string[] {
  const [own, ...then] = a.templates;
  if (!own) throw new Error(`${a.title}: no template`);
  const out: string[] = [chrome(`## ${a.title}`), "", chrome(a.what), ""];
  out.push(
    chrome(`- **Template** ${a.templates.map((t) => `\`${t.file}\``).join(", then ")}`),
    chrome(`- **Composer** \`${a.composer}\``),
    chrome(`- **Selected when** ${a.selectedWhen}`),
    "",
  );
  out.push("### Conditions", "", chrome(`*${DEFAULT_LABEL}*: ${conditionLabels(a.baseline)}.`), "");
  for (const variant of a.variants) out.push(chrome(`- *${variant.label}*: ${variant.when}`));
  out.push("", "### Assembly", "", ...assemblyTable(a), "", "### Prompt", "");
  if (a.nestedPartInfo)
    out.push(
      chrome(
        `The *Manager template* part is \`${fileName(own.file)}\` below. The Manager role's prompt holds only the project's additions, rendered as the *Your Role* part.`,
      ),
      "",
    );
  out.push(templates.annotated.get(own.file)?.text ?? "", "");
  for (const next of then) {
    const where = templates.shownIn.get(next.file);
    const ref = where && where !== a ? ` (annotated under ${where.title})` : "";
    out.push(
      chrome(`Then the *Task coordination contract* part, then \`${fileName(next.file)}\`${ref}.`),
      "",
    );
  }
  return out;
}

/** Archetypes whose templates use a placeholder, and the template files that do. */
function placeholderUse(
  archetypes: readonly CatalogueArchetype[],
  templates: Templates,
  name: ShownPlaceholder,
): { users: CatalogueArchetype[]; files: string[] } {
  const files = new Set<string>();
  const users: CatalogueArchetype[] = [];
  for (const a of archetypes) {
    const using = a.templates.filter((t) =>
      templates.annotated.get(t.file)?.placeholders.includes(name),
    );
    if (using.length === 0) continue;
    users.push(a);
    for (const t of using) files.add(fileName(t.file));
  }
  return { users, files: [...files] };
}

function usedBy(files: readonly string[]): string {
  return `Used by ${files.map((f) => `\`${f}\``).join(", ")}.`;
}

function renderPlaceholder(
  archetypes: readonly CatalogueArchetype[],
  templates: Templates,
  visible: Set<string>,
  name: TemplatePlaceholder,
): string[] {
  const { users, files } = placeholderUse(archetypes, templates, name);
  if (users.length === 0) return [];
  const rows = users.map((archetype) => ({ archetype, text: (c: CatalogueCase) => c.vars[name] }));
  return [
    chrome(`### ‹${PLACEHOLDER_LABELS[name]}›`),
    "",
    chrome(usedBy(files)),
    "",
    ...entryBlocks(groupEntries(rows, visible), "empty", (t) => annotateValue(name, t).text),
  ];
}

/** The manager document guidance: where it goes, then its one text. */
function renderDocumentGuidance(
  archetypes: readonly CatalogueArchetype[],
  templates: Templates,
): string[] {
  const { users, files } = placeholderUse(archetypes, templates, DOCUMENT_GUIDANCE);
  if (users.length === 0) return [];
  const text = managerDocumentGuidance();
  return [
    chrome(`### ‹${PLACEHOLDER_LABELS[DOCUMENT_GUIDANCE]}›`),
    "",
    chrome(`${usedBy(files)} It replaces the line \`${MANAGER_DOCUMENT_GUIDANCE_MARKER}\`.`),
    "",
    "The text:",
    "",
    ...textBlock(text, quoteText(text)),
    "",
  ];
}

function renderValues(
  archetypes: readonly CatalogueArchetype[],
  templates: Templates,
  visible: Set<string>,
): string[] {
  return [
    "## Values",
    "",
    chrome(
      "What each placeholder becomes, per condition. A value may name a placeholder filled after it, shown the same way.",
    ),
    "",
    ...TEMPLATE_PLACEHOLDERS.flatMap((name) =>
      renderPlaceholder(archetypes, templates, visible, name),
    ),
    ...renderDocumentGuidance(archetypes, templates),
  ];
}

interface PartGroup {
  heading: string;
  /** Included-when sentence → titles of the archetypes it describes the part for. */
  whens: Map<string, string[]>;
  rows: Row[];
}

function partGroups(archetypes: readonly CatalogueArchetype[]): PartGroup[] {
  const groups = new Map<string, PartGroup>();
  const add = (
    a: CatalogueArchetype,
    info: Readonly<Record<string, PartInfo>>,
    prefix: string,
    parts: (c: CatalogueCase) => readonly PromptPart[] | null,
  ) => {
    for (const [id, { label, when }] of Object.entries(info)) {
      if (TEMPLATE_PARTS.has(id)) continue;
      const heading = `${prefix}${label}`;
      const group = groups.get(heading) ?? {
        heading,
        whens: new Map<string, string[]>(),
        rows: [],
      };
      groups.set(heading, group);
      group.whens.set(when, [...(group.whens.get(when) ?? []), a.title]);
      group.rows.push({
        archetype: a,
        text: (c) => parts(c)?.find((part) => part.id === id)?.text ?? "",
      });
    }
  };
  for (const a of archetypes) add(a, a.partInfo, "", (c) => c.parts);
  for (const a of archetypes)
    if (a.nestedPartInfo) add(a, a.nestedPartInfo, "Manager context › ", (c) => c.nested);
  return [...groups.values()];
}

function renderParts(archetypes: readonly CatalogueArchetype[], visible: Set<string>): string[] {
  const out: string[] = [
    "## Parts",
    "",
    chrome(
      "Every part outside the template, in delivery order, with each distinct text it takes. A part that is omitted adds no blank line.",
    ),
    "",
  ];
  for (const group of partGroups(archetypes)) {
    out.push(chrome(`### ${group.heading}`), "");
    const whens = [...group.whens];
    if (whens.length === 1) {
      out.push(chrome(`**Included when** ${whens[0]?.[0] ?? ""}.`), "");
    } else {
      out.push("**Included when**", "");
      for (const [when, titles] of whens) out.push(chrome(`- ${titles.join(", ")}: ${when}.`));
      out.push("");
    }
    out.push(...entryBlocks(groupEntries(group.rows, visible), "omitted", quoteText));
  }
  return out;
}

function intro(archetypes: readonly CatalogueArchetype[]): string[] {
  const variantCount = archetypes.reduce((n, a) => n + a.variants.length, 0);
  const spans = Object.values(SPAN_LABELS)
    .map((label) => `*${label}*`)
    .join(", ");
  return [
    chrome(
      "Spawn-time system prompts of every agent archetype: what each prompt is made of, when each part is included, and what every condition changes.",
    ),
    "",
    chrome(
      `Generated by \`app/scripts/render-agent-prompts.ts\` from the production prompt composers and block formatters, fed sample project rows: ${String(archetypes.length)} archetypes, ${String(variantCount)} variants. Names, rules, memories and people are sample values; all other text is production output. Regenerate with \`pnpm docs:agent-prompts\` after changing a prompt.`,
    ),
    "",
    "How to read it:",
    "",
    chrome(
      "- Each archetype lists its conditions, its parts in delivery order (*Assembly*), and its template once (*Prompt*). Non-empty parts are separated by one blank line.",
    ),
    chrome(
      `- In a template, ⟦**plan start:** text⟧ is text kept only under that condition; a longer passage sits between a **⟦ plan start** line and a **⟧ end plan start** line. The conditions are ${spans}. Everything else is always kept.`,
    ),
    chrome(
      "- *‹role›* and the like are placeholders filled at spawn. *Values* lists what each one becomes, and *Parts* lists the text of every part outside the template.",
    ),
    chrome(
      `- Each value and part text is listed once. *${DEFAULT_LABEL}* is an archetype's default spawn; any other label is the condition that changes the text, named with its archetype when it changes differently per archetype.`,
    ),
    chrome(
      "- The coordinator composer builds its shared parts (system reminders, uncover, Slack documents, channels, project shape) alike for the coordinator, goalie, collab and manager launch, so their conditions are shown on the coordinator only; the worker shows the agent composer's, which the validator shares. Exceptions are shown where they apply: a goal gets no Slack documents, a manager launch no forge browsing, a validator uncover `read` at most, and agents no channel part.",
    ),
    "",
  ];
}

function renderDocument(archetypes: readonly CatalogueArchetype[]): string {
  const templates = annotateTemplates(archetypes);
  const visible = new Set<string>();
  const out = [
    ...intro(archetypes),
    ...archetypes.flatMap((a) => renderArchetype(a, templates)),
    ...renderValues(archetypes, templates, visible),
    ...renderParts(archetypes, visible),
  ];
  assertVisibility(archetypes, templates, visible);
  return compactBlankLines(out).join("\n").replace(/\n+$/, "");
}

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

/** Declared conditions equal claimed ones per archetype; every variant changes the prompt. */
export function assertConditionCoverage(archetypes: readonly CatalogueArchetype[]): void {
  const problems: string[] = [];
  for (const a of archetypes) {
    const claimed = new Set(casesOf(a).flatMap((c) => c.claims));
    const declared = new Set(a.conditions);
    for (const id of declared)
      if (!claimed.has(id)) problems.push(`${a.title}: "${id}" is not shown`);
    for (const id of claimed)
      if (!declared.has(id)) problems.push(`${a.title}: "${id}" is not declared`);
    const labels = a.variants.map((v) => v.label);
    for (const label of labels)
      if (labels.indexOf(label) !== labels.lastIndexOf(label) || label === DEFAULT_LABEL)
        problems.push(`${a.title}: variant label "${label}" is not unique`);
    for (const v of a.variants)
      if (casePrompt(v) === casePrompt(a.baseline))
        problems.push(`${a.title} / ${v.label}: same as baseline`);
  }
  if (problems.length > 0) throw new Error(`condition coverage:\n  ${problems.join("\n  ")}`);
}

/**
 * Every variant is visible: it labels a Values or Parts entry, or it only
 * keeps or drops spans its archetype's templates show.
 */
function assertVisibility(
  archetypes: readonly CatalogueArchetype[],
  templates: Templates,
  visible: ReadonlySet<string>,
): void {
  const problems: string[] = [];
  for (const a of archetypes) {
    const spans = new Set(a.templates.flatMap((t) => templates.annotated.get(t.file)?.spans ?? []));
    for (const v of a.variants) {
      if (visible.has(visibilityKey(a, v))) continue;
      const bySpan = v.claims.every((id) => SPAN_CONDITIONS[id]?.some((tag) => spans.has(tag)));
      if (!bySpan) problems.push(`${a.title} / ${v.label}: changes nothing the document shows`);
    }
  }
  if (problems.length > 0) throw new Error(`visibility:\n  ${problems.join("\n  ")}`);
}

/** Whether a fenced sample holds what `textBlock` fences a text for. */
function sampleCarriesRefs(info: string, content: string): boolean {
  if (info === "json") {
    try {
      const decoded = JSON.parse(content) as string | object | number | boolean | null;
      return typeof decoded === "string" && documentBodyHasAttachments(decoded);
    } catch {
      return false;
    }
  }
  return info === "text" && markdownEntityRefs(quoteText(content)).length > 0;
}

/**
 * Prose stays wrapped: the viewer shows a code block unwrapped and capped in
 * height, so the only code blocks are samples whose text carries a ref, as
 * `textBlock` fences them.
 */
export function assertCodeBlocksCarryRefs(body: string): void {
  const problems = new MarkdownIt({ html: false })
    .parse(body, {})
    .filter(
      (token) =>
        token.type === "code_block" ||
        (token.type === "fence" && !sampleCarriesRefs(token.info, token.content)),
    )
    .map((token) =>
      `line ${String((token.map?.[0] ?? 0) + 1)}: ${token.type} ${token.info}`.trimEnd(),
    );
  if (problems.length > 0) throw new Error(`code blocks in prose:\n  ${problems.join("\n  ")}`);
}

/** Template tokens and markers of `prompts/*.md`. */
function templateTokens(): string[] {
  const tokens = new Set<string>([MANAGER_DOCUMENT_GUIDANCE_MARKER]);
  for (const file of readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md")))
    for (const match of readFileSync(path.join(PROMPTS_DIR, file), "utf8").matchAll(
      /\[\/?[A-Z][A-Z_]*\]/g,
    ))
      tokens.add(match[0]);
  return [...tokens];
}

/** No template token survives in a renderer-produced part. */
export function assertNoLeftoverTokens(archetypes: readonly CatalogueArchetype[]): void {
  const tokens = templateTokens();
  const problems: string[] = [];
  for (const a of archetypes) {
    for (const c of casesOf(a)) {
      const parts = [
        ...c.parts.filter((part) => part.id !== "managerContext"),
        ...(c.nested ?? []),
      ].filter((part) => !INPUT_PARTS.has(part.id));
      for (const part of parts)
        for (const token of tokens)
          if (part.text.includes(token))
            problems.push(`${a.title} / ${c.label} / ${part.id}: ${token}`);
    }
  }
  if (problems.length > 0) throw new Error(`leftover template tokens:\n  ${problems.join("\n  ")}`);
}

// ---------------------------------------------------------------------------

export function generatePromptCatalogue(
  archetypes: readonly CatalogueArchetype[] = promptArchetypes(),
): {
  body: string;
  archetypes: readonly CatalogueArchetype[];
} {
  assertConditionCoverage(archetypes);
  assertNoLeftoverTokens(archetypes);
  const body = renderDocument(archetypes);
  assertDocumentBody(body);
  assertCodeBlocksCarryRefs(body);
  return { body, archetypes };
}

function main(): void {
  const { body, archetypes } = generatePromptCatalogue();
  const outFlag = process.argv.indexOf("--out");
  const outPath = outFlag === -1 ? undefined : process.argv[outFlag + 1];
  if (outPath === undefined) {
    process.stdout.write(`${body}\n`);
    return;
  }
  writeFileSync(outPath, body, "utf8");
  process.stderr.write(
    `wrote ${outPath}: ${String(body.length)}/${String(DOCUMENT_LIMITS.body)} chars, ` +
      `${String(archetypes.length)} archetypes, ` +
      `${String(archetypes.reduce((n, a) => n + a.variants.length, 0))} variants\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  }
}
