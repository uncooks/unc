import { describe, expect, it } from "vitest";
import {
  binaryPaths,
  buildPatch,
  patchFilename,
  patchPreamble,
  patchStanza,
  type PatchInputFile,
} from "@/lib/commit-patch";
import { sortCommitsChronologically } from "@/lib/commit-order";
import { getRepoBlobUrl, resolveFileLinkUrl } from "@/lib/repo-blob-url";
import { expandFromRawCode, parseDiff, type HunkData, type TokenNode } from "react-diff-view";
import { tokenizeHunks } from "@/lib/diff-tokenize";

describe("commit-patch", () => {
  /**
   * The `.patch` the commit drawer hands over.
   *
   * The point of every case here is that the result stays applicable: the diff
   * tiers disagree about what a file body contains, and a stanza assembled from
   * the wrong halves produces a file `git apply` rejects rather than an error the
   * UI can show.
   */

  const RUNTIME_BODY = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,1 +1,1 @@",
    "-old",
    "+new",
    "",
  ].join("\n");

  /** GitHub's `files[].patch` and GitLab's `diffs[].diff` both start here. */
  const PROVIDER_BODY = ["@@ -1,1 +1,1 @@", "-old", "+new", ""].join("\n");

  describe("patchStanza", () => {
    it("passes a runtime body through untouched", () => {
      expect(patchStanza({ path: "src/a.ts", kind: "modified", diff: RUNTIME_BODY })).toBe(
        RUNTIME_BODY,
      );
    });

    it("synthesizes the header a provider body omits", () => {
      expect(patchStanza({ path: "src/a.ts", kind: "modified", diff: PROVIDER_BODY })).toBe(
        [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          PROVIDER_BODY,
        ].join("\n"),
      );
    });

    it("names both sides of a rename", () => {
      const stanza = patchStanza({
        path: "src/new.ts",
        oldPath: "src/old.ts",
        kind: "renamed",
        diff: PROVIDER_BODY,
      });
      expect(stanza).toContain("diff --git a/src/old.ts b/src/new.ts");
      expect(stanza).toContain("--- a/src/old.ts");
      expect(stanza).toContain("+++ b/src/new.ts");
    });

    it("uses /dev/null on the missing side of an add and of a delete", () => {
      expect(patchStanza({ path: "src/new.ts", kind: "added", diff: PROVIDER_BODY })).toContain(
        "--- /dev/null",
      );
      expect(patchStanza({ path: "src/gone.ts", kind: "deleted", diff: PROVIDER_BODY })).toContain(
        "+++ /dev/null",
      );
    });

    it("keeps a body that already carries its ---/+++ pair", () => {
      const body = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-x", "+y", ""].join("\n");
      expect(patchStanza({ path: "src/a.ts", kind: "modified", diff: body })).toBe(
        `diff --git a/src/a.ts b/src/a.ts\n${body}`,
      );
    });

    it("terminates a body that has no trailing newline", () => {
      expect(patchStanza({ path: "a.txt", kind: "modified", diff: "@@ -1 +1 @@\n-x\n+y" })).toMatch(
        /\+y\n$/,
      );
    });

    it("writes nothing for a binary or an empty body", () => {
      expect(patchStanza({ path: "logo.png", kind: "added", diff: "", binary: true })).toBeNull();
      expect(patchStanza({ path: "src/a.ts", kind: "modified", diff: "   \n" })).toBeNull();
    });
  });

  describe("buildPatch", () => {
    const files: PatchInputFile[] = [
      { path: "src/a.ts", kind: "modified", diff: RUNTIME_BODY },
      { path: "logo.png", kind: "added", diff: "", binary: true },
      { path: "src/b.ts", kind: "added", diff: PROVIDER_BODY },
    ];

    it("concatenates stanzas and leaves binaries out of the body", () => {
      const patch = buildPatch({ files });
      expect(patch.startsWith("diff --git a/src/a.ts")).toBe(true);
      expect(patch).toContain("diff --git a/src/b.ts b/src/b.ts");
      expect(patch).not.toContain("logo.png");
      // No blank line injected between stanzas: each already ends in a newline.
      expect(patch).toContain("+new\ndiff --git a/src/b.ts");
    });

    it("comments every preamble line, so the commit message cannot look like a diff", () => {
      const patch = buildPatch({
        preamble: patchPreamble({
          scope: "commit",
          sha: "7094b08c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60",
          branch: "unc/slug-509/coordinator",
          message: "--- not a header",
          base: null,
          head: null,
          binaries: binaryPaths(files),
        }),
        files,
      });
      for (const line of patch.split("\n")) {
        if (line.startsWith("diff --git")) break;
        expect(line.startsWith("#")).toBe(true);
      }
      expect(patch).toContain(
        "# 7094b08c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60 on unc/slug-509/coordinator",
      );
      expect(patch).toContain("# --- not a header");
      expect(patch).toContain("#   logo.png");
    });

    it("is empty when nothing can be written", () => {
      expect(buildPatch({ files: [] })).toBe("");
      expect(
        buildPatch({
          preamble: ["header only"],
          files: [{ path: "logo.png", kind: "added", diff: "", binary: true }],
        }),
      ).toBe("");
    });
  });

  describe("patchPreamble", () => {
    it("states a range for scope task and the branch for uncommitted", () => {
      const task = patchPreamble({
        scope: "task",
        sha: "abc1234",
        branch: "unc/x/coordinator",
        message: "m",
        base: "main",
        head: "unc/x/coordinator",
        binaries: [],
      });
      expect(task[0]).toBe("main…unc/x/coordinator");
      const uncommitted = patchPreamble({
        scope: "uncommitted",
        sha: "abc1234",
        branch: "unc/x/coordinator",
        message: "m",
        base: null,
        head: null,
        binaries: [],
      });
      expect(uncommitted[0]).toBe("uncommitted changes on unc/x/coordinator");
    });
  });

  describe("patchFilename", () => {
    const branch = "unc/slug-509/coordinator";
    it("names a commit by its short sha", () => {
      expect(
        patchFilename({ scope: "commit", sha: "7094b08c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f60", branch }),
      ).toBe("7094b08.patch");
    });
    it("flattens the branch for the two branch-shaped scopes", () => {
      expect(patchFilename({ scope: "task", sha: "", branch })).toBe(
        "unc-slug-509-coordinator-task.patch",
      );
      expect(patchFilename({ scope: "uncommitted", sha: "", branch })).toBe(
        "unc-slug-509-coordinator-uncommitted.patch",
      );
    });
    it("falls back rather than producing a dotfile or an empty name", () => {
      expect(patchFilename({ scope: "task", sha: "", branch: "///" })).toBe("diff-task.patch");
    });
  });
});

