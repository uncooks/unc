import { afterEach, describe, expect, it, vi } from "vitest";
import { chunkContent, chunkMemories } from "@/server/engine/memory/embedding/chunk";
import { embeddingConfig } from "@/server/engine/memory/embedding/config";
import { type MemorySettings } from "@/server/db/json-types";
import {
  defaultMemorySettings,
  memoryIndexGenerationMatchesSettings,
  memoryWriteSettingsDigest,
  memoryWriteSettingsSnapshot,
} from "@/server/engine/memory/embedding/settings";

describe("embedding-chunk", () => {
  const cfg = embeddingConfig.chunk;

  describe("Markdown parsing", () => {
    const chunkTexts = (content: string) =>
      chunkContent(content, { ...cfg, minWords: 1, targetChunkChars: 1 }).map(
        (chunk) => chunk.text,
      );
    it("drops heading nodes", () => {
      const blocks = chunkTexts("# A Heading\n\nA paragraph body with several words here.");
      expect(blocks).toEqual(["A paragraph body with several words here."]);
    });

    it("splits lists into one block per item", () => {
      const blocks = chunkTexts("- first item here\n- second item here\n- third item here");
      expect(blocks).toEqual(["first item here", "second item here", "third item here"]);
    });

    it("keeps link labels and drops URLs", () => {
      const blocks = chunkTexts("See [the auth guard](https://example.com/auth) for details.");
      expect(blocks).toEqual(["See the auth guard for details."]);
    });

    it("keeps inline + fenced code content and collapses whitespace", () => {
      const blocks = chunkTexts("Run `pnpm   test`\n\n```\ncode block stays\n```");
      expect(blocks).toEqual(["Run pnpm test", "code block stays"]);
    });
  });

  describe("chunkContent", () => {
    it("packs contiguous list items toward the target instead of one-per-item", () => {
      // Six short items, each well under minWords on its own, all in one section.
      const content = Array.from(
        { length: 6 },
        (_, i) => `- list item number ${String(i)} here with a few words`,
      ).join("\n");
      const chunks = chunkContent(content, { ...cfg, targetChunkChars: 120 });
      // Packed into a handful of chunks, not six separate fragments.
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.length).toBeLessThan(6);
      // No chunk exceeds the target by more than one trailing item's worth.
      for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(120 + 60);
    });

    it("keeps a list lead-in attached to the items it introduces", () => {
      const content =
        "Helper modules to seed entities:\n\n- account fixture builder\n- project fixture builder";
      const [first] = chunkContent(content, cfg);
      expect(first?.text).toContain("Helper modules to seed entities");
      expect(first?.text).toContain("account fixture builder");
    });

    it("starts a new chunk at a heading (section boundary)", () => {
      const content =
        "## Alpha\n\nAlpha body sentence with several meaningful words.\n\n## Beta\n\nBeta body sentence with several meaningful words.";
      const texts = chunkContent(content, cfg).map((c) => c.text);
      expect(texts).toEqual([
        "Alpha body sentence with several meaningful words.",
        "Beta body sentence with several meaningful words.",
      ]);
    });

    it("drops a pack only when the whole pack is below minWords", () => {
      // A lone tiny block in its own section has nothing to pack with -> dropped.
      const content =
        "# H\n\nToo short.\n\n# H2\n\nAnother distinct line with enough words to count.";
      expect(chunkContent(content, cfg).map((c) => c.text)).toEqual([
        "Another distinct line with enough words to count.",
      ]);
    });

    it("splits a block over maxChunkChars on whitespace, never truncating", () => {
      const longBlock = Array.from({ length: 400 }, (_, i) => `word${String(i)}`).join(" ");
      // minWords: 1 isolates the split guard from the small-fragment filter.
      const pieces = chunkContent(longBlock, { ...cfg, minWords: 1, maxChunkChars: 100 }).map(
        (c) => c.text,
      );
      expect(pieces.length).toBeGreaterThan(1);
      for (const p of pieces) expect(p.length).toBeLessThanOrEqual(100);
      // No content lost: rejoining the pieces reproduces the original block.
      expect(pieces.join(" ")).toBe(longBlock);
    });

    it("hard-slices a single word longer than maxChunkChars", () => {
      // 250 chars, no whitespace; the 26-char cycle makes each 100-char slice
      // distinct so within-memory dedup doesn't collapse them.
      const word = Array.from({ length: 250 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
        "",
      );
      const pieces = chunkContent(`${word} and more words here please`, {
        ...cfg,
        minWords: 1,
        maxChunkChars: 100,
      }).map((c) => c.text);
      // The guarantee: nothing exceeds the cap (no silent tokenizer truncation),
      // and the oversized word is sliced into full-width fragments.
      expect(pieces.every((p) => p.length <= 100)).toBe(true);
      expect(pieces.filter((p) => p.length === 100).length).toBeGreaterThanOrEqual(2);
    });

    it("drops markdown tables (GFM delimiter row leaks through CommonMark)", () => {
      const content = [
        "A normal paragraph with several words to keep around.",
        "| Column | Type | Notes |\n|---|---|---|\n| id | text | primary key here |",
      ].join("\n\n");
      const texts = chunkContent(content, cfg).map((c) => c.text);
      expect(texts).toEqual(["A normal paragraph with several words to keep around."]);
      expect(texts.some((t) => t.includes("|"))).toBe(false);
    });

    it("attaches a colon lead-in to the following code block as context", () => {
      const content = [
        "Trigger condition (checked every 200 ms tick):",
        "```\nif (idle) fire();\n```",
        "This is a real sentence body with plenty of meaningful words here.",
      ].join("\n\n");
      const texts = chunkContent(content, cfg).map((c) => c.text);
      // The lead-in is retained, fused with the code it introduces (not dropped),
      // and the standalone sentence remains its own chunk.
      expect(
        texts.some((t) => t.includes("Trigger condition") && t.includes("if (idle) fire()")),
      ).toBe(true);
      expect(texts).toContain("This is a real sentence body with plenty of meaningful words here.");
    });

    it("strips file paths from surviving chunk text", () => {
      const content =
        "The bearer token handler lives in app/src/server/mcp/handler.ts and reads the header.";
      const [chunk] = chunkContent(content, cfg);
      expect(chunk?.text).toBeDefined();
      expect(chunk?.text).not.toContain("app/src/server/mcp/handler.ts");
      expect(chunk?.text).toContain("bearer token handler");
    });

    it("keeps ordinary prose with slashes (not file paths)", () => {
      const content = "The client/server split uses TCP/IP and/or a local socket here.";
      const [chunk] = chunkContent(content, cfg);
      expect(chunk?.text).toBe("The client/server split uses TCP/IP and/or a local socket here.");
    });

    it("drops a chunk that is just a file path plus a short label", () => {
      const content = "Factory: app/src/lib/milkdown-mention.ts";
      expect(chunkContent(content, cfg)).toEqual([]);
    });

    it("strips blacklisted tokens from chunk text and drops blacklist-only chunks", () => {
      const blCfg = { ...cfg, minWords: 3, blacklist: ["const", "async", "export"] };
      // Surviving chunk: blacklist words removed, real words remain.
      const kept = chunkContent("export const mentionFactory builds the slash bridge", blCfg);
      expect(kept[0]?.text).toBe("mentionFactory builds the slash bridge");
      // Blacklist-only fragment drops below minWords.
      expect(chunkContent("export const async await", blCfg)).toEqual([]);
    });

    it("records a contiguous source char span covering every packed unit", () => {
      const content =
        "First paragraph with several words here.\n\n- list item number one with words\n- list item number two with words";
      const chunks = chunkContent(content, cfg);
      // The paragraph + both short items pack into one chunk (all under target).
      expect(chunks.length).toBe(1);
      const [c] = chunks;
      expect(c?.charStart).toBeGreaterThanOrEqual(0);
      expect(c?.charEnd).toBeLessThanOrEqual(content.length);
      // Span is contiguous and covers the first packed unit through the last.
      const region = content.slice(c?.charStart, c?.charEnd);
      expect(region).toContain("First paragraph");
      expect(region).toContain("list item number two");
    });
  });

  describe("chunkMemories", () => {
    it("skips configured kinds and indexes chunkIndex per memory", () => {
      const out = chunkMemories(
        [
          {
            memoryId: "m1",
            content:
              "## A\n\nAlpha line with enough words to keep.\n\n## B\n\nBeta line also with several words.",
            kindName: "entity",
          },
          {
            memoryId: "u1",
            content: "This unc guidance line has plenty of words.",
            kindName: "unc",
          },
        ],
        cfg,
      );
      expect(out.map((c) => c.memoryId)).toEqual(["m1", "m1"]);
      expect(out.map((c) => c.chunkIndex)).toEqual([0, 1]);
      expect(out.every((c) => c.kind === "entity")).toBe(true);
    });
  });
});

