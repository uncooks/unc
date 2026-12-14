import MarkdownIt from "markdown-it";
import type Token from "markdown-it/lib/token.mjs";
import { CUSTOM_LINK_PROTOCOL_RE, findCustomLinks, parseCustomLink } from "@/lib/custom-link";
import { refKindOf } from "@/lib/ref-kind";
import {
  foreignRefPillTitle,
  isForeignTaskRefProject,
  labeledTaskRefProjectSlug,
} from "@/lib/unc-ref";

/**
 * The app's read-only Markdown renderer: markdown source → HTML string.
 *
 * Read-only surfaces use static HTML so rendering a transcript does not
 * mount an editor per message. Reserve `MilkdownEditor` for editable surfaces.
 *
 * The output is styled by the SAME stylesheet as the editor (`.md-prose` in
 * `components/milkdown-editor.css`), so the two cannot drift apart visually.
 * What follows is the list of places where markdown-it and Milkdown's
 * commonmark+gfm presets disagree, and what we do about each — all verified
 * against @milkdown 7.22.0 / markdown-it 14.2.0.
 *
 * - **Raw HTML** — `@milkdown/preset-commonmark`'s html node sets
 *   `span.textContent`, i.e. it ESCAPES. `html: false` matches it exactly, and
 *   is also what keeps agent-authored prose from dressing itself as app chrome.
 * - **Empty-line placeholder** — the preset writes an empty paragraph (an
 *   empty list item, a blank line) as a paragraph holding only `<br />`, and
 *   its parser reads that paragraph back as an empty line. So does
 *   `emptyLinePlaceholders`. A `<br>` sharing its paragraph with other text
 *   stays escaped, as the editor shows it. Table cells are not included:
 *   no editor writes the placeholder into one.
 * - **List items** — Milkdown's `listItemSchema` is `content: 'paragraph
 *   block*'`, so ProseMirror always emits `<li><p>…`. markdown-it "hides" the
 *   paragraph of a tight list item; `looseListParagraphs` puts it back, or the
 *   two render with different vertical rhythm.
 * - **Task lists** — `@milkdown/preset-gfm` emits
 *   `li[data-item-type="task"][data-checked]`, which `milkdown-editor.css`
 *   styles with a ::before glyph. markdown-it has no task-list support at all
 *   (and we do not add a plugin dependency for four lines), hence `taskLists`.
 * - **Soft breaks** — a single newline inside a paragraph is a line break.
 *   Milkdown draws it as `<br>` through
 *   `softBreakSchema` (`milkdown-hardbreak-schema.ts`). Static HTML cannot use
 *   `pre-wrap` (markdown-it pretty-prints newlines BETWEEN tags, and under
 *   `pre-wrap` each of those becomes a real, empty line box — measured at
 *   188 px vs 64 px for the same content). So `.md-prose` renders with
 *   `white-space: normal` and soft breaks become explicit `<br>`. Never both,
 *   or every soft break doubles.
 * - **Links** — markdown-it's own `validateLink` already blocks `javascript:`,
 *   `vbscript:` and `data:` — but it also blocks `file:`, and it percent-encodes
 *   hrefs. Both would break the app's custom protocols, which have to reach the
 *   DOM verbatim for `use-custom-link-interceptor` to read. So the validator is WRAPPED (never
 *   replaced — the dangerous-scheme list stays upstream's) and normalization is
 *   bypassed for `CUSTOM_LINK_PROTOCOL_RE` only. Same contract as
 *   `customProtocolLinkSchema` gives the editor.
 * - **Autolinks** — remark-gfm links `www.`, scheme URLs and emails;
 *   markdown-it's linkify either misses `www.` (`fuzzyLink: false`) or links
 *   bare `example.com`, which remark-gfm does not. Neither matches, so we take
 *   the conservative one: KNOWN DIVERGENCE — a bare `www.example.com` does not
 *   autolink; write it as a real link.
 * - **Bare custom refs** — a ref for an app-specific protocol in
 *   plain prose becomes a link via `customAutolinks`
 *   below, the same way the editor's remark plugin (`milkdown-ref-pill.ts`)
 *   turns it into a pill. Both run `findCustomLinks`, so the two agree about
 *   where a ref ends. markdown-it's own linkify stays on and untouched for
 *   `http`/`www`.
 * - **Ref pills** — every custom-protocol link renders as
 *   `a.md-ref[data-ref-kind]` with a sprite icon and a `span.md-ref-label`,
 *   via `refPills` below; the editor's `ref_pill` node renders the same
 *   markup. An ordinary URL is never a pill.
 * - **Code refs** — KNOWN DIVERGENCE: an inline code span holding exactly one
 *   valid custom ref is a link here (`codeRefLinks`), plain code in the editor.
 * - **Footnotes** — KNOWN GAP: `@milkdown/preset-gfm` registers footnote
 *   schemas, markdown-it has none, so `[^1]` renders literally.
 * - **Strikethrough** — `<s>` here, `<del>` in Milkdown; the stylesheet covers
 *   both.
 * - **Runs of spaces** — KNOWN DIVERGENCE, and the one the `white-space` split
 *   buys (see `milkdown-editor.css`): several spaces in ordinary prose collapse
 *   to one here. Inside a code span, where the spacing is content, the
 *   stylesheet exempts `code` so it survives.
 */

