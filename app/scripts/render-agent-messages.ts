import { markdownEntityRefs } from "@/lib/markdown-render";
// Renders the "Agent messages" catalogue: every server-authored string the
// `engine/messages` barrel exposes and every runtime string of
// `runtime/src/engine/messages.rs`, each conditional variant included.
// Spawn-time system prompts are catalogued by `render-agent-prompts.ts`.
//
//   pnpm docs:agent-messages                 # to stdout
//   pnpm docs:agent-messages --out FILE      # to a file
//
// The body it prints is what goes into the `Agent messages` document. Run it
// again after changing a message and republish. Targeted tests enforce catalogue coverage.
//
// Metadata in `scripts/agent-messages/groups/*` is hand-written. Message text
// never is: every block holds the return value of the real formatter, written
// into the document byte for byte. `assertBlockBytes` refuses any sample the
// document's own normalization would alter, so a block is either exact or it
// is not a block at all — see `BranchNote`.
import { assertSeedCoverage } from "./agent-messages/loop-coverage";
import {
  assertSinkCoverage,
  catalogueSourceFiles,
  readProductionSources,
} from "./agent-messages/source-coverage";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inboundGroup } from "./agent-messages/groups/inbound";
import { boundaryGroups } from "./agent-messages/groups/boundaries";
import { DOCUMENT_LIMITS, normalizeDocumentBody } from "@/lib/document-markdown";
import {
  assertDocumentBody,
  block,
  chrome,
  compactBlankLines,
  sampleBytes,
} from "./agent-messages/document";
import { GROUPS } from "./agent-messages/groups";
import {
  RUNTIME_MESSAGES_FILE,
  RUNTIME_MESSAGES_MODULE,
  readRuntimeMessages,
  readRuntimeMessagesSource,
  runtimeMessageExports,
  type RuntimeMessages,
} from "./agent-messages/groups/runtime-messages";
import type { Entry, Group } from "./agent-messages/types";

export { sampleBytes };

const MESSAGES_DIR = path.join(import.meta.dirname, "..", "src", "server", "engine", "messages");

/** Discover every message module, including non-barrel renderers. */
export const MODULE_FILES = readdirSync(MESSAGES_DIR)
  .filter((file) => file.endsWith(".ts") && file !== "index.ts")
  .sort();

/**
 * Exports of the scanned modules that carry no message text, with the reason.
 *
 * `assertSymbolCoverage` skips these and fails when one is no longer exported.
 */
const NON_MESSAGE_EXPORTS: Record<string, string> = {
  describeChannel: "structured channel projection, not rendered prose",
  listTaskChannelDescriptions: "DB-backed structured channel inventory",
  loadTaskChannelInventory: "DB-backed channel rows and structured descriptions",
  loadTaskPromptChannels: "DB-backed prompt channel projection, not rendered prose",
  taskPromptChannelRowsSql: "SQL expression for structured prompt channel preparation",
  taskPromptChannelsFromRows: "structured prompt channel projection from prepared rows",
  CI_NOTICE_MAX_FAILED_JOBS: "job-count limit of `formatCiFailureNotice`",
  CI_NOTICE_MAX_FAILED_TESTS: "test-count limit of `formatCiFailureNotice`",
  CI_NOTICE_MAX_ANNOTATIONS: "annotation-count limit of `formatCiFailureNotice`",
  CI_NOTICE_FAILED_TEST_MAX_LINES: "per-test line limit of `formatCiFailureNotice`",
  CI_NOTICE_MAX_CHARS: "size budget of `formatCiFailureNotice`",
  FORK_FAILURE_REASONS: "error-reason fragments of `formatForkFailureNotice`, sampled there",
  formatForkSourceAssignmentError:
    "error-reason fragment of `formatForkFailureNotice`, sampled there",
  formatForkTargetErrors: "error-reason fragment of `formatForkFailureNotice`, sampled there",
  hasUntrustedSpan: "boolean predicate over composed text, not rendered prose",
  formatChildQuestionBody:
    "question-body fragment of `formatGoalChildQuestionNotice`, sampled there; also a transcript row body",
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Make trailing whitespace visible so the bytes can be shown at all.
 *
 * `normalizeDocumentBody` would strip a real trailing space, so a branch whose
 * return ends in one cannot be quoted verbatim anywhere in this document. The
 * substituted text is a DESCRIPTION, and the marker is what says so.
 */
function visibleTrailingSpace(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, (run) => "·".repeat(run.length)))
    .join("\n");
}