describe("commit-order", () => {
  describe("sortCommitsChronologically", () => {
    it("orders commits by when they were made, oldest first", () => {
      const commits = [
        { id: "c", createdAt: new Date("2026-08-07T12:00:00Z") },
        { id: "a", createdAt: new Date("2026-08-07T10:00:00Z") },
        { id: "b", createdAt: new Date("2026-08-07T11:00:00Z") },
      ];
      expect(sortCommitsChronologically(commits).map((commit) => commit.id)).toEqual([
        "a",
        "b",
        "c",
      ]);
    });

    it("uses the artifact id as a deterministic tie-break", () => {
      const createdAt = new Date("2026-08-07T12:00:00Z");
      const commits = [
        { id: "commit-b", createdAt },
        { id: "commit-a", createdAt },
      ];
      expect(sortCommitsChronologically(commits).map((commit) => commit.id)).toEqual([
        "commit-a",
        "commit-b",
      ]);
    });
  });
});

describe("repo-blob-url", () => {
  describe("getRepoBlobUrl", () => {
    describe("GitHub", () => {
      it("constructs a blob URL from a GitHub repo", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://github.com/owner/repo",
            ref: "main",
            path: "src/index.ts",
          }),
        ).toBe("https://github.com/owner/repo/blob/main/src/index.ts");
      });

      it("strips .git suffix", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://github.com/owner/repo.git",
            ref: "main",
            path: "README.md",
          }),
        ).toBe("https://github.com/owner/repo/blob/main/README.md");
      });

      it("encodes path segments with special characters", () => {
        const result = getRepoBlobUrl({
          repoUrl: "https://github.com/owner/repo",
          ref: "main",
          path: "src/my file.ts",
        });
        expect(result).toBe("https://github.com/owner/repo/blob/main/src/my%20file.ts");
      });

      it("opens a remote's browser address at a slash ref", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://github.com/org/another",
            ref: "release/next",
            path: "src/index.ts",
          }),
        ).toBe("https://github.com/org/another/blob/release%2Fnext/src/index.ts");
      });

      it("encodes the ref", () => {
        const result = getRepoBlobUrl({
          repoUrl: "https://github.com/owner/repo",
          ref: "feature/my-branch",
          path: "src/foo.ts",
        });
        expect(result).toBe("https://github.com/owner/repo/blob/feature%2Fmy-branch/src/foo.ts");
      });
    });

    describe("GitLab", () => {
      it("constructs a blob URL for gitlab.com", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://gitlab.com/group/project",
            ref: "main",
            path: "src/index.ts",
          }),
        ).toBe("https://gitlab.com/group/project/-/blob/main/src/index.ts");
      });

      it("strips .git suffix for GitLab", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://gitlab.com/group/project.git",
            ref: "main",
            path: "README.md",
          }),
        ).toBe("https://gitlab.com/group/project/-/blob/main/README.md");
      });

      it("keeps a self-hosted origin's port and encodes a slash ref under nested groups", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://gl.example:8443/group/sub/project",
            ref: "release/next",
            path: "docs/a b.md",
          }),
        ).toBe("https://gl.example:8443/group/sub/project/-/blob/release%2Fnext/docs/a%20b.md");
      });

      it("handles self-hosted GitLab with nested groups", () => {
        expect(
          getRepoBlobUrl({
            repoUrl: "https://git.example.com/group/subgroup/repo",
            ref: "develop",
            path: "lib/utils.ts",
          }),
        ).toBe("https://git.example.com/group/subgroup/repo/-/blob/develop/lib/utils.ts");
      });
    });

    describe("error cases", () => {
      it("returns null for an invalid URL", () => {
        expect(getRepoBlobUrl({ repoUrl: "not-a-url", ref: "main", path: "foo.ts" })).toBeNull();
      });

      it("returns null when repoUrl is empty", () => {
        expect(getRepoBlobUrl({ repoUrl: "", ref: "main", path: "foo.ts" })).toBeNull();
      });

      // The repo-less (collab) case: `projects.repoUrl`/`defaultBranch` are NULL,
      // and the whole client deep-link family forwards them straight here. A
      // `file.ts:12` link in a repo-less thread must be an inert no-op, not a
      // thrown exception in the browser.
      it("returns null when repoUrl or ref is null/undefined (repo-less project)", () => {
        expect(getRepoBlobUrl({ repoUrl: null, ref: "main", path: "foo.ts" })).toBeNull();
        expect(getRepoBlobUrl({ repoUrl: undefined, ref: "main", path: "foo.ts" })).toBeNull();
        expect(
          getRepoBlobUrl({ repoUrl: "https://github.com/o/r", ref: null, path: "foo.ts" }),
        ).toBeNull();
        expect(getRepoBlobUrl({ repoUrl: null, ref: null, path: "foo.ts" })).toBeNull();
      });

      it("returns null when path is empty", () => {
        expect(
          getRepoBlobUrl({ repoUrl: "https://github.com/o/r", ref: "main", path: "" }),
        ).toBeNull();
      });

      it("returns null when pathname has fewer than 2 segments", () => {
        expect(
          getRepoBlobUrl({ repoUrl: "https://github.com/onlyone", ref: "main", path: "foo.ts" }),
        ).toBeNull();
      });
    });
  });

  /**
   * The decision the client deep-link family makes on every repository-file link click. It
   * lives here (rather than inside the React hook) precisely so it is testable:
   * the vitest environment is "node", with no DOM to render the interceptor in.
   */
  describe("resolveFileLinkUrl", () => {
    it("links to the blob on the project's default branch", () => {
      expect(
        resolveFileLinkUrl({
          repoUrl: "https://github.com/owner/repo",
          defaultBranch: "develop",
          path: "src/index.ts",
        }),
      ).toBe("https://github.com/owner/repo/blob/develop/src/index.ts");
    });

    it("falls back to `main` when the default branch has not loaded yet", () => {
      expect(
        resolveFileLinkUrl({
          repoUrl: "https://github.com/owner/repo",
          defaultBranch: undefined,
          path: "src/index.ts",
        }),
      ).toBe("https://github.com/owner/repo/blob/main/src/index.ts");
    });

    it("returns null for a repo-less project — no repo, no blob, no throw", () => {
      // Both columns are NULL for a collab superproject, and the whole forwarding
      // chain hands them straight to this function. The `main` fallback must NOT
      // rescue a missing repoUrl into a bogus link.
      expect(
        resolveFileLinkUrl({ repoUrl: null, defaultBranch: null, path: "src/index.ts" }),
      ).toBeNull();
      expect(
        resolveFileLinkUrl({ repoUrl: undefined, defaultBranch: undefined, path: "src/index.ts" }),
      ).toBeNull();
    });
  });
});