const EMPTY_LINE_PLACEHOLDER = /^<br\s*\/?>$/i;

/**
 * Whether `tokens[i]` is the inline content of a paragraph that holds nothing
 * but a `<br>` tag: Milkdown's written form of an empty paragraph.
 */
function isEmptyLinePlaceholder(tokens: readonly Token[], i: number): boolean {
  const token = tokens[i];
  return (
    token?.type === "inline" &&
    tokens[i - 1]?.type === "paragraph_open" &&
    EMPTY_LINE_PLACEHOLDER.test(token.content)
  );
}

/** A placeholder paragraph → an empty line, as Milkdown's parser reads it. */
function emptyLinePlaceholders(md: MarkdownIt): void {
  md.core.ruler.push("unc_empty_line_placeholders", (state) => {
    state.tokens.forEach((token, i) => {
      if (isEmptyLinePlaceholder(state.tokens, i))
        token.children = [new state.Token("hardbreak", "br", 0)];
    });
  });
}

/** Un-hide the paragraphs markdown-it collapses inside tight list items. */
function looseListParagraphs(md: MarkdownIt): void {
  md.core.ruler.push("unc_loose_list_paragraphs", (state) => {
    for (const token of state.tokens) {
      if (token.hidden && (token.type === "paragraph_open" || token.type === "paragraph_close")) {
        token.hidden = false;
      }
    }
  });
}

/** GFM task lists → `li[data-item-type="task"][data-checked]`, as Milkdown emits. */
function taskLists(md: MarkdownIt): void {
  md.core.ruler.push("unc_task_lists", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i++) {
      const item = tokens[i];
      if (item?.type !== "list_item_open") continue;
      // `paragraph_open` is always present by the time this runs — the rule is
      // pushed after `looseListParagraphs`, and a list item's first child is a
      // paragraph either way.
      const paragraph = tokens[i + 1];
      const inline = tokens[i + 2];
      if (paragraph?.type !== "paragraph_open" || inline?.type !== "inline") continue;
      // The trailing space is optional so a bare `- [x]` (an item with a box
      // and no text yet) is still a task item, as cmark-gfm has it.
      const marker = /^\[([ xX])\](?:[ \t]+|$)/.exec(inline.content);
      if (!marker) continue;
      inline.content = inline.content.slice(marker[0].length);
      // The inline token's children were parsed from the ORIGINAL content, so
      // the marker has to come off the first text child too — `content` alone
      // is not what gets rendered.
      const first = inline.children?.[0];
      if (first?.type === "text") first.content = first.content.slice(marker[0].length);
      item.attrSet("data-item-type", "task");
      item.attrSet("data-checked", marker[1] === " " ? "false" : "true");
    }
  });
}

