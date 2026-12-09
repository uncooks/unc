// Memories -> content chunks via the markdown-it CommonMark AST.
//
// Rules: drop heading nodes, plain text from the AST (link *labels* kept, URLs
// dropped, code content kept), collapse whitespace. Then PACK contiguous
// same-section units (list items, short paragraphs) toward `targetChunkChars`
// instead of emitting one chunk per block — fewer tiny low-signal fragments,
// lead-ins kept attached to what they introduce. Enforce `maxChunkChars` (split
// on sentence boundaries, never truncate), drop chunks < `minWords`, dedup
// within a memory, skip configured kinds.
//
// Each chunk also carries the source char span `[charStart, charEnd)` into the
// memory's raw `content` (derived from the markdown-it block line map), so a
// chunk can be located back in the memory — related-region suggestions
// highlight the matched region. Sub-chunks produced by the `maxChunkChars` split
// share their parent block's span (the markup region they came from).
import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import type { ChunkConfig } from "./config";

const md = new MarkdownIt("commonmark");

interface TreeNode {
  type: string;
  token: Token | null;
  children: TreeNode[];
}

/**
 * A raw block plus its source char span and structural role. `type`/`section`
 * drive the packer in `chunkContent`: items and paragraphs pack together within
 * a heading-delimited section; `code` is a hard boundary; `isLeadIn` (a block
 * ending in ':') keeps a list/code intro attached to what it introduces.
 */
type UnitType = "para" | "item" | "code";
interface Unit {
  text: string;
  charStart: number;
  charEnd: number;
  type: UnitType;
  section: number;
  isLeadIn: boolean;
}

function buildTree(tokens: Token[]): TreeNode {
  const root: TreeNode = { type: "root", token: null, children: [] };
  const stack: TreeNode[] = [root];
  for (const t of tokens) {
    if (t.nesting === 1) {
      const node: TreeNode = {
        type: t.type.replace(/_open$/, ""),
        token: t,
        children: [],
      };
      stack[stack.length - 1]?.children.push(node);
      stack.push(node);
    } else if (t.nesting === -1) {
      stack.pop();
    } else {
      stack[stack.length - 1]?.children.push({ type: t.type, token: t, children: [] });
    }
  }
  return root;
}

function inlineText(children: Token[] | null): string {
  let s = "";
  for (const c of children ?? []) {
    if (c.type === "text" || c.type === "code_inline") s += c.content;
    else if (c.type === "softbreak" || c.type === "hardbreak") s += " ";
    else if (c.children) s += inlineText(c.children);
  }
  return s;
}

function nodeText(node: TreeNode): string {
  const t = node.type;
  if (t === "fence" || t === "code_block") return node.token?.content ?? "";
  if (t === "inline") return inlineText(node.token?.children ?? null);
  return node.children.map(nodeText).join("");
}