describe("embedding-settings", () => {
  function copySettings(): MemorySettings {
    return structuredClone(defaultMemorySettings());
  }

  describe("memory write settings snapshot", () => {
    it("is versioned and contains every index and write-suggestion setting", () => {
      const settings = copySettings();

      expect(memoryWriteSettingsSnapshot(settings)).toEqual({
        version: 1,
        related: {
          threshold: settings.related.threshold,
          maxSuggestions: settings.related.maxSuggestions,
          ranker: settings.related.ranker,
        },
        concepts: {
          knnK: settings.concepts.knnK,
          edgeMin: settings.concepts.edgeMin,
        },
        chunk: {
          minWords: settings.chunk.minWords,
          skipKinds: [...settings.chunk.skipKinds].sort(),
          blacklist: [
            ...new Set(settings.chunk.blacklist.map((word) => word.toLowerCase())),
          ].sort(),
        },
        embed: { model: settings.embed.model },
      });
    });

    it("normalizes settings whose list representation has the same meaning", () => {
      const baseline = copySettings();
      baseline.chunk.skipKinds = ["unc", "entity"];
      baseline.chunk.blacklist = ["Await", "const"];
      const equivalent = copySettings();
      equivalent.chunk.skipKinds = ["entity", "unc", "entity"];
      equivalent.chunk.blacklist = ["CONST", "await", "const"];

      expect(memoryWriteSettingsDigest(equivalent)).toBe(memoryWriteSettingsDigest(baseline));
    });

    it("rejects a recorded index generation from another model or chunk configuration", () => {
      const settings = copySettings();
      settings.indexedWith = {
        minWords: settings.chunk.minWords,
        skipKinds: [...settings.chunk.skipKinds].reverse(),
        blacklist: settings.chunk.blacklist.map((word) => word.toUpperCase()).reverse(),
        model: settings.embed.model,
      };
      expect(memoryIndexGenerationMatchesSettings(settings)).toBe(true);

      settings.indexedWith.model = "other-model";
      expect(memoryIndexGenerationMatchesSettings(settings)).toBe(false);
    });

    it.each([
      [
        "related.threshold",
        (settings: MemorySettings) => {
          settings.related.threshold += 0.01;
        },
      ],
      [
        "related.maxSuggestions",
        (settings: MemorySettings) => {
          settings.related.maxSuggestions += 1;
        },
      ],
      [
        "related.ranker",
        (settings: MemorySettings) => {
          settings.related.ranker = settings.related.ranker === "cosine" ? "pagerank" : "cosine";
        },
      ],
      [
        "concepts.knnK",
        (settings: MemorySettings) => {
          settings.concepts.knnK += 1;
        },
      ],
      [
        "concepts.edgeMin",
        (settings: MemorySettings) => {
          settings.concepts.edgeMin += 0.01;
        },
      ],
      [
        "chunk.minWords",
        (settings: MemorySettings) => {
          settings.chunk.minWords += 1;
        },
      ],
      [
        "chunk.skipKinds",
        (settings: MemorySettings) => {
          settings.chunk.skipKinds.push("entity");
        },
      ],
      [
        "chunk.blacklist",
        (settings: MemorySettings) => {
          settings.chunk.blacklist.push("new-token");
        },
      ],
      [
        "embed.model",
        (settings: MemorySettings) => {
          settings.embed.model = "other-model";
        },
      ],
    ])("changes when %s changes", (_name, mutate) => {
      const baseline = copySettings();
      const changed = copySettings();
      mutate(changed);

      expect(memoryWriteSettingsDigest(changed)).not.toBe(memoryWriteSettingsDigest(baseline));
    });

    it.each([
      [
        "concepts.resolution",
        (settings: MemorySettings) => {
          settings.concepts.resolution += 1;
        },
      ],
      [
        "concepts.seed",
        (settings: MemorySettings) => {
          settings.concepts.seed += 1;
        },
      ],
      [
        "indexedWith",
        (settings: MemorySettings) => {
          settings.indexedWith = {
            minWords: 99,
            skipKinds: ["other"],
            blacklist: ["other"],
            model: "other-model",
          };
        },
      ],
      [
        "search_resolvedEpsilon",
        (settings: MemorySettings) => {
          settings.search_resolvedEpsilon = 0.4;
        },
      ],
      [
        "search_maxResults",
        (settings: MemorySettings) => {
          settings.search_maxResults += 1;
        },
      ],
      [
        "search_floorPercentile",
        (settings: MemorySettings) => {
          settings.search_floorPercentile += 1;
        },
      ],
      [
        "search_resolvedFloor",
        (settings: MemorySettings) => {
          settings.search_resolvedFloor = 0.5;
        },
      ],
      [
        "search_mode",
        (settings: MemorySettings) => {
          settings.search_mode = "lexical";
        },
      ],
      [
        "search_rrfWeights",
        (settings: MemorySettings) => {
          settings.search_rrfWeights.title += 1;
        },
      ],
      [
        "search_rrfK",
        (settings: MemorySettings) => {
          settings.search_rrfK += 1;
        },
      ],
      [
        "search_resolvedRrfFloor",
        (settings: MemorySettings) => {
          settings.search_resolvedRrfFloor = 0.5;
        },
      ],
    ])("ignores unrelated %s changes", (_name, mutate) => {
      const baseline = copySettings();
      const changed = copySettings();
      mutate(changed);

      expect(memoryWriteSettingsDigest(changed)).toBe(memoryWriteSettingsDigest(baseline));
    });
  });
});