/**
 * Bare custom-protocol refs in prose → links. `refPills` then styles them.
 *
 * The rule cannot scan a text child in isolation, and that decides its shape.
 * markdown-it splits an inline token's children at every mark edge. A memory
 * ref following a bold letter starts at offset 0 of its own child and would
 * link if read alone, even though the letter prevents a match under rule 1.
 * Likewise, a repo-file link for `src/a` followed by a bolded `(b).ts` would
 * link the wrong file if the scan cannot see the `(` that rule 3 rejects. So
 * the rule reconstructs the CONTIGUOUS VISIBLE TEXT of each inline token and
 * runs one `findCustomLinks` over that. It is also why `md.linkify.add` is not
 * used: a linkify schema's validator only ever sees one child's content.
 *
 * A hit that spans a mark edge, a bolded path segment say, is dropped rather
 * than linked: wrapping it would have to open the anchor inside the `strong`
 * and close it outside. Prose is the safe failure, same as a rejected boundary.
 */
function customAutolinks(md: MarkdownIt): void {
  md.core.ruler.push("unc_custom_autolink", (state) => {
    for (const token of state.tokens) {
      if (token.type !== "inline" || !token.children) continue;
      const rewritten = autolinkInlineChildren(state.Token, token.children);
      if (rewritten) token.children = rewritten;
    }
  });
}

/** Inline children that carry visible text without being text themselves. Each
 *  contributes one `\n`: one character for one boundary, and whitespace is
 *  already a boundary under rule 3. Everything else is a mark, which carries no
 *  text and must NOT break the run — that is the whole point. */
const RUN_FILLER_TYPES = new Set(["code_inline", "image", "softbreak", "hardbreak"]);

interface RunSegment {
  childIndex: number;
  /** Where this child's text starts in the reconstructed run. */
  runStart: number;
  length: number;
}

function buildVisibleRun(children: readonly Token[]): { text: string; segments: RunSegment[] } {
  let text = "";
  const segments: RunSegment[] = [];
  let linkDepth = 0;
  for (const [index, child] of children.entries()) {
    if (child.type === "link_open") {
      linkDepth++;
      text += "\n";
      continue;
    }
    if (child.type === "link_close") {
      if (linkDepth > 0) linkDepth--;
      text += "\n";
      continue;
    }
    // An existing Markdown link's label is already a link. Its text never joins
    // the run, and the `\n` on either side keeps its neighbours apart.
    if (linkDepth > 0) continue;
    if (child.type === "text") {
      segments.push({ childIndex: index, runStart: text.length, length: child.content.length });
      text += child.content;
      continue;
    }
    if (RUN_FILLER_TYPES.has(child.type)) text += "\n";
  }
  return { text, segments };
}

interface ChildHit {
  start: number;
  end: number;
  href: string;
}

