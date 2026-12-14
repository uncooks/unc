/**
 * Regression test for the refractor v5 / react-diff-view@3.3.3 incompatibility.
 *
 * refractor 5 changed `highlight()` to return a hast `Root` object instead of an
 * array of token nodes. react-diff-view feeds that return value straight into a
 * tree node's `children` and iterates it, so tokenizing any highlighted diff
 * threw `TypeError: Invalid attempt to iterate non-iterable instance`, crashing
 * the right-sidebar Changes/Commits drawers.
 *
 * `parseDiffFiles` adapts refractor's return back to the array react-diff-view
 * expects. These tests run against the repo's actual refractor version: without
 * the adapter the first case throws; with it, tokenization succeeds.
 */

import { describe, expect, it } from "vitest";
import { createPatch } from "diff";
import {
  computeNewLineNumber,
  computeOldLineNumber,
  markEdits,
  tokenize,
  type HunkData,
  type HunkTokens,
  type TokenNode,
} from "react-diff-view";
import { refractor } from "refractor/core";
import {
  diffFileBodyVisibility,
  diffTokenWork,
  languageForPath,
  MAX_EDIT_MARK_CHANGES,
  MAX_EDIT_MARK_CHARS,
  MAX_HIGHLIGHT_CHARS,
  normalizePatchBlob,
  parseDiffFiles,
  parsePatch,
  tokenizeHunks,
  type ParsedDiffFile,
  type UnifiedDiffViewFile,
} from "@/lib/diff-tokenize";
import {
  DiffTokenQueue,
  tokenizeSynchronously,
  tokensForInput,
  type TokenWorkerLike,
  type TokenizeRequest,
  type WorkerReply,
  type WorkerRequest,
} from "@/lib/diff-token-queue";

/** What a view renders for one parsed file: tokens of its own hunk list. */
function tokensOf(parsed: Pick<ParsedDiffFile, "path" | "file"> | undefined) {
  return tokenizeHunks(parsed?.file?.hunks ?? [], { path: parsed?.path ?? "" });
}

describe("parseDiffFiles", () => {
  it("tokenizes a highlighted TypeScript diff without throwing (refractor v5 regression)", () => {
    const files: UnifiedDiffViewFile[] = [
      {
        path: "src/example.ts",
        diff: "@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n",
      },
    ];

    expect(() => parseDiffFiles(files)).not.toThrow();

    const first = parseDiffFiles(files).at(0);
    expect(first?.file).not.toBeNull();
    // Highlighting must produce a usable token tree (the exact crash site).
    const tokens = tokensOf(first);
    expect(tokens).not.toBeNull();
    expect(Array.isArray(tokens?.old)).toBe(true);
    expect(Array.isArray(tokens?.new)).toBe(true);
  });

  it("handles a .js file (language resolves transitively) and a multi-line change block", () => {
    const files: UnifiedDiffViewFile[] = [
      {
        path: "lib/util.js",
        diff: "@@ -1,3 +1,3 @@\n ctx\n-foo bar baz\n+foo BAR baz\n ctx2\n",
      },
    ];
    expect(() => parseDiffFiles(files)).not.toThrow();
    expect(tokensOf(parseDiffFiles(files).at(0))).not.toBeNull();
  });

  it("skips parsing for binary files and unknown-language files render without highlight", () => {
    const files: UnifiedDiffViewFile[] = [
      { path: "image.png", diff: "", binary: true },
      { path: "notes.unknownext", diff: "@@ -1 +1 @@\n-a\n+b\n" },
    ];
    expect(() => parseDiffFiles(files)).not.toThrow();
    const parsed = parseDiffFiles(files);
    // Binary: no parse, so nothing to tokenize.
    expect(parsed.at(0)?.file).toBeNull();
    expect(tokensOf(parsed.at(0))).toBeNull();
    // Unknown language: parsed, but highlighting disabled (tokens still built
    // without a refractor grammar, never throws).
    expect(parsed.at(1)?.file).not.toBeNull();
  });

  it("parses a plan-diff body (jsdiff createPatch sliced from @@) without throwing", () => {
    // Mirrors PlanDiffView: build a patch, then keep only the hunk body so a
    // single clean git header is synthesized by ensureFileHeader.
    const patch = createPatch(
      "plan.md",
      "# Plan\n\n- a\n- b\n",
      "# Plan\n\n- a\n- b changed\n- c\n",
      "",
      "",
      { context: 3 },
    );
    const at = patch.indexOf("@@");
    const body = at === -1 ? "" : patch.slice(at);

    expect(() => parseDiffFiles([{ path: "plan.md", diff: body }])).not.toThrow();
    const first = parseDiffFiles([{ path: "plan.md", diff: body }]).at(0);
    expect(first?.file).not.toBeNull();
    expect(tokensOf(first)).not.toBeNull();
  });

  it("degrades gracefully on a malformed double-header blob (regression: plan diff crash)", () => {
    // The raw createPatch output carries an `Index:`/`---`/`+++` preamble; feeding
    // it straight through used to make ensureFileHeader prepend a second header,
    // and gitdiff-parser threw "Cannot read properties of undefined (reading
    // 'changes')". parseDiffFiles must now swallow that instead of crashing.
    const rawCreatePatch = createPatch(
      "plan.md",
      "# Plan\n\nHello\n",
      "# Plan\n\nWorld\n",
      "",
      "",
      { context: 3 },
    );
    let parsed: ReturnType<typeof parseDiffFiles> = [];
    expect(() => {
      parsed = parseDiffFiles([{ path: "plan.md", diff: rawCreatePatch }]);
    }).not.toThrow();
    expect(parsed.at(0)).toBeDefined();
    expect(parsed.at(0)?.path).toBe("plan.md");
  });
});

