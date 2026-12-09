import { onClientCacheReset } from "@/lib/client-cache/generation";
import { renderMarkdownToHtml } from "@/lib/markdown-render";

/**
 * Bound both entry count and retained UTF-16 source/HTML bytes. An entry is
 * keyed by its source and the project it is read in, since task pills render
 * differently inside and outside their own project.
 */
export class MarkdownRenderCache {
  private readonly entries = new Map<string, string>();
  private bytes = 0;
  constructor(
    private readonly render: (source: string, contextProjectSlug: string | null) => string,
    private readonly maxEntries = 1024,
    private readonly maxBytes = 2 * 1024 * 1024,
  ) {}
  get(source: string, contextProjectSlug: string | null = null): string {
    // NUL cannot occur in a project slug, so the prefix never runs into the source.
    const key = contextProjectSlug === null ? source : `${contextProjectSlug}\0${source}`;
    const hit = this.entries.get(key);
    if (hit !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return hit;
    }
    const html = this.render(source, contextProjectSlug);
    const bytes = 2 * (key.length + html.length);
    if (bytes > this.maxBytes || this.maxEntries < 1) return html;
    while (this.entries.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.bytes -= 2 * (oldest[0].length + oldest[1].length);
    }
    this.entries.set(key, html);
    this.bytes += bytes;
    return html;
  }
  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}

const browserCache = new MarkdownRenderCache((source, slug) => renderMarkdownToHtml(source, slug));
onClientCacheReset(() => {
  browserCache.clear();
});

/**
 * Server requests share no cached prose; the browser reuses it across task
 * remounts. `contextProjectSlug` is the project the prose is read in.
 */
export function renderCachedMarkdown(
  markdown: string,
  contextProjectSlug: string | null = null,
): string {
  return typeof window === "undefined"
    ? renderMarkdownToHtml(markdown, contextProjectSlug)
    : browserCache.get(markdown, contextProjectSlug);
}