function autolinkInlineChildren(TokenCtor: typeof Token, children: Token[]): Token[] | null {
  const run = buildVisibleRun(children);
  if (run.segments.length === 0) return null;
  const hits = findCustomLinks(run.text);
  if (hits.length === 0) return null;

  const byChild = new Map<number, ChildHit[]>();
  for (const hit of hits) {
    const segment = run.segments.find(
      (candidate) =>
        hit.index >= candidate.runStart && hit.index < candidate.runStart + candidate.length,
    );
    if (!segment) continue;
    if (hit.index + hit.length > segment.runStart + segment.length) continue;
    const list = byChild.get(segment.childIndex) ?? [];
    list.push({
      start: hit.index - segment.runStart,
      end: hit.index + hit.length - segment.runStart,
      href: hit.href,
    });
    byChild.set(segment.childIndex, list);
  }
  if (byChild.size === 0) return null;

  const rewritten: Token[] = [];
  for (const [index, child] of children.entries()) {
    const childHits = byChild.get(index);
    if (!childHits) {
      rewritten.push(child);
      continue;
    }
    const text = (content: string, level: number) => {
      const token = new TokenCtor("text", "", 0);
      token.content = content;
      token.level = level;
      return token;
    };
    let cursor = 0;
    for (const hit of childHits) {
      if (hit.start > cursor)
        rewritten.push(text(child.content.slice(cursor, hit.start), child.level));
      const open = new TokenCtor("link_open", "a", 1);
      open.level = child.level;
      // `markup`/`info` are what markdown-it's own linkify stamps.
      open.markup = "linkify";
      open.info = "auto";
      open.attrSet("href", hit.href);
      const close = new TokenCtor("link_close", "a", -1);
      close.level = child.level;
      close.markup = "linkify";
      close.info = "auto";
      rewritten.push(open, text(hit.href, child.level + 1), close);
      cursor = hit.end;
    }
    if (cursor < child.content.length)
      rewritten.push(text(child.content.slice(cursor), child.level));
  }
  return rewritten;
}

/** A `customAutolinks` link whose only child is its own href as text. */
function isBareRefLink(open: Token, label: Token | undefined, close: Token | undefined): boolean {
  return (
    open.markup === "linkify" &&
    label?.type === "text" &&
    label.content === open.attrGet("href") &&
    close?.type === "link_close"
  );
}

function htmlToken(TokenCtor: typeof Token, content: string, level: number): Token {
  const token = new TokenCtor("html_inline", "", 0);
  token.content = content;
  token.level = level;
  return token;
}

/** What `renderMarkdownToHtml` passes to markdown-it as `env`. */
export interface MarkdownRenderEnv {
  /** Slug of the project the prose is read in. A labeled task pill into any
   *  other project is marked foreign, and the stylesheet names its slug. */
  refContextProjectSlug?: string | null;
}

/** The plain text between `link_open` at `index` and its `link_close`. */
function linkLabel(children: readonly Token[], index: number): string {
  let label = "";
  for (const following of children.slice(index + 1)) {
    if (following.type === "link_close") break;
    label += following.content;
  }
  return label;
}

/** `data-ref-project` on a labeled task pill, plus `data-ref-foreign` outside the context project. */
function markTaskRefProject(
  open: Token,
  href: string,
  label: string,
  env: MarkdownRenderEnv | undefined,
): void {
  const slug = labeledTaskRefProjectSlug(href, label);
  if (slug === null) return;
  open.attrSet("data-ref-project", slug);
  if (!isForeignTaskRefProject(slug, env?.refContextProjectSlug)) return;
  open.attrSet("data-ref-foreign", "");
  // The suffix may truncate; the hover title keeps the full project name.
  open.attrSet("title", foreignRefPillTitle(label, slug, open.attrGet("title")));
}

/**
 * Every custom-protocol link → `a.md-ref[data-ref-kind]`, an icon and a
 * `span.md-ref-label`, plus `data-ref-bare` for a ref written bare in prose:
 * the markup the editor's `ref_pill` node renders, so
 * one stylesheet and one click interceptor serve both.
 *
 * The icon is a `<use>` into the sprite `RefIconSprite` mounts. `kind` comes
 * from the fixed `REF_KINDS` list, never from the href, so the raw HTML these
 * `html_inline` tokens carry holds no author input. A link with an empty label
 * shows its href.
 */