/**
 * `parsePatch` reads a whole `.diff` artifact, which is a different problem
 * from `parseDiffFiles`' one-file-at-a-time input. Every case below is a shape
 * `parseDiff` gets wrong on its own: `git format-patch` output throws on its
 * mail preamble, a bare hunk body is read as its own `---`/`+++` header, a
 * deleted file's `newPath` is the literal `/dev/null`, and a `-- ` deletion
 * looks exactly like a format-patch signature.
 */

/**
 * git's signature separator is `--` plus a TRAILING SPACE, and that space is
 * the whole point of these cases: it is what makes the separator collide with
 * a deletion of a source line whose content is `- `. Interpolated rather than
 * typed at the end of a line so no formatter or editor can quietly eat it.
 */
const SEPARATOR = "-- ";

const MULTI_FILE_PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
diff --git a/src/gone.ts b/src/gone.ts
deleted file mode 100644
index 3333333..0000000
--- a/src/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-export const gone = true;
-
`;

const FORMAT_PATCH = `From 9e3a1b2c4d5e6f708192a3b4c5d6e7f809a1b2c3 Mon Sep 17 00:00:00 2001
From: Someone <someone@example.com>
Date: Wed, 17 Sep 2026 10:00:00 +0000
Subject: [PATCH] feat: bump the thing

---
 src/a.ts | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
${SEPARATOR}
2.43.0

`;

const RENAME_WITH_EDITS = `diff --git a/src/old.ts b/src/new.ts
similarity index 80%
rename from src/old.ts
rename to src/new.ts
index 1111111..2222222 100644
--- a/src/old.ts
+++ b/src/new.ts
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
`;

/** A deletion of a line whose content is `- `, followed by one more deletion. */
const PATCH_ENDING_IN_DASH_DASH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,1 @@
 const a = 1;
${SEPARATOR}
-tail
`;

const BARE_HUNK_BODY = "@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n";

describe("normalizePatchBlob", () => {
  it("leaves a plain git diff alone", () => {
    const normalized = normalizePatchBlob(MULTI_FILE_PATCH);
    expect(normalized?.formatPatch).toBe(false);
    expect(normalized?.text).toBe(MULTI_FILE_PATCH);
  });

  it("cuts the format-patch preamble and its trailing signature", () => {
    const normalized = normalizePatchBlob(FORMAT_PATCH);
    expect(normalized?.formatPatch).toBe(true);
    expect(normalized?.text.startsWith("diff --git a/src/a.ts b/src/a.ts")).toBe(true);
    expect(normalized?.text).not.toContain("Subject:");
    expect(normalized?.text).not.toContain("2.43.0");
  });

  it("keeps a `-- ` deletion in an ordinary patch — that is a source line, not a signature", () => {
    const normalized = normalizePatchBlob(PATCH_ENDING_IN_DASH_DASH);
    expect(normalized?.formatPatch).toBe(false);
    expect(normalized?.text).toBe(PATCH_ENDING_IN_DASH_DASH);

    const deleted = parsePatch(PATCH_ENDING_IN_DASH_DASH)
      .at(0)
      ?.file?.hunks.flatMap((h) => h.changes)
      .filter((c) => c.type === "delete")
      .map((c) => c.content);
    expect(deleted).toEqual(["- ", "tail"]);
  });

  it("returns null for a blob with no file header at all", () => {
    expect(normalizePatchBlob(BARE_HUNK_BODY)).toBeNull();
    expect(normalizePatchBlob("just some prose about a diff\n")).toBeNull();
    expect(normalizePatchBlob("")).toBeNull();
  });
});