const transformers = vi.hoisted(() => ({
  env: { cacheDir: "", fetch: globalThis.fetch },
  pipeline: vi.fn(),
}));
vi.mock("@huggingface/transformers", () => transformers);

describe("embedding model HTTP deadline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries a failed load and bounds downloads while preserving caller cancellation", async () => {
    const { embed, resetExtractor, EMBED_MODEL_DOWNLOAD_TIMEOUT_MS } =
      await import("@/server/engine/memory/embedding/embed");
    resetExtractor();
    const extractor = vi.fn().mockResolvedValue({ tolist: () => [[1, 0]] });
    transformers.pipeline
      .mockRejectedValueOnce(new Error("model download failed"))
      .mockResolvedValueOnce(extractor);
    await expect(embed(["hello"])).rejects.toThrow("model download failed");
    await expect(embed(["hello"])).resolves.toEqual([[1, 0]]);
    expect(transformers.pipeline).toHaveBeenCalledTimes(2);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const caller = new AbortController();
    let requestSignal: AbortSignal | null | undefined;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      requestSignal = init?.signal;
      return Promise.resolve(new Response("model"));
    });
    const response = await transformers.env.fetch("https://example.com/model", {
      signal: caller.signal,
    });
    expect(timeout).toHaveBeenCalledWith(EMBED_MODEL_DOWNLOAD_TIMEOUT_MS);
    expect(requestSignal?.aborted).toBe(false);
    // The deadline is active after headers, including while the model body is consumed.
    deadline.abort();
    expect(requestSignal?.aborted).toBe(true);
    expect(await response.text()).toBe("model");
    timeout.mockReturnValue(new AbortController().signal);
    await transformers.env.fetch("https://example.com/model", { signal: caller.signal });
    expect(requestSignal?.aborted).toBe(false);
    caller.abort();
    expect(requestSignal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    resetExtractor();
  });
});
