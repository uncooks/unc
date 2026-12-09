/**
 * Regression guard for the custom-protocol link fix (see
 * `src/lib/milkdown-link-schema.ts`). `@milkdown/preset-commonmark` 7.22.0
 * started blanking any link href outside http/https/mailto/tel/ftp, which
 * excludes custom links such as agent and upload links. Playwright
 * covers the rendered result, but e2e does not run in CI — so this drives the
 * *real* composed factory (upstream's `toDOM` plus our extension) in plain
 * Node: a mark's `toDOM` returns a spec array, no DOM required.
 */

import { describe, expect, it } from "vitest";
import { Clock, Container, Ctx } from "@milkdown/kit/ctx";
import { linkAttr, linkSchema } from "@milkdown/kit/preset/commonmark";
import { Schema } from "@milkdown/kit/prose/model";
import type { GetMarkSchema } from "@milkdown/kit/utils";
import { withCustomProtocolHrefs } from "@/lib/milkdown-link-schema";

// Compose against the *real* upstream factory, exactly as `extendSchema` does
// in the source module (it is pure — it only builds a fresh `$markSchema` — so
// composing a second time here is free of side effects).
let composed: GetMarkSchema | undefined;
linkSchema.extendSchema((prev) => {
  composed = withCustomProtocolHrefs(prev);
  return composed;
});
if (!composed) throw new Error("linkSchema.extendSchema no longer composes eagerly");

// Upstream's link `toDOM` reads `ctx.get(linkAttr.key)` (a `(mark) => attrs`
// function) and nothing else, so a ctx with just that slice injected is enough.
const ctx = new Ctx(new Container(), new Clock());
ctx.inject(linkAttr.key, () => ({}));

// A real ProseMirror schema built from the composed mark spec, so attrs go
// through the same defaulting/validation path they do in the editor.
const schema = new Schema({
  nodes: { doc: { content: "text*" }, text: {} },
  marks: { link: composed(ctx) },
});

function renderAttrs(href: string, title: string | null = null): Record<string, string | null> {
  const mark = schema.marks.link.create({ href, title });
  const spec = mark.type.spec.toDOM?.(mark, true);
  if (!Array.isArray(spec) || spec[0] !== "a") {
    throw new Error(`unexpected link toDOM output: ${JSON.stringify(spec)}`);
  }
  return spec[1] as Record<string, string | null>;
}

describe("custom-protocol link schema", () => {
  it.each([
    "memory://12",
    "user://jane%40example.com",
    "agent://550e8400-e29b-41d4-a716-446655440000",
    "upload://550e8400-e29b-41d4-a716-446655440000",
    "file://src/lib/custom-link.ts",
    "unc://p/result/7-2/3",
  ])("keeps the href for %s", (href) => {
    expect(renderAttrs(href).href).toBe(href);
  });

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "vbscript:msgbox(1)",
  ])("still blanks the unsafe href %s", (href) => {
    expect(renderAttrs(href).href).toBe("");
  });

  // The regex is anchored and case-sensitive, so anything upstream would
  // normalize before matching (leading whitespace, zero-width chars) fails
  // closed here — an unstyled link, never a re-admitted unknown scheme.
  it.each([
    " memory://1",
    "\u200bmemory://1",
    "AGENT://x",
    "Todo://1",
    "Document://1",
    "task://task_42",
    "artifact://7",
  ])("fails closed on the near-miss href %s", (href) => {
    expect(renderAttrs(href).href).toBe("");
  });

  it("does not let a nested scheme escalate", () => {
    // A script payload in an agent link stays inert: the browser
    // never resolves the inner text, and the click interceptor routes on the
    // outer scheme (and only ever navigates to URLs it builds itself).
    expect(renderAttrs("agent://javascript:alert(1)").href).toBe("agent://javascript:alert(1)");
  });

  it("leaves ordinary web links untouched", () => {
    expect(renderAttrs("https://example.com/x?y=1#z").href).toBe("https://example.com/x?y=1#z");
    expect(renderAttrs("mailto:a@ex.test").href).toBe("mailto:a@ex.test");
  });

  it("preserves other attributes alongside a restored href", () => {
    const attrs = renderAttrs("agent://coordinator", "Coordinator");
    expect(attrs.href).toBe("agent://coordinator");
    expect(attrs.title).toBe("Coordinator");
  });

  it("leaves an unset title null rather than the string 'null'", () => {
    // prosemirror-model skips null attrs when it renders, so the anchor gets no
    // `title=""`; a stringified null would show as a tooltip.
    expect(renderAttrs("agent://coordinator").title).toBeNull();
  });

  it("is non-inclusive, so a caret at the end of a link carries no link mark", () => {
    expect(schema.marks.link.spec.inclusive).toBe(false);
    // The resolved-position view of the same rule: `marks()` at the end of a
    // marked run is what the view applies to the next keystroke.
    const link = schema.marks.link.create({ href: "agent://coordinator" });
    const doc = schema.node("doc", null, [schema.text("@coordinator", [link])]);
    expect(doc.resolve(doc.content.size).marks()).toEqual([]);
    expect(doc.resolve(1).marks()).toEqual([link]);
  });
});