describe("parsePatch", () => {
  it("parses every file in a multi-file patch and counts its changes", () => {
    const files = parsePatch(MULTI_FILE_PATCH);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "src/gone.ts"]);
    expect(files.map((f) => f.kind)).toEqual(["modified", "deleted"]);
    expect(files.at(0)).toMatchObject({ additions: 1, deletions: 1 });
    expect(files.at(1)).toMatchObject({ additions: 0, deletions: 2 });
    // Highlighting must survive the whole-blob path too (refractor 5 adapter).
    expect(tokensOf(files.at(0))).not.toBeNull();
  });

  it("parses real git format-patch output without a phantom leading file", () => {
    const files = parsePatch(FORMAT_PATCH);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts"]);
    const changes = files.at(0)?.file?.hunks.flatMap((h) => h.changes) ?? [];
    expect(changes.map((c) => c.content)).toEqual(["const a = 1;", "const b = 2;", "const b = 3;"]);
    expect(changes.filter((c) => c.type === "delete")).toHaveLength(1);
  });

  it("keeps the hunks of a rename that also edits content", () => {
    const files = parsePatch(RENAME_WITH_EDITS);
    const renamed = files.at(0);
    expect(renamed).toMatchObject({
      kind: "renamed",
      path: "src/new.ts",
      oldPath: "src/old.ts",
    });
    expect(renamed?.file?.hunks).toHaveLength(1);
    if (!renamed) throw new Error("expected a parsed rename");
    expect(diffFileBodyVisibility(renamed, { renameCopyBody: true })).toBe("hunks");
    // The commit manifest keeps its header-only rename rows.
    expect(diffFileBodyVisibility(renamed, { renameCopyBody: false })).toBe("header-only");
  });

  it("names a deleted file by its old path, so it keeps its language", () => {
    const deleted = parsePatch(MULTI_FILE_PATCH).at(1);
    // `newPath` is the literal "/dev/null" here — `newPath ?? oldPath` would
    // pick the sentinel and lose both the path and the highlighting.
    expect(deleted?.file?.newPath).toBe("/dev/null");
    expect(deleted?.path).toBe("src/gone.ts");
    expect(tokensOf(deleted)).not.toBeNull();
  });

  it("returns [] for a headerless hunk body and for prose", () => {
    expect(parsePatch(BARE_HUNK_BODY)).toEqual([]);
    expect(parsePatch("Some notes, then nothing that looks like a patch.\n")).toEqual([]);
  });

  it("does not throw on a truncated patch", () => {
    const truncated = MULTI_FILE_PATCH.slice(0, MULTI_FILE_PATCH.indexOf("@@ -1,2 +1,2 @@") + 20);
    expect(() => parsePatch(truncated)).not.toThrow();
  });
});

describe("diffFileBodyVisibility", () => {
  const entry = (over: Partial<ParsedDiffFile>): ParsedDiffFile => ({
    path: "src/a.ts",
    file: null,
    ...over,
  });

  it("reports a binary file, an empty add and a dropped no-op", () => {
    expect(diffFileBodyVisibility(entry({ binary: true }), { renameCopyBody: false })).toBe(
      "binary",
    );
    expect(
      diffFileBodyVisibility(entry({ explicitKind: "added" }), { renameCopyBody: false }),
    ).toBe("empty");
    expect(
      diffFileBodyVisibility(entry({ explicitKind: "modified" }), { renameCopyBody: false }),
    ).toBe("none");
  });

  it("shows a pure rename as header-only in both modes", () => {
    expect(
      diffFileBodyVisibility(entry({ explicitKind: "renamed" }), { renameCopyBody: true }),
    ).toBe("header-only");
    expect(
      diffFileBodyVisibility(entry({ explicitKind: "copied" }), { renameCopyBody: false }),
    ).toBe("header-only");
  });
});

/**
 * Shapes the parser is wrong about on its own.
 *
 * `gitdiff-parser` reads paths off the `diff --git` line and treats the
 * `---`/`+++` pair as decoration, so a plain `diff -u` blob comes back with
 * empty paths and, with two files in it, as one file with two hunks and the
 * second file's header lines eaten as changes. It also lets `---`/`+++`
 * overwrite what `copy from`/`copy to` told it, so a copy is indistinguishable
 * from a rename. And a binary stanza has no hunks, so a missed one renders as
 * a file with an empty body or no row at all.
 */

const PROSE_THEN_PATCH = `Here is the patch you asked for:

diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,1 @@
 const a = 1;
${SEPARATOR}
-tail
`;

const PLAIN_UNIFIED_TABS = `--- src/a.ts\t2026-09-17 10:00:00.000000000 +0000
+++ src/a.ts\t2026-09-17 10:01:00.000000000 +0000
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
`;

const PLAIN_UNIFIED_TWO_FILES = `--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,2 +1,2 @@
 const c = 1;
-const d = 2;
+const d = 3;
`;

const PLAIN_UNIFIED_ADD = `--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+const a = 1;
+const b = 2;
`;

const COPY_WITH_EDITS = `diff --git a/src/orig.ts b/src/copy.ts
similarity index 85%
copy from src/orig.ts
copy to src/copy.ts
index 1111111..2222222 100644
--- a/src/orig.ts
+++ b/src/copy.ts
@@ -1,2 +1,2 @@
 const a = 1;
-const b = 2;
+const b = 3;
`;