/** ` — when`, or nothing when the condition repeats the label or always holds. */
function whenSuffix(label: string, when: string): string {
  return when === label || when === "always" ? "" : ` — ${when}`;
}

/**
 * The description's first sentence. Fixtures keep the rationale that follows
 * it for maintainers; the catalogue shows what a message is, not why.
 */
function firstSentence(text: string): string {
  const match = /^([\s\S]+?[.!?])\s+[A-Z`*(]/.exec(text);
  return match?.[1] ?? text;
}

function renderEntry(entry: Entry): string[] {
  const out: string[] = [];
  out.push(chrome(`### ${entry.symbol}`), "");
  out.push(chrome(firstSentence(entry.what)), "");

  const meta = [
    `- **Module** \`${entry.module}\`${entry.onBarrel || entry.module.includes("/") ? "" : " (off-barrel)"}`,
    ...(entry.trigger === entry.what ? [] : [`- **Fires when** ${entry.trigger}`]),
  ];
  for (const line of meta) out.push(chrome(line));
  out.push("");

  for (const note of entry.notes ?? []) {
    out.push(chrome(`> ${note}`), "");
  }

  const renderedVariants = new Map<string, string>();
  for (const variant of entry.variants) {
    out.push(chrome(`**${variant.label}**${whenSuffix(variant.label, variant.when)}`), "");
    const previous = renderedVariants.get(variant.text);
    if (previous !== undefined) {
      out.push(`Byte-identical to **${previous}** above.`, "");
      continue;
    }
    renderedVariants.set(variant.text, variant.label);
    if (variant.byteEncoding === "json") out.push("JSON-encoded exact bytes:", "");
    out.push(...block(sampleBytes(variant)), "");
  }

  if (entry.table) {
    const { header, rows } = entry.table;
    const markdown = [
      `| ${header[0]} | ${header[1]} |`,
      "| --- | --- |",
      ...rows.map(([left, right]) => `| \`${left}\` | ${right.replaceAll("|", "\\|")} |`),
    ].map(chrome);
    // Agent document writes refuse a unc ref outside a fenced sample, so a
    // table quoting one is shown as plain text inside a block.
    if (markdownEntityRefs(markdown.join("\n")).length > 0) {
      const plain = rows.map(([left, right]) => `${left} | ${right}`).join("\n");
      out.push(...block(plain), "");
    } else {
      out.push(...markdown, "");
    }
  }

  const fragments = entry.fragments ?? [];
  if (fragments.length > 0) {
    out.push(chrome("**Conditional fragments**"), "");
    for (const fragment of fragments) {
      out.push(chrome(`*${fragment.label}*${whenSuffix(fragment.label, fragment.when)}`), "");
      out.push(...block(fragment.text), "");
    }
  }

  const branchNotes = entry.branchNotes ?? [];
  if (branchNotes.length > 0) {
    out.push(chrome("**Shown as bytes rather than blocks**"), "");
    for (const note of branchNotes) {
      out.push(chrome(`- **${note.reachability}**. ${note.why}`), "");
      if (note.exactReturn === "") {
        out.push(chrome("  Exact return: the empty string."), "");
        continue;
      }
      out.push(chrome("  Exact return, in full:"), "");
      out.push(...block(visibleTrailingSpace(note.exactReturn)), "");
    }
  }

  return out;
}

function renderGroup(group: Group): string[] {
  const out: string[] = [];
  out.push(chrome(`## ${group.title}`), "");
  out.push(chrome(group.blurb), "");
  const sources = [...new Set(group.entries.flatMap((entry) => entry.senders))];
  out.push(`**Delivery sources:** ${sources.map((source) => `\`${source}\``).join(", ")}`, "");
  for (const entry of group.entries) out.push(...renderEntry(entry));
  return out;
}

function renderDocument(groups: readonly Group[]): string {
  const entryCount = groups.reduce((n, g) => n + g.entries.length, 0);
  const out: string[] = [];

  out.push(
    chrome(
      "Server-authored agent messages across the catalogued delivery paths, with rendered variants; inline MCP receipts/refusals and outbound UI/provider notices are excluded.",
    ),
    "",
    chrome(
      `Generated by \`app/scripts/render-agent-messages.ts\` from production message, loop, delivery and initial-context builders, plus the runtime's golden rendering of \`runtime/src/engine/messages.rs\`. ${String(entryCount)} messages. Message text is production output; JSON-encoded blocks preserve bytes a literal block cannot hold: whitespace that document normalization strips, and upload or artifact refs, whose \`//\` is written \`\\/\\/\`; the surrounding description is hand-written. Regenerate with \`pnpm docs:agent-messages\` after changing a message.`,
    ),
    "",
    chrome(
      "A conditional that changes a message's shape gets its own block; one that only appends a clause appears under *Conditional fragments*. A state no caller produces, or a return ending in whitespace this document's normalization strips, is described under *Shown as bytes rather than blocks*, where `·` marks a trailing space.",
    ),
    "",
  );

  for (const group of groups) out.push(...renderGroup(group));

  return compactBlankLines(out).join("\n").replace(/\n+$/, "");
}