describe("tokenize-hunks", () => {
  /**
   * `tokenizeHunks` against EXPANDED hunks.
   *
   * The bug this guards: react-diff-view's tokens are indexed by line number and
   * padded from line 1, so tokenizing the ORIGINAL patch while rendering an
   * expanded hunk list maps every revealed line above the hunk onto an
   * empty-string token. The reviewer sees correct line numbers and no code —
   * and upward expansion is the common direction.
   */

  /** A 12-line file whose only change is on line 10. */
  const OLD_SOURCE = [
    "const alpha = 1;",
    "const bravo = 2;",
    "const charlie = 3;",
    "const delta = 4;",
    "const echo = 5;",
    "const foxtrot = 6;",
    "const golf = 7;",
    "const hotel = 8;",
    "const india = 9;",
    "const juliet = 10;",
    "const kilo = 11;",
    "const lima = 12;",
  ].join("\n");

  const PATCH = `diff --git a/src/x.ts b/src/x.ts
--- a/src/x.ts
+++ b/src/x.ts
@@ -9,3 +9,3 @@
 const india = 9;
-const juliet = 10;
+const juliet = 999;
 const kilo = 11;
`;

  function baseHunks(): HunkData[] {
    const [file] = parseDiff(PATCH, { nearbySequences: "zip" });
    if (!file) throw new Error("fixture did not parse");
    return file.hunks;
  }

  /** Flatten one tokenized line to its text, the way `CodeCell` renders it. */
  function lineText(nodes: TokenNode[] | undefined): string {
    const walk = (node: TokenNode): string => {
      if (typeof node.value === "string") return node.value;
      return (node.children ?? []).map(walk).join("");
    };
    return (nodes ?? []).map(walk).join("");
  }

  describe("tokenizeHunks", () => {
    it("gives revealed lines above a hunk real tokens, not empty strings", () => {
      // Reveal lines 1..8 — the upward expansion the prototype lost.
      const expanded = expandFromRawCode(baseHunks(), OLD_SOURCE, 1, 9);
      const tokens = tokenizeHunks(expanded, { path: "src/x.ts", oldSource: OLD_SOURCE });
      expect(tokens).not.toBeNull();
      if (!tokens) return;

      // Old-side line 1 is `const alpha = 1;`. Tokens are 0-indexed by line.
      expect(lineText(tokens.old[0])).toContain("alpha");
      expect(lineText(tokens.old[4])).toContain("echo");
      // And the changed line still tokenizes on the new side.
      expect(lineText(tokens.new[9])).toContain("999");
    });

    it("tokenizes without `oldSource` too — the path a truncated diff takes", () => {
      // No old source: the token trees are built from the change list alone, so
      // the hunk's own lines are all that can be highlighted. That is correct for
      // a capped patch, where reconstructing the new document would be wrong.
      const tokens = tokenizeHunks(baseHunks(), { path: "src/x.ts", oldSource: null });
      expect(tokens).not.toBeNull();
      expect(tokens?.old.length).toBeGreaterThan(0);
    });

    it("returns null for an empty hunk list rather than throwing", () => {
      expect(tokenizeHunks([], { path: "src/x.ts", oldSource: OLD_SOURCE })).toBeNull();
    });

    it("does not throw on a file with no known language", () => {
      const [file] = parseDiff(
        "diff --git a/notes b/notes\n--- a/notes\n+++ b/notes\n@@ -1 +1 @@\n-a\n+b\n",
        { nearbySequences: "zip" },
      );
      expect(file).toBeDefined();
      if (!file) return;
      expect(() => tokenizeHunks(file.hunks, { path: "notes", oldSource: null })).not.toThrow();
    });
  });
});