const BINARY_ADD = `diff --git a/assets/logo.png b/assets/logo.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/assets/logo.png differ
`;

const BINARY_DELTA = `diff --git a/assets/logo.png b/assets/logo.png
index 1111111..2222222 100644
GIT binary patch
delta 12
tcmZ1~V7z5tCl(FA

`;

/** A patch whose subject is itself a patch file. Nothing may split on it. */
const DIFF_OF_A_DIFF = `diff --git a/patches/x.diff b/patches/x.diff
index 1111111..2222222 100644
--- a/patches/x.diff
+++ b/patches/x.diff
@@ -1,4 +1,4 @@
 diff --git a/src/z.ts b/src/z.ts
---- a/src/z.ts
-+++ b/src/z.ts
++++ /dev/null
+--- a/src/z.ts
 @@ -1 +1 @@
`;

describe("parsePatch — shapes a bare parseDiff gets wrong", () => {
  it("drops a prose preamble without touching a `-- ` deletion behind it", () => {
    const normalized = normalizePatchBlob(PROSE_THEN_PATCH);
    // Prose is not a mail wrapper, so no signature strip: this patch's last
    // two lines are real deletions.
    expect(normalized?.formatPatch).toBe(false);
    expect(normalized?.text.startsWith("diff --git ")).toBe(true);

    const file = parsePatch(PROSE_THEN_PATCH).at(0);
    expect(file).toMatchObject({ path: "src/a.ts", additions: 0, deletions: 2 });
    expect(
      file?.file?.hunks
        .flatMap((h) => h.changes)
        .filter((c) => c.type === "delete")
        .map((c) => c.content),
    ).toEqual(["- ", "tail"]);
  });

  it("gives a `diff -u` file its real path instead of /dev/null", () => {
    const files = parsePatch(PLAIN_UNIFIED_TABS);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(files.at(0)).toMatchObject({ kind: "modified", additions: 1, deletions: 1 });
    // The path drives highlighting, so the timestamp must not survive it.
    expect(tokensOf(files.at(0))).not.toBeNull();
  });

  it("keeps two header-only unified files apart", () => {
    const files = parsePatch(PLAIN_UNIFIED_TWO_FILES);
    expect(files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(files.map((f) => f.file?.hunks.length)).toEqual([1, 1]);
    // The second file's `--- a/src/b.ts` must not read as a deleted line.
    const contents = files.flatMap((f) =>
      (f.file?.hunks ?? []).flatMap((h) => h.changes.map((c) => c.content)),
    );
    expect(contents.some((c) => c.includes("src/b.ts"))).toBe(false);
  });

  it("reads /dev/null on the old side of a plain unified diff as an addition", () => {
    const added = parsePatch(PLAIN_UNIFIED_ADD).at(0);
    expect(added).toMatchObject({ path: "src/new.ts", kind: "added", additions: 2, deletions: 0 });
  });

  it("labels a copy a copy, keeps its source path and renders its hunks", () => {
    const copied = parsePatch(COPY_WITH_EDITS).at(0);
    expect(copied).toMatchObject({
      kind: "copied",
      path: "src/copy.ts",
      oldPath: "src/orig.ts",
      additions: 1,
      deletions: 1,
    });
    if (!copied) throw new Error("expected a parsed copy");
    expect(diffFileBodyVisibility(copied, { renameCopyBody: true })).toBe("hunks");
  });

  it("marks both binary stanza shapes binary, so neither loses its row", () => {
    const add = parsePatch(BINARY_ADD).at(0);
    expect(add).toMatchObject({ path: "assets/logo.png", kind: "added", binary: true });
    const delta = parsePatch(BINARY_DELTA).at(0);
    expect(delta).toMatchObject({ path: "assets/logo.png", kind: "modified", binary: true });
    if (!add || !delta) throw new Error("expected both binary stanzas to parse");
    // Without `binary`, an added file with no hunks reads as "empty file" and a
    // modified one as nothing at all.
    expect(diffFileBodyVisibility(add, { renameCopyBody: true })).toBe("binary");
    expect(diffFileBodyVisibility(delta, { renameCopyBody: true })).toBe("binary");
  });

  it("does not split a patch of a patch on the headers inside its hunk", () => {
    const files = parsePatch(DIFF_OF_A_DIFF);
    expect(files.map((f) => f.path)).toEqual(["patches/x.diff"]);
    expect(files.at(0)).toMatchObject({ additions: 2, deletions: 2 });
  });
});

/**
 * `tokenizeHunks` is a linear rebuild of react-diff-view's `tokenize`, whose
 * line normalization copies the whole line list once per syntax token. The
 * rebuild must paint exactly what the library would, so these compare the two
 * outputs node for node on inputs small enough for the library to be quick.
 */
describe("tokenizeHunks", () => {
  const adapter = {
    highlight: (value: string, language: string) => refractor.highlight(value, language).children,
  };
  const hunksOf = (path: string, diff: string): HunkData[] =>
    parseDiffFiles([{ path, diff }]).at(0)?.file?.hunks ?? [];
  const hunksFromSources = (path: string, before: string, after: string): HunkData[] => {
    const patch = createPatch(path, before, after, "", "", { context: 3 });
    return hunksOf(path, patch.slice(patch.indexOf("@@")));
  };
  const library = (hunks: HunkData[], path: string, oldSource?: string) => {
    const language = languageForPath(path);
    return tokenize(hunks, {
      highlight: language !== null,
      refractor: adapter,
      language: language ?? "text",
      ...(oldSource !== undefined ? { oldSource } : {}),
      enhancers: [markEdits(hunks, { type: "block" })],
    });
  };
  const nodesOfType = (tokens: HunkTokens | null, type: string): number => {
    let count = 0;
    const walk = (nodes: TokenNode[]) => {
      for (const node of nodes) {
        if (node.type === type) count++;
        if (node.children) walk(node.children);
      }
    };
    for (const line of [...(tokens?.old ?? []), ...(tokens?.new ?? [])]) walk(line);
    return count;
  };

  const OLD_FILE = Array.from({ length: 60 }, (_, i) =>
    i === 10
      ? "/* a comment that\n   spans lines */"
      : i === 40
        ? "const t = `template\nacross lines`;"
        : `export const value${String(i)} = compute(${String(i)}, "s${String(i)}");`,
  ).join("\n");
  const NEW_FILE = OLD_FILE.replace("compute(5,", "computeFast(5,")
    .replace('"s30"', '"changed"')
    .replace("value50 =", "renamed50 =")
    .concat("\nexport const appended = true;");

  const cases: { name: string; path: string; hunks: () => HunkData[]; oldSource?: string }[] = [
    {
      name: "a modified file with an edited block",
      path: "src/a.ts",
      hunks: () =>
        hunksOf(
          "src/a.ts",
          "@@ -1,5 +1,5 @@\n const a = 1;\n-const b = 2;\n-let c = 'x';\n+const b = 3;\n+let c = 'y';\n /* end\n of */\n",
        ),
    },
    {
      name: "the same file without a grammar",
      path: "notes.unknownext",
      hunks: () =>
        hunksOf("notes.unknownext", "@@ -1,3 +1,3 @@\n ctx\n-foo bar baz\n+foo BAR baz\n ctx2\n"),
    },
    {
      name: "an added file",
      path: "src/new.ts",
      hunks: () => hunksFromSources("src/new.ts", "", NEW_FILE),
    },
    {
      name: "a deleted file",
      path: "src/gone.ts",
      hunks: () => hunksFromSources("src/gone.ts", OLD_FILE, ""),
    },
    {
      name: "a multi-hunk file read against its old source",
      path: "src/multi.ts",
      hunks: () => hunksFromSources("src/multi.ts", OLD_FILE, NEW_FILE),
      oldSource: OLD_FILE,
    },
  ];

  it.each(cases)("matches react-diff-view's tokenize for $name", ({ path, hunks, oldSource }) => {
    const list = hunks();
    expect(list.length).toBeGreaterThan(0);
    expect(tokenizeHunks(list, { path, oldSource })).toEqual(library(list, path, oldSource));
  });

  /** A line's tokens without empty text leaves, which carry no text and render nothing. */
  const withoutEmptyText = (nodes: TokenNode[] | undefined): TokenNode[] =>
    (nodes ?? [])
      .filter((node) => !(node.type === "text" && node.value === ""))
      .map((node) =>
        node.children ? { ...node, children: withoutEmptyText(node.children) } : node,
      );
  /** Every syntax class on a line, e.g. `token`, `comment`. */
  const classesOf = (nodes: TokenNode[] | undefined): string[] => {
    const out: string[] = [];
    for (const node of nodes ?? []) {
      const className = (node as { properties?: { className?: string[] } }).properties?.className;
      if (className) out.push(...className);
      if (node.children) out.push(...classesOf(node.children));
    }
    return out;
  };

  it("highlights each hunk of a multi-hunk file without its old source as if it stood alone", () => {
    const path = "src/multi.ts";
    const list = hunksFromSources(path, OLD_FILE, NEW_FILE);
    expect(list.length).toBeGreaterThan(1);
    const tokens = tokenizeHunks(list, { path });
    for (const hunk of list) {
      const alone = library([hunk], path);
      for (const change of hunk.changes) {
        if (change.type !== "insert") {
          const i = computeOldLineNumber(change) - 1;
          expect(withoutEmptyText(tokens?.old[i])).toEqual(withoutEmptyText(alone.old[i]));
        }
        if (change.type !== "delete") {
          const i = computeNewLineNumber(change) - 1;
          expect(withoutEmptyText(tokens?.new[i])).toEqual(withoutEmptyText(alone.new[i]));
        }
      }
    }
  });

  it("reads the hidden line above a hunk as blank, so Markdown indented code stays code", () => {
    // The hunk starts at the second command: the blank line that opens the
    // indented block is hidden above it.
    const before = [
      "# Setup",
      "",
      ...Array.from({ length: 8 }, (_, i) => `    pnpm run step${String(i)}`),
      "",
    ].join("\n");
    const after = before.replace("step4", "step4 --fast");
    const list = hunksFromSources("README.md", before, after);
    expect(list).toHaveLength(1);
    expect(list[0]?.newStart).toBeGreaterThan(3);
    const tokens = tokenizeHunks(list, { path: "README.md" });
    expect(classesOf(tokens?.new[6])).toContain("code");
    expect(classesOf(tokens?.old[6])).toContain("code");
  });

  it("keeps Markdown context at a run's edges: a table header before a hidden row, a ruler mid-document", () => {
    const filler = Array.from({ length: 12 }, (_, i) => `Paragraph ${String(i)}.`);
    const before = [
      "# Title",
      "",
      "Intro text.",
      "",
      "| Option | Value |",
      "| --- | --- |",
      "| a | 1 |",
      ...filler,
      "---",
      "",
      "## Install",
      "Run the installer.",
      "",
      "---",
      "",
    ].join("\n");
    const after = before
      .replace("Intro text.", "Intro text, edited.")
      .replace("Run the installer.", "Run the installer twice.");
    const list = hunksFromSources("README.md", before, after);
    expect(list).toHaveLength(2);
    // Hunk 1 ends at the table separator (line 6); line 7 is hidden.
    expect(list[0]?.newStart).toBe(1);
    expect(list[0]?.newLines).toBe(6);
    // Hunk 2 opens on the `---` ruler; the lines above it are hidden.
    const install = 7 + filler.length + 3;
    expect(list[1]?.newStart).toBe(install - 2);
    const tokens = tokenizeHunks(list, { path: "README.md" });
    expect(classesOf(tokens?.new[4])).toContain("table-header");
    expect(classesOf(tokens?.new[install - 1])).toContain("title");
    expect(classesOf(tokens?.new[install - 1])).not.toContain("front-matter");
  });

  it("ends a comment a hunk leaves open at the hidden lines below it", () => {
    // Hunk 1 shows lines 1-4: the opener, a visible blank line and a body
    // line. The closing `*/` (line 25) is hidden; hunk 2 edits line 36.
    const before = [
      'import { a } from "./a";',
      "/**",
      "",
      " * Opens above the fold, closes in the hidden lines.",
      ...Array.from({ length: 20 }, (_, i) => ` * detail ${String(i)}`),
      " */",
      ...Array.from({ length: 10 }, (_, i) => `const filler${String(i)} = ${String(i)};`),
      'import { b } from "./b";',
    ]
      .join("\n")
      .concat("\n");
    const after = before
      .replace("import { a }", "import { a, c }")
      .replace("import { b }", "import { b, d }");
    const list = hunksFromSources("src/doc.ts", before, after);
    expect(list).toHaveLength(2);
    const tokens = tokenizeHunks(list, { path: "src/doc.ts" });

    // A visible blank line is part of the run: the body below it stays a comment.
    expect(classesOf(tokens?.new[3])).toContain("comment");
    for (const side of [tokens?.old, tokens?.new]) {
      for (const line of [33, 36]) {
        expect(classesOf(side?.[line - 1])).toContain("keyword");
        expect(classesOf(side?.[line - 1])).not.toContain("comment");
      }
    }
  });

  it("tokenizes an 8000-line added file in linear time", () => {
    const body = Array.from(
      { length: 8000 },
      (_, i) => `+export const value${String(i)} = { a: ${String(i)}, b: "str" };`,
    ).join("\n");
    const hunks = hunksOf("src/big.ts", `@@ -0,0 +1,8000 @@\n${body}\n`);
    const started = performance.now();
    const tokens = tokenizeHunks(hunks, { path: "src/big.ts" });
    // The library takes ~5.6 s on this input.
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(tokens?.new).toHaveLength(8000);
    expect(nodesOfType(tokens, "element")).toBeGreaterThan(0);
  });

  it("drops edit marks past MAX_EDIT_MARK_CHANGES changed lines", () => {
    const pairs = MAX_EDIT_MARK_CHANGES / 2 + 1;
    const removed = Array.from({ length: pairs }, (_, i) => `-let v${String(i)} = 1;`);
    const added = Array.from({ length: pairs }, (_, i) => `+let v${String(i)} = 2;`);
    const hunks = hunksOf(
      "src/many.ts",
      `@@ -1,${String(pairs)} +1,${String(pairs)} @@\n${[...removed, ...added].join("\n")}\n`,
    );
    expect(nodesOfType(tokenizeHunks(hunks, { path: "src/many.ts" }), "edit")).toBe(0);
    // Under the gate the same shape is marked.
    const small = hunksOf("src/few.ts", "@@ -1 +1 @@\n-let v = 1;\n+let v = 2;\n");
    expect(nodesOfType(tokenizeHunks(small, { path: "src/few.ts" }), "edit")).toBeGreaterThan(0);
  });

  it("drops edit marks for a long single-line replacement and stays fast", () => {
    const line = (v: number) =>
      Array.from({ length: 10_000 }, (_, i) => `v${String(i)}=${String(v)};`)
        .join("")
        .slice(0, 100_000);
    const hunks = hunksOf("dist/bundle.js", `@@ -1 +1 @@\n-${line(1)}\n+${line(2)}\n`);
    expect(diffTokenWork(hunks).changedChars).toBeGreaterThan(MAX_EDIT_MARK_CHARS);
    const started = performance.now();
    const tokens = tokenizeHunks(hunks, { path: "dist/bundle.js" });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(nodesOfType(tokens, "edit")).toBe(0);
  });

  it("renders plain text only past MAX_HIGHLIGHT_CHARS", () => {
    const lines = Math.ceil(MAX_HIGHLIGHT_CHARS / 100) + 10;
    const body = Array.from(
      { length: lines },
      (_, i) => `+const v${String(i)} = "${"x".repeat(120)}";`,
    );
    const hunks = hunksOf("src/huge.ts", `@@ -0,0 +1,${String(lines)} @@\n${body.join("\n")}\n`);
    const tokens = tokenizeHunks(hunks, { path: "src/huge.ts" });
    expect(tokens?.new).toHaveLength(lines);
    expect(nodesOfType(tokens, "element")).toBe(0);
    expect(nodesOfType(tokens, "edit")).toBe(0);
    expect(tokens?.new.at(0)).toEqual([
      { type: "text", value: `const v0 = "${"x".repeat(120)}";` },
    ]);

    // The budget counts the hidden lines above a hunk too: a one-line edit at
    // line 600001 spans 1.2M line breaks across its two sides.
    const deep = hunksOf(
      "src/deep.ts",
      "@@ -600001,1 +600001,1 @@\n-const a = 1;\n+const a = 2;\n",
    );
    const deepTokens = tokenizeHunks(deep, { path: "src/deep.ts" });
    expect(deepTokens?.new).toHaveLength(600_001);
    expect(nodesOfType(deepTokens, "element")).toBe(0);
    expect(nodesOfType(deepTokens, "edit")).toBe(0);
    expect(deepTokens?.new.at(600_000)).toEqual([{ type: "text", value: "const a = 2;" }]);
  });
});

/**
 * The worker path: which jobs reach the worker, and which answers reach the
 * screen. A fake worker records what it was sent and replies on command, so a
 * delayed, stale or failed reply can be staged exactly.
 */
describe("DiffTokenQueue", () => {
  class FakeWorker implements TokenWorkerLike {
    sent: WorkerRequest[] = [];
    onmessage: ((event: MessageEvent<WorkerReply>) => void) | null = null;
    onerror: ((event: ErrorEvent) => void) | null = null;
    postMessage(message: WorkerRequest) {
      this.sent.push(message);
    }
    reply(id: number, tokens: HunkTokens | null) {
      this.onmessage?.({ data: { id, tokens } } as MessageEvent<WorkerReply>);
    }
    fail() {
      this.onerror?.({} as ErrorEvent);
    }
  }
  const TOKENS: HunkTokens = { old: [], new: [[{ type: "text", value: "x" }]] };
  const request = (path: string): TokenizeRequest => ({ hunks: [], path, oldSource: null });

  it("resolves nothing until the worker answers, then delivers that answer", () => {
    const worker = new FakeWorker();
    const queue = new DiffTokenQueue(worker);
    const got: (HunkTokens | null)[] = [];
    queue.enqueue(request("a.ts"), (t) => got.push(t));
    expect(got).toEqual([]);
    worker.reply(worker.sent[0]?.id ?? -1, TOKENS);
    expect(got).toEqual([TOKENS]);
  });

  it("sends one job at a time, oldest first", () => {
    const worker = new FakeWorker();
    const queue = new DiffTokenQueue(worker);
    queue.enqueue(request("a.ts"), () => undefined);
    queue.enqueue(request("b.ts"), () => undefined);
    expect(worker.sent.map((m) => m.request.path)).toEqual(["a.ts"]);
    worker.reply(worker.sent[0]?.id ?? -1, TOKENS);
    expect(worker.sent.map((m) => m.request.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("never sends a job cancelled while it waited", () => {
    const worker = new FakeWorker();
    const queue = new DiffTokenQueue(worker);
    queue.enqueue(request("a.ts"), () => undefined);
    const cancelB = queue.enqueue(request("b.ts"), () => undefined);
    queue.enqueue(request("c.ts"), () => undefined);
    cancelB();
    worker.reply(worker.sent[0]?.id ?? -1, TOKENS);
    expect(worker.sent.map((m) => m.request.path)).toEqual(["a.ts", "c.ts"]);
  });

  it("drops the answer to a job cancelled in flight, and any straggler reply", () => {
    const worker = new FakeWorker();
    const queue = new DiffTokenQueue(worker);
    const got: string[] = [];
    const cancelA = queue.enqueue(request("a.ts"), () => got.push("a"));
    queue.enqueue(request("b.ts"), () => got.push("b"));
    cancelA();
    const [a] = worker.sent;
    worker.reply(a?.id ?? -1, TOKENS);
    expect(got).toEqual([]);
    // A second reply for `a` while `b` is in flight is not `b`'s answer.
    worker.reply(a?.id ?? -1, TOKENS);
    expect(got).toEqual([]);
    worker.reply(worker.sent[1]?.id ?? -1, TOKENS);
    expect(got).toEqual(["b"]);
  });

  it("answers the job in hand with null on a worker error and moves on", () => {
    const worker = new FakeWorker();
    const queue = new DiffTokenQueue(worker);
    const got: (HunkTokens | null)[] = [];
    queue.enqueue(request("a.ts"), (t) => got.push(t));
    queue.enqueue(request("b.ts"), (t) => got.push(t));
    worker.fail();
    expect(got).toEqual([null]);
    expect(worker.sent.map((m) => m.request.path)).toEqual(["a.ts", "b.ts"]);
    worker.reply(worker.sent[1]?.id ?? -1, TOKENS);
    expect(got).toEqual([null, TOKENS]);
  });
});

describe("tokensForInput", () => {
  const hunks: HunkData[] = [];
  const held = { hunks, path: "a.ts", oldSource: null, tokens: { old: [], new: [] } };

  it("returns tokens only for the exact input they were computed from", () => {
    expect(tokensForInput(held, { hunks, path: "a.ts", oldSource: null })).toBe(held.tokens);
    expect(tokensForInput(held, { hunks: [], path: "a.ts", oldSource: null })).toBeNull();
    expect(tokensForInput(held, { hunks, path: "b.ts", oldSource: null })).toBeNull();
    expect(tokensForInput(held, { hunks, path: "a.ts", oldSource: "old" })).toBeNull();
    expect(tokensForInput(null, { hunks, path: "a.ts", oldSource: null })).toBeNull();
  });
});

describe("tokenizeSynchronously", () => {
  const hunksOf = (path: string, diff: string): HunkData[] =>
    parseDiffFiles([{ path, diff }]).at(0)?.file?.hunks ?? [];

  it("keeps small diffs in render and sends big, long-line and whole-file ones to the worker", () => {
    const small = hunksOf(
      "src/a.ts",
      `@@ -1,20 +1,20 @@\n${Array.from({ length: 20 }, (_, i) => `-let a${String(i)} = 1;\n+let a${String(i)} = 2;`).join("\n")}\n`,
    );
    expect(tokenizeSynchronously(diffTokenWork(small), null)).toBe(true);
    expect(tokenizeSynchronously(diffTokenWork(small, "old file"), "old file")).toBe(false);

    const added = hunksOf(
      "src/big.ts",
      `@@ -0,0 +1,8000 @@\n${Array.from({ length: 8000 }, (_, i) => `+const v${String(i)} = 1;`).join("\n")}\n`,
    );
    expect(tokenizeSynchronously(diffTokenWork(added), null)).toBe(false);

    const long = "x".repeat(100_000);
    const minified = hunksOf("dist/bundle.js", `@@ -1 +1 @@\n-${long}1\n+${long}2\n`);
    expect(diffTokenWork(minified).changedLines).toBe(2);
    expect(tokenizeSynchronously(diffTokenWork(minified), null)).toBe(false);
  });

  it("counts the padding rows above a small hunk deep in a long file", () => {
    const edit = (at: number) =>
      hunksOf(
        "src/data.ts",
        `@@ -${String(at)},3 +${String(at)},3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n const c = 4;\n`,
      );
    const near = diffTokenWork(edit(100));
    expect(near.rows).toBe(204);
    expect(tokenizeSynchronously(near, null)).toBe(true);

    const deep = diffTokenWork(edit(500_000));
    expect(deep.changedLines).toBe(2);
    expect(deep.rows).toBe(1_000_004);
    expect(tokenizeSynchronously(deep, null)).toBe(false);

    const oldSource = "a\nb\nc";
    expect(diffTokenWork(edit(1), oldSource).rows).toBe(6);
  });
});