// ---------------------------------------------------------------------------
// Assertions — all of them run before anything is written
// ---------------------------------------------------------------------------

/** Every declared branch is shown somewhere, and nothing claims a branch that does not exist. */
function assertBranchCoverage(groups: readonly Group[]): void {
  const problems: string[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      const declared = new Set(entry.branches.map((b) => b.id));
      const claimed = new Set<string>();
      const sources = [
        ...entry.variants,
        ...(entry.fragments ?? []),
        ...(entry.branchNotes ?? []),
        ...(entry.table ? [entry.table] : []),
      ];
      for (const source of sources) {
        for (const id of source.covers) claimed.add(id);
      }
      for (const id of declared) {
        if (!claimed.has(id)) problems.push(`${entry.symbol}.${id} declared but never shown`);
      }
      for (const id of claimed) {
        if (!declared.has(id)) problems.push(`${entry.symbol}.${id} claimed but not declared`);
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`branch coverage:\n  ${problems.join("\n  ")}`);
  }
}

/**
 * Every literal block survives document normalization; JSON blocks preserve forbidden whitespace.
 *
 * Literal samples are checked inside their code fence so boundary newlines
 * remain representable. JSON-encoded samples preserve interior trailing
 * whitespace without changing the production return value.
 */
function assertBlockBytes(groups: readonly Group[]): void {
  const problems: string[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      const samples = [
        ...entry.variants,
        ...(entry.fragments ?? []),
        // A note's bytes are rendered too, with trailing spaces marked. The
        // marker makes trailing whitespace representable; nothing else is.
        ...(entry.branchNotes ?? []).map((note) => ({
          label: "branch note",
          covers: note.covers,
          text: visibleTrailingSpace(note.exactReturn),
        })),
      ];
      for (const source of samples) {
        const text = sampleBytes(source);
        if (normalizeDocumentBody(block(text).join("\n")) === block(text).join("\n")) continue;
        const offending = source.text
          .split("\n")
          .map((line, index): [number, string] => [index + 1, line])
          .filter(([, line]) => line !== line.trimEnd());
        const where =
          offending.length > 0
            ? `line ${String(offending[0]?.[0] ?? 0)} ends in whitespace`
            : "trailing newline";
        problems.push(
          `${entry.symbol} [${source.covers.join(", ")}] "${source.label}": ${where}. Move it to a BranchNote.`,
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`block bytes:\n  ${problems.join("\n  ")}`);
  }
}

/** The catalogue covers every prose value export of discovered message modules, and invents none. */
export function assertSymbolCoverage(
  groups: readonly Group[],
  sources = MODULE_FILES.map((file) => ({
    file,
    source: readFileSync(path.join(MESSAGES_DIR, file), "utf8"),
  })),
): void {
  const exported = new Set<string>();
  for (const { source } of sources) {
    for (const match of source.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)) {
      const name = match[1];
      if (name !== undefined) exported.add(name);
    }
  }
  const staleExclusions = Object.keys(NON_MESSAGE_EXPORTS).filter((name) => !exported.has(name));
  if (staleExclusions.length > 0) {
    throw new Error(
      `symbol coverage: NON_MESSAGE_EXPORTS lists names nothing exports: ${staleExclusions.sort().join(", ")}`,
    );
  }
  for (const name of Object.keys(NON_MESSAGE_EXPORTS)) exported.delete(name);
  const catalogued = new Set<string>();
  for (const group of groups) {
    for (const entry of group.entries) {
      if (MODULE_FILES.includes(entry.module)) catalogued.add(entry.symbol);
    }
  }
  const missing = [...exported].filter((name) => !catalogued.has(name)).sort();
  const extra = [...catalogued].filter((name) => !exported.has(name)).sort();
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `symbol coverage:\n  missing: ${missing.join(", ") || "none"}\n  not exported: ${extra.join(", ") || "none"}`,
    );
  }
}