/** Char index of the start of each line (offsets[line] = first char of `line`). */
function lineOffsets(content: string): number[] {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

/**
 * Convert a block token's `[startLine, endLine)` map (endLine exclusive) into a
 * char span into `content`. Falls back to the whole document when a block token
 * has no map (block tokens reliably carry one, so this is defensive only).
 */
function spanOf(
  node: TreeNode,
  offsets: number[],
  contentLength: number,
): {
  charStart: number;
  charEnd: number;
} {
  const map = node.token?.map ?? null;
  if (!map) return { charStart: 0, charEnd: contentLength };
  const [startLine, endLine] = map;
  const charStart = offsets[startLine] ?? 0;
  const charEnd = endLine < offsets.length ? (offsets[endLine] ?? contentLength) : contentLength;
  return { charStart, charEnd };
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

/**
 * Raw CommonMark blocks as typed units with source spans: headings dropped (but
 * they bump the `section` counter so the packer never merges across them), lists
 * split one unit per item, code fences/blocks tagged `code`, everything else
 * `para`. Whitespace collapsed. No length/word filtering.
 */
function rawUnits(content: string): Unit[] {
  const root = buildTree(md.parse(content, {}));
  const offsets = lineOffsets(content);
  const out: Unit[] = [];
  let section = 0;
  const push = (node: TreeNode, type: UnitType): void => {
    const text = collapse(nodeText(node));
    if (!text) return;
    out.push({
      text,
      ...spanOf(node, offsets, content.length),
      type,
      section,
      isLeadIn: type !== "code" && text.endsWith(":"),
    });
  };
  for (const node of root.children) {
    if (node.type === "heading") {
      section++;
      continue;
    }
    if (node.type === "fence" || node.type === "code_block") {
      push(node, "code");
    } else if (node.type === "bullet_list" || node.type === "ordered_list") {
      for (const item of node.children) push(item, "item");
    } else {
      push(node, "para");
    }
  }
  return out;
}

/** Raw CommonMark block texts (headings dropped, lists per item). */
export function blocksOf(content: string): string[] {
  return rawUnits(content).map((b) => b.text);
}

const words = (t: string): number => (t.match(/[A-Za-z0-9]+/g) ?? []).length;

/**
 * GFM table delimiter row. `markdown-it` runs in CommonMark mode (no table
 * extension), so a whole table collapses into one paragraph block whose text
 * contains the `|---|---|` separator. Matching it lets us drop the table block.
 * Tolerates alignment colons (`:---:`) and surrounding spaces post-collapse.
 */
const TABLE_RE = /\|\s*:?-{3,}:?\s*\|/;

/**
 * File-path tokens to strip from chunk text (paths don't belong in memories —
 * grep covers "where is X"). A match is a filename ending in a known code
 * extension, optionally preceded by `dir/` segments and followed by `:line` /
 * `:symbol` suffixes:
 *  - `schema.ts`, `mod.rs` (bare filename)
 *  - `app/src/server/db/schema.ts`, `.claude/settings.local.json` (with dirs)
 *  - `register-tools.ts:140`, `handler.ts:handleMcpRequest` (with suffix)
 * The required extension keeps ordinary prose with slashes (`and/or`, `TCP/IP`,
 * `client/server`, `1/2`) and Rust `::` symbol paths (`SupervisorMsg::Input`)
 * from being matched.
 */
const CODE_EXT =
  "ts|tsx|js|jsx|mjs|cjs|rs|json|jsonc|md|mdx|css|scss|sass|less|sql|sh|bash|toml|yaml|yml|lock|py|go|rb|java|kt|cpp|hpp";
const PATH_RE = new RegExp(String.raw`(?:[\w@.-]+\/)*[\w@.-]*\.(?:${CODE_EXT})\b(?::[\w-]+)*`, "g");

/**
 * Strip file paths and blacklisted code tokens out of a chunk's text, then
 * re-collapse whitespace. This cleaned text is what gets stored + embedded.
 * Blacklist matching is whole-token and case-insensitive (lookarounds prevent
 * matching inside a longer identifier, e.g. `const` inside `constant`).
 */
export function cleanChunkText(text: string, blacklist: readonly string[]): string {
  let out = text.replace(PATH_RE, " ");
  if (blacklist.length > 0) {
    const alt = blacklist.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const blacklistRe = new RegExp(`(?<![A-Za-z0-9_])(?:${alt})(?![A-Za-z0-9_])`, "gi");
    out = out.replace(blacklistRe, " ");
  }
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Split a block longer than `max` chars into pieces on whitespace boundaries so
 * no chunk is silently truncated past bge's 512-token limit. A single word
 * longer than `max` (no internal whitespace) is hard-sliced as a last resort.
 */
function splitByChars(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const pieces: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (word.length > max) {
      if (current) {
        pieces.push(current);
        current = "";
      }
      for (let i = 0; i < word.length; i += max) pieces.push(word.slice(i, i + max));
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > max) {
      if (current) pieces.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

/**
 * Split an over-`max` block into pieces, preferring sentence boundaries (so a
 * cut lands between thoughts, not mid-clause) and falling back to whitespace
 * via `splitByChars` for punctuation-free text or an oversized single sentence.
 */
function splitForMax(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  // Sentence boundary: terminal punctuation + space + an opening-looking char.
  // Text is already whitespace-collapsed, so the separator is a single space.
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z(`"'[])/).filter(Boolean);
  if (sentences.length < 2) return splitByChars(text, max);
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    const candidate = cur ? `${cur} ${s}` : s;
    if (candidate.length > max) {
      if (cur) out.push(cur);
      if (s.length > max) {
        for (const p of splitByChars(s, max)) out.push(p);
        cur = "";
      } else {
        cur = s;
      }
    } else {
      cur = candidate;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** A chunk's text plus its source span into the originating memory content. */
export interface ContentChunk {
  text: string;
  charStart: number;
  charEnd: number;
}

/**
 * A single memory's `content` -> ordered chunks with source spans. Packs
 * contiguous same-section units toward `targetChunkChars`, enforces the
 * `maxChunkChars` hard split, applies the `minWords` filter, and dedups within
 * the memory. Pure and deterministic — the parity-tested unit.
 *
 * Packing rules: units merge only within one heading-delimited `section`; code
 * is a hard boundary (never merged with prose, though it absorbs a short
 * preceding lead-in for context); a pack is never flushed by the size cap right
 * after a lead-in (a ':'-ending block stays attached to what it introduces).
 * A packed chunk's span is `[first unit start, last unit end)` — contiguous,
 * since units pack in document order.
 */
export function chunkContent(content: string, cfg: ChunkConfig): ContentChunk[] {
  const seen = new Set<string>();
  const out: ContentChunk[] = [];
  const target = Math.min(cfg.targetChunkChars, cfg.maxChunkChars);

  // Pack = the contiguous units accumulated so far. Kept as a Unit array (not a
  // closure-mutated scalar set) so derived facts like `endsLead` / `packLen`
  // read off the array — TS can't mis-narrow them to constants.
  let pack: Unit[] = [];
  const packLen = (): number => pack.reduce((n, u) => n + u.text.length + 1, 0);
  const endsLead = (): boolean => pack[pack.length - 1]?.isLeadIn ?? false;

  const emit = (text: string, start: number, end: number): void => {
    for (const piece of splitForMax(text, cfg.maxChunkChars)) {
      // Strip paths + blacklisted tokens, then gate on the cleaned word count so
      // path-only / blacklist-only fragments fall below minWords and drop out.
      const cleaned = cleanChunkText(piece, cfg.blacklist);
      if (words(cleaned) >= cfg.minWords && !seen.has(cleaned)) {
        seen.add(cleaned);
        out.push({ text: cleaned, charStart: start, charEnd: end });
      }
    }
  };

  const flush = (): void => {
    const first = pack[0];
    const last = pack[pack.length - 1];
    if (!first || !last) return;
    emit(pack.map((u) => u.text).join(" "), first.charStart, last.charEnd);
    pack = [];
  };

  for (const u of rawUnits(content)) {
    // Drop GFM tables (leak through CommonMark as one pipe-laden paragraph).
    if (u.type !== "code" && TABLE_RE.test(u.text)) continue;
    const head = pack[0];
    // A new section never merges with the previous pack.
    if (head && u.section !== head.section) flush();

    if (u.type === "code") {
      // Code stands alone, but absorbs a short preceding lead-in as context.
      let prefix = "";
      let start = u.charStart;
      if (head && endsLead() && packLen() <= target) {
        prefix = `${pack.map((p) => p.text).join(" ")} `;
        start = head.charStart;
        pack = [];
      } else {
        flush();
      }
      emit(prefix + u.text, start, u.charEnd);
      continue;
    }

    // Size-based flush — but never split right after a lead-in.
    if (pack.length > 0 && !endsLead() && packLen() + u.text.length > target) flush();
    pack.push(u);
  }
  flush();
  return out;
}

export interface ChunkSource {
  memoryId: string;
  content: string;
  kindName: string;
}

export interface MemoryChunk extends ContentChunk {
  memoryId: string;
  chunkIndex: number;
  kind: string;
}

/** Chunk a batch of memories, skipping configured kinds. */
export function chunkMemories(memories: ChunkSource[], cfg: ChunkConfig): MemoryChunk[] {
  const out: MemoryChunk[] = [];
  for (const m of memories) {
    if (cfg.skipKinds.includes(m.kindName)) continue;
    let chunkIndex = 0;
    for (const c of chunkContent(m.content, cfg)) {
      out.push({
        memoryId: m.memoryId,
        chunkIndex: chunkIndex++,
        kind: m.kindName,
        text: c.text,
        charStart: c.charStart,
        charEnd: c.charEnd,
      });
    }
  }
  return out;
}