function refPills(md: MarkdownIt): void {
  md.core.ruler.push("unc_ref_pills", (state) => {
    for (const token of state.tokens) {
      if (token.type !== "inline" || !token.children) continue;
      const children = token.children;
      const rewritten: Token[] = [];
      let open = false;
      for (const [index, child] of children.entries()) {
        if (child.type === "link_open") {
          const href = child.attrGet("href") ?? "";
          if (CUSTOM_LINK_PROTOCOL_RE.test(href)) {
            const kind = refKindOf(href);
            child.attrSet("class", "md-ref");
            child.attrSet("data-ref-kind", kind);
            if (kind === "user") child.attrSet("title", linkLabel(children, index) || href);
            // A ref written bare in prose, which `customAutolinks` stamped. The
            // editor's pill marks the same case, so both carry the attribute.
            const bare = isBareRefLink(child, children[index + 1], children[index + 2]);
            if (bare) {
              child.attrSet("data-ref-bare", "");
            } else {
              markTaskRefProject(
                child,
                href,
                linkLabel(children, index),
                state.env as MarkdownRenderEnv,
              );
            }
            rewritten.push(
              child,
              htmlToken(
                state.Token,
                `<svg class="md-ref-icon" aria-hidden="true" focusable="false"><use href="#ref-icon-${kind}"></use></svg><span class="md-ref-label">`,
                child.level + 1,
              ),
            );
            if (children[index + 1]?.type === "link_close") {
              const label = new state.Token("text", "", 0);
              label.content = href;
              label.level = child.level + 1;
              rewritten.push(label);
            }
            open = true;
            continue;
          }
        }
        if (child.type === "link_close" && open) {
          rewritten.push(htmlToken(state.Token, "</span>", child.level + 1), child);
          open = false;
          continue;
        }
        rewritten.push(child);
      }
      token.children = rewritten;
    }
  });
}

/**
 * An inline code span whose whole content is one valid custom ref →
 * `a.md-code-ref[data-ref-kind] > code`: clickable like a link, styled as code,
 * never a pill. Anything short of a full parse (a nonnumeric memory ID, a padded or
 * partial ref, prose around it) stays plain code, so a code span only ever
 * links to exactly what it says. Fences and code blocks are untouched, and a
 * span already inside a link stays as it is: anchors do not nest.
 *
 * The tokens are real `link_open`/`link_close` rather than raw HTML, so the
 * renderer escapes the href and the code text. They are built after
 * `validateLink` runs, which is why the protocol test and the parse here are
 * the admission check.
 */
function codeRefLinks(md: MarkdownIt): void {
  md.core.ruler.push("unc_code_ref_links", (state) => {
    for (const token of state.tokens) {
      if (token.type !== "inline" || !token.children) continue;
      let linkDepth = 0;
      let rewritten: Token[] | null = null;
      for (const [index, child] of token.children.entries()) {
        if (child.type === "link_open") linkDepth++;
        if (child.type === "link_close") linkDepth--;
        const href = child.content;
        if (
          child.type !== "code_inline" ||
          linkDepth > 0 ||
          !CUSTOM_LINK_PROTOCOL_RE.test(href) ||
          parseCustomLink(href) === null
        ) {
          rewritten?.push(child);
          continue;
        }
        rewritten ??= token.children.slice(0, index);
        const open = new state.Token("link_open", "a", 1);
        open.attrs = [
          ["href", href],
          ["class", "md-code-ref"],
          ["data-ref-kind", refKindOf(href)],
        ];
        open.level = child.level;
        child.level += 1;
        const close = new state.Token("link_close", "a", -1);
        close.level = open.level;
        rewritten.push(open, child, close);
      }
      if (rewritten) token.children = rewritten;
    }
  });
}

/**
 * Every block carries the 1-based source lines it spans, `data-line` to
 * `data-line-end`, from markdown-it's `token.map`. A comment on a region reads
 * them to name the line it is about (`lib/comment-source-line.ts`), since the
 * rendered text alone does not say which of several identical passages, or
 * which line of a diagram, a selection came from.
 */
function sourceLines(md: MarkdownIt): void {
  md.core.ruler.push("unc_source_lines", (state) => {
    for (const token of state.tokens) {
      if (!token.map) continue;
      if (token.nesting !== 1 && token.type !== "fence" && token.type !== "code_block") continue;
      token.attrSet("data-line", String(token.map[0] + 1));
      token.attrSet("data-line-end", String(token.map[1]));
    }
  });
}

