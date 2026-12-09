import { describe, expect, it } from "vitest";
import { parseReferences } from "@/server/engine/memory/references";

describe("parseReferences", () => {
  it("parses a bare reference", () => {
    const refs = parseReferences("See memory://42 for details.");
    expect(refs).toEqual([{ position: 4, label: null, toSeq: 42 }]);
  });

  it("parses a labeled reference", () => {
    const content = "See [the auth guard](memory://12) for details.";
    const refs = parseReferences(content);
    expect(refs).toEqual([{ position: 4, label: "the auth guard", toSeq: 12 }]);
  });

  it("parses mixed bare and labeled references sorted by position", () => {
    const content = "First [intro](memory://1) then memory://2 and [end](memory://3).";
    const refs = parseReferences(content);
    expect(refs).toHaveLength(3);
    const [a, b, c] = refs;
    expect(a?.toSeq).toBe(1);
    expect(a?.label).toBe("intro");
    expect(b?.toSeq).toBe(2);
    expect(b?.label).toBeNull();
    expect(c?.toSeq).toBe(3);
    expect(c?.label).toBe("end");
    expect((a?.position ?? 0) < (b?.position ?? 0)).toBe(true);
    expect((b?.position ?? 0) < (c?.position ?? 0)).toBe(true);
  });

  it("ignores references inside fenced code blocks", () => {
    const content = [
      "Before.",
      "```",
      "memory://99 [fake](memory://100)",
      "```",
      "After memory://5.",
    ].join("\n");
    const refs = parseReferences(content);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.toSeq).toBe(5);
  });

  it("ignores references inside inline backticks", () => {
    const content = "Use `memory://99` as syntax. The real link is memory://7.";
    const refs = parseReferences(content);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.toSeq).toBe(7);
  });

  it("falls back to bare match when label contains unbalanced brackets", () => {
    // The labeled form requires no `]` inside; malformed link text still
    // surfaces the reference via the bare pattern.
    const content = "See [[auth] module](memory://11) here.";
    const refs = parseReferences(content);
    expect(refs.length).toBeGreaterThanOrEqual(1);
    const match = refs.find((r) => r.toSeq === 11);
    expect(match).toBeDefined();
    expect(match?.label).toBeNull();
  });

  it("distinguishes multiple references to the same target", () => {
    const content = "First memory://5 and again memory://5.";
    const refs = parseReferences(content);
    expect(refs).toHaveLength(2);
    expect(refs[0]?.toSeq).toBe(5);
    expect(refs[1]?.toSeq).toBe(5);
    expect(refs[0]?.position).not.toBe(refs[1]?.position);
  });

  it("does not match memory://N inside a URL path", () => {
    const content = "Visit https://host/memory://99 — not a ref.";
    const refs = parseReferences(content);
    expect(refs).toHaveLength(0);
  });

  it("returns empty array for content with no references", () => {
    expect(parseReferences("Plain prose with no refs.")).toEqual([]);
  });

  it("sorts results by position", () => {
    const content = "memory://3 and memory://1 then memory://2";
    const refs = parseReferences(content);
    const seqs = refs.map((r) => r.toSeq);
    // Positions should be ascending, not seqs.
    const positions = refs.map((r) => r.position);
    const sorted = [...positions].sort((a, b) => a - b);
    expect(positions).toEqual(sorted);
    expect(seqs).toEqual([3, 1, 2]);
  });
});