/**
 * The runtime group, the Rust module's `pub` items and the golden file name the same symbols.
 *
 * `cargo test` keeps the golden file equal to the Rust formatters; this keeps
 * a new runtime message from shipping outside the catalogue.
 */
export function assertRuntimeSymbolCoverage(
  groups: readonly Group[],
  source = readRuntimeMessagesSource(),
  messages: RuntimeMessages = readRuntimeMessages(),
): void {
  const exported = runtimeMessageExports(source);
  const golden = Object.keys(messages).sort();
  const catalogued = groups
    .flatMap((group) => group.entries)
    .filter((entry) => entry.module === RUNTIME_MESSAGES_MODULE)
    .map((entry) => entry.symbol)
    .sort();
  const problems: string[] = [];
  for (const name of exported) {
    if (!golden.includes(name)) problems.push(`${name} missing from ${RUNTIME_MESSAGES_FILE}`);
    if (!catalogued.includes(name)) problems.push(`${name} missing from the runtime group`);
  }
  for (const name of new Set([...golden, ...catalogued])) {
    if (!exported.includes(name))
      problems.push(`${name} is not exported by ${RUNTIME_MESSAGES_MODULE}`);
  }
  if (problems.length > 0) {
    throw new Error(`runtime symbol coverage:\n  ${problems.join("\n  ")}`);
  }
}

/**
 * Every block's bytes survive INTO the finished document.
 *
 * `assertBlockBytes` checks a sample before it is embedded; this checks after,
 * so anything the renderer does between the two is caught. A JSON sample
 * must retain its reversible encoding; literal samples must retain their bytes.
 */
function assertBlocksVerbatim(body: string, groups: readonly Group[]): void {
  const problems: string[] = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      for (const source of [...entry.variants, ...(entry.fragments ?? [])]) {
        if (!body.includes(sampleBytes(source))) {
          problems.push(
            `${entry.symbol} "${source.label}" was altered between fixture and document`,
          );
        }
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(`blocks not verbatim:\n  ${problems.join("\n  ")}`);
  }
}

// ---------------------------------------------------------------------------

export async function generateCatalogue(): Promise<{ body: string; groups: readonly Group[] }> {
  const groups = [await inboundGroup(), ...GROUPS, ...(await boundaryGroups())];
  assertBranchCoverage(groups);
  assertBlockBytes(groups);
  assertSymbolCoverage(groups);
  assertRuntimeSymbolCoverage(groups);
  assertSeedCoverage(groups);
  assertSinkCoverage(readProductionSources(), catalogueSourceFiles(groups));

  const body = renderDocument(groups);
  assertBlocksVerbatim(body, groups);
  assertDocumentBody(body);

  return { body, groups };
}

async function main(): Promise<void> {
  const { body, groups } = await generateCatalogue();
  const outFlag = process.argv.indexOf("--out");
  const outPath = outFlag === -1 ? undefined : process.argv[outFlag + 1];
  if (outPath === undefined) {
    process.stdout.write(`${body}\n`);
    return;
  }
  writeFileSync(outPath, body, "utf8");
  const branches = groups.reduce(
    (n, g) => n + g.entries.reduce((m, e) => m + e.branches.length, 0),
    0,
  );
  process.stderr.write(
    `wrote ${outPath}: ${String(body.length)}/${String(DOCUMENT_LIMITS.body)} chars, ` +
      `${String(groups.reduce((n, g) => n + g.entries.length, 0))} messages, ` +
      `${String(branches)} branches\n`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  void main().catch((error: Error) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
}