/**
 * A ` ```mermaid ` fence → `div.md-diagram` holding the source as an ordinary
 * code block. The HTML stays a pure function of the markdown, so the render
 * cache and server rendering are unaffected; `MarkdownView` swaps the code
 * block for an SVG after mount (`lib/markdown-diagram.ts`). Until then, and
 * whenever the source fails to parse, the reader sees the source.
 */
function isMermaidFence(token: Token): boolean {
  return token.type === "fence" && token.info.trim().split(/\s+/)[0] === "mermaid";
}

function diagramFences(md: MarkdownIt): void {
  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (token && isMermaidFence(token)) {
      return `<div class="md-diagram" data-diagram="mermaid"${self.renderAttrs(token)}><pre><code>${md.utils.escapeHtml(token.content)}</code></pre></div>\n`;
    }
    return defaultFence
      ? defaultFence(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options);
  };
}

function createRenderer({ embed = false }: { embed?: boolean } = {}): MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    typographer: false,
    breaks: false,
  });
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });

  const defaultValidateLink = md.validateLink.bind(md);
  md.validateLink = (url: string) => defaultValidateLink(url) || CUSTOM_LINK_PROTOCOL_RE.test(url);

  const defaultNormalizeLink = md.normalizeLink.bind(md);
  md.normalizeLink = (url: string) =>
    CUSTOM_LINK_PROTOCOL_RE.test(url) ? url : defaultNormalizeLink(url);

  const defaultNormalizeLinkText = md.normalizeLinkText.bind(md);
  md.normalizeLinkText = (url: string) =>
    CUSTOM_LINK_PROTOCOL_RE.test(url) ? url : defaultNormalizeLinkText(url);

  looseListParagraphs(md);
  taskLists(md);
  // After `taskLists`, so a task item's content has its marker stripped.
  emptyLinePlaceholders(md);
  // After `taskLists`, so a task-list item with a bare memory ref autolinks the text
  // that survives the marker strip rather than the text before it.
  customAutolinks(md);
  // After `customAutolinks`, so bare refs become pills along with written links.
  refPills(md);
  // After `refPills`, which would otherwise pill the link this adds.
  codeRefLinks(md);
  sourceLines(md);
  diagramFences(md);
  md.renderer.rules.softbreak = () => "<br>";
  if (embed) embedRules(md);

  return md;
}

/**
 * For a page framed by a third party (the Slack details panel), which has no
 * app click interceptor and loads nothing from elsewhere: a web link opens in
 * a new tab, every other href (refs, relative paths) is dropped so the anchor
 * is inert, and an image is its alt text, so nothing is fetched.
 */
function embedRules(md: MarkdownIt): void {
  md.renderer.rules.link_open = (tokens, idx, options, _env, self) => {
    const token = tokens[idx];
    if (token) {
      if (/^https?:\/\//i.test(token.attrGet("href") ?? "")) {
        token.attrSet("target", "_blank");
        token.attrSet("rel", "noopener noreferrer");
      } else {
        token.attrs = token.attrs?.filter(([name]) => name !== "href") ?? null;
      }
    }
    return self.renderToken(tokens, idx, options);
  };
  md.renderer.rules.image = (tokens, idx, options, env, self) =>
    `<span class="md-image-alt">${md.utils.escapeHtml(
      self.renderInlineAsText(tokens[idx]?.children ?? [], options, env),
    )}</span>`;
}

const renderer = createRenderer();
const embedRenderer = createRenderer({ embed: true });

/**
 * Markdown → HTML. Browser surfaces use the bounded cache in
 * markdown-render-cache. `contextProjectSlug` is the project the prose is read
 * in; without it no task pill is marked foreign.
 */
export function renderMarkdownToHtml(
  markdown: string,
  contextProjectSlug: string | null = null,
): string {
  const env: MarkdownRenderEnv = { refContextProjectSlug: contextProjectSlug };
  return renderer.render(markdown, env);
}

/** Markdown → HTML for an embed framed by a third party; see `embedRules`. */
export function renderEmbedMarkdownToHtml(markdown: string): string {
  const env: MarkdownRenderEnv = { refContextProjectSlug: null };
  return embedRenderer.render(markdown, env);
}

/**
 * Every ref other than a user mention that rendered Markdown links or quotes
 * inline: link and image targets the renderer admits (written, autolinked bare
 * refs and code-ref links alike) plus any ref inside inline code. Fenced and
 * indented code blocks are inert samples. Parsed by the renderer itself, so a
 * ref counts here exactly when a reader sees it as one.
 */
export function markdownEntityRefs(markdown: string): string[] {
  const refs = new Set<string>();
  const add = (href: string | null) => {
    if (href === null || !CUSTOM_LINK_PROTOCOL_RE.test(href)) return;
    const link = parseCustomLink(href);
    if (link !== null && link.kind !== "user") refs.add(href);
  };
  for (const token of renderer.parse(markdown, {})) {
    if (token.type !== "inline") continue;
    for (const child of token.children ?? []) {
      if (child.type === "link_open") add(child.attrGet("href"));
      else if (child.type === "image") add(child.attrGet("src"));
      else if (child.type === "code_inline")
        for (const match of findCustomLinks(child.content)) add(match.href);
    }
  }
  return [...refs];
}

/**
 * `markdown` with `edit` applied to the source lines of every empty-line
 * placeholder paragraph, found by the renderer's own parse of the whole text.
 * A tag in code, or sharing its paragraph with other text, is not one.
 */
function mapEmptyLinePlaceholderLines(markdown: string, edit: (line: string) => string): string {
  if (!/<br/i.test(markdown)) return markdown;
  const tokens = renderer.parse(markdown, {});
  // The parser's own line boundaries (CRLF, CR or LF), separators kept at odd
  // indices so the text rejoins byte for byte: line N is `parts[2 * N]`.
  const parts = markdown.split(/(\r\n?|\n)/);
  tokens.forEach((token, i) => {
    const map = tokens[i - 1]?.map;
    if (token.type !== "inline" || !map || !isEmptyLinePlaceholder(tokens, i)) return;
    for (let line = map[0]; line < map[1]; line += 1) parts[2 * line] = edit(parts[2 * line] ?? "");
  });
  return parts.join("");
}

/** Placeholder paragraphs blanked, so a plain-text preview never shows the tag. */
export function withoutEmptyLinePlaceholders(markdown: string): string {
  return mapEmptyLinePlaceholderLines(markdown, () => "");
}

/**
 * Placeholder paragraphs escaped (`\<br />`), so the renderer shows the tag
 * literally: for a surface that shows text exactly as an agent receives it.
 */
export function literalEmptyLinePlaceholders(markdown: string): string {
  return mapEmptyLinePlaceholderLines(markdown, (line) => line.replace(/<br/i, "\\$&"));
}

/** A ` ```mermaid ` fence the renderer draws as a diagram. */
export interface MermaidFence {
  source: string;
  /** 1-based line of the opening fence. */
  line: number;
}

/**
 * Every ` ```mermaid ` fence the renderer would draw, in document order —
 * parsed by the same instance, so a fence counts here exactly when it renders
 * as a diagram.
 */
export function mermaidFences(markdown: string): MermaidFence[] {
  if (!markdown.includes("mermaid")) return [];
  return renderer
    .parse(markdown, {})
    .filter(isMermaidFence)
    .map((token) => ({ source: token.content, line: (token.map?.[0] ?? 0) + 1 }));
}

/**
 * Markdown source → the characters it renders as: HTML entities decoded,
 * backslash escapes removed.
 *
 * markdown-it's own table rather than a hand-written one, so a surface that
 * cannot run the renderer — a plain-text label, a one-line input — still agrees
 * with one that can about what `&lt;`, `&#60;` and `\<` say.
 */
export function unescapeMarkdownText(text: string): string {
  return renderer.utils.unescapeAll(text);
}
