import { Schema } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { type EditorView } from "@milkdown/kit/prose/view";
import { SlashProvider } from "@milkdown/kit/plugin/slash";
import { describe, expect, it, vi } from "vitest";
import { mentionTextRange } from "@/lib/milkdown-mention";
import { MentionBridge } from "@/components/mention-popover";
import {
  buildMentionSections,
  buildAtMentionSections,
  buildReferenceSections,
  filterAgents,
  filterRoles,
  flattenMentionSections,
  type MentionDocument,
  MentionSectionList,
  type MentionTask,
  type MentionWireframe,
} from "@/components/mention-rows";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

describe("mention-controller", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*", toDOM: () => ["p", 0] },
      text: {},
    },
  });

  function stateWith(text: string): EditorState {
    const doc = schema.node("doc", null, [
      schema.node("paragraph", null, text ? [schema.text(text)] : []),
    ]);
    const state = EditorState.create({ schema, doc });
    return state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, doc.content.size - 1)),
    );
  }

  function viewOf(state: EditorState, editable = true): EditorView {
    return { state, editable } as EditorView;
  }

  function providerSpy(): SlashProvider {
    const provider = Object.create(SlashProvider.prototype) as SlashProvider;
    provider.update = vi.fn();
    return provider;
  }

  describe("MentionBridge", () => {
    it("replays an editor update that arrived before the popover effects mounted", () => {
      const bridge = new MentionBridge();
      const view = viewOf(stateWith("@"));
      bridge.update(view, stateWith(""));

      const provider = providerSpy();
      const onViewUpdate = vi.fn();
      bridge.setProvider(provider);
      bridge.setViewHandler(onViewUpdate);

      expect(provider.update).toHaveBeenCalledOnce();
      expect(provider.update).toHaveBeenCalledWith(view);
      expect(onViewUpdate).toHaveBeenCalledOnce();
      expect(onViewUpdate).toHaveBeenCalledWith(view);
    });

    it("keeps a no-op view update from replacing the pending keystroke update", () => {
      // SlashProvider.update debounces and keeps only the last call's arguments.
      // A setProps or meta-only update after the `@` keystroke must not reach it,
      // or the deferred run sees an unchanged state and never shows the popover.
      const bridge = new MentionBridge();
      const provider = providerSpy();
      const onViewUpdate = vi.fn();
      bridge.setProvider(provider);
      bridge.setViewHandler(onViewUpdate);

      const typed = stateWith("@");
      const view = viewOf(typed);
      bridge.update(view, stateWith(""));
      bridge.update(view, typed);

      expect(provider.update).toHaveBeenCalledOnce();
      expect(provider.update).toHaveBeenCalledWith(view, expect.anything());
      expect(onViewUpdate).toHaveBeenCalledTimes(2);

      // A read-only view still reaches the provider, so it can hide.
      const readOnly = viewOf(typed, false);
      bridge.update(readOnly, typed);
      expect(provider.update).toHaveBeenCalledTimes(2);
      expect(provider.update).toHaveBeenLastCalledWith(readOnly, typed);
    });
  });

  describe("mentionTextRange", () => {
    it("returns null for empty string", () => {
      const result = mentionTextRange("".slice(0, 0))?.query ?? null;
      expect(result).toBeNull();
    });

    it("returns null when no @ before pos", () => {
      const result = mentionTextRange("hello world".slice(0, 11))?.query ?? null;
      expect(result).toBeNull();
    });

    it("returns empty string when cursor right after @", () => {
      const result = mentionTextRange("@".slice(0, 1))?.query ?? null;
      expect(result).toBe("");
    });

    it("returns query after @ at end of string", () => {
      const result = mentionTextRange("@foo".slice(0, 4))?.query ?? null;
      expect(result).toBe("foo");
    });

    it("returns query after @ in middle of string", () => {
      const result = mentionTextRange("hello @foo".slice(0, 10))?.query ?? null;
      expect(result).toBe("foo");
    });

    it("returns null when there is space after @", () => {
      const result = mentionTextRange("@ foo".slice(0, 5))?.query ?? null;
      expect(result).toBeNull();
    });

    it("uses last @ before pos when multiple @ present", () => {
      const result = mentionTextRange("@foo bar @ba".slice(0, 12))?.query ?? null;
      expect(result).toBe("ba");
    });

    it("returns partial query when cursor is mid-query", () => {
      const result = mentionTextRange("@foo".slice(0, 2))?.query ?? null;
      expect(result).toBe("f");
    });

    it("returns query when @ is in middle of text with text after", () => {
      const result = mentionTextRange("text @foo text".slice(0, 9))?.query ?? null;
      expect(result).toBe("foo");
    });

    it("returns null when cursor is before @", () => {
      const result = mentionTextRange("text @foo text".slice(0, 4))?.query ?? null;
      expect(result).toBeNull();
    });
  });
});

describe("mention-popover", () => {
  /**
   * Unit tests for the pure filtering helpers behind both mention popovers.
   *
   * NOTE: Full rendering and editor-insertion tests are intentionally omitted
   * here. The Vitest environment is configured as "node" (no jsdom / DOM), and
   * the Milkdown editor requires a real DOM + ProseMirror context. Those
   * integration paths are covered by the Playwright e2e suite. The tests below
   * focus entirely on the deterministic, side-effect-free filtering functions
   * that can run in a pure-Node environment.
   */

  const ROLES = [
    { id: "r1", name: "Coordinator" },
    { id: "r2", name: "Backend Dev" },
    { id: "r3", name: "Frontend Dev" },
    { id: "r4", name: "QA Engineer" },
    { id: "r5", name: "DevOps" },
  ];

  const FILES = [
    { path: "src/index.ts", type: "blob" },
    { path: "src/utils.ts", type: "blob" },
    { path: "tests/setup.ts", type: "blob" },
    { path: "README.md", type: "blob" },
  ];

  describe("filterRoles", () => {
    it("returns all roles when query is empty", () => {
      const result = filterRoles(ROLES, "");
      expect(result).toHaveLength(ROLES.length);
    });

    it("ranks prefix matches before substring matches", () => {
      const result = filterRoles(ROLES, "dev");
      expect(result.map((r) => r.name)).toEqual(["DevOps", "Backend Dev", "Frontend Dev"]);
    });

    it("ranks substring matches before scattered ones", () => {
      const result = filterRoles(
        [
          { id: "a", name: "Data Eng" },
          { id: "b", name: "Code Reviewer" },
        ],
        "de",
      );
      expect(result.map((r) => r.name)).toEqual(["Code Reviewer", "Data Eng"]);
    });

    it("is case-insensitive", () => {
      const result = filterRoles(ROLES, "COORD");
      expect(result).toHaveLength(1);
      expect(result[0]?.name).toBe("Coordinator");
    });

    it("returns empty array when no roles match", () => {
      expect(filterRoles(ROLES, "zzzzz")).toHaveLength(0);
    });

    it("caps a bare @ at 5 and a query at 10", () => {
      const manyRoles = Array.from({ length: 20 }, (_, i) => ({
        id: `r${String(i)}`,
        name: `Role ${String(i)}`,
      }));
      expect(filterRoles(manyRoles, "")).toHaveLength(5);
      expect(filterRoles(manyRoles, "role")).toHaveLength(10);
    });

    it("matches fuzzy: dv matches DevOps (d...v in order)", () => {
      const result = filterRoles(ROLES, "dv");
      expect(result.map((r) => r.name)).toContain("DevOps");
    });

    it("matches fuzzy: bd matches Backend Dev (b...d in order)", () => {
      const result = filterRoles(ROLES, "bd");
      expect(result.map((r) => r.name)).toContain("Backend Dev");
    });

    it("does NOT match xz against any role (no x then z in order)", () => {
      const result = filterRoles(ROLES, "xz");
      expect(result).toHaveLength(0);
    });
  });

  describe("filterAgents", () => {
    it("orders wire names naturally", () => {
      const agents = ["validator_7", "validator_14", "validator_3"].map((wireName) => ({
        wireName,
      }));
      expect(filterAgents(agents, "").map((a) => a.wireName)).toEqual([
        "validator_3",
        "validator_7",
        "validator_14",
      ]);
    });
  });

  describe("reference picker files", () => {
    const fileUrls = (
      query: string,
      options: { category?: "files"; files?: typeof FILES; hasRepo?: boolean } = {},
    ) =>
      flattenMentionSections(
        buildReferenceSections({
          query,
          category: options.category,
          files: options.files ?? FILES,
          hasRepo: options.hasRepo ?? true,
          hasUploads: false,
          now: new Date("2026-10-08T12:00:00Z"),
        }),
      )
        .filter((row) => row.icon === "file" && !row.category)
        .map((row) => row.url);

    it("lists file matches only with a repository and enough text for the current picker mode", () => {
      expect(fileUrls("")).toEqual([]);
      expect(fileUrls("s")).toEqual([]);
      expect(fileUrls("s", { category: "files" })).toEqual(["file://tests/setup.ts"]);
      expect(fileUrls("src", { hasRepo: false })).toEqual([]);
    });

    it("matches the directory path as well as the filename", () => {
      expect(fileUrls("src")).toEqual(["file://src/index.ts", "file://src/utils.ts"]);
    });

    it("ranks a basename prefix above a directory match", () => {
      expect(
        fileUrls("setup", {
          files: [
            { path: "setup/index.ts", type: "blob" },
            { path: "tests/setup.ts", type: "blob" },
          ],
        }),
      ).toEqual(["file://tests/setup.ts", "file://setup/index.ts"]);
    });

    it("caps file results in the flat and category pickers", () => {
      const files = Array.from({ length: 40 }, (_, i) => ({
        path: `src/file${String(i)}.ts`,
        type: "blob",
      }));
      expect(fileUrls("file", { files })).toHaveLength(8);
      expect(fileUrls("file", { files, category: "files" })).toHaveLength(20);
    });

    it("finds in-order matches but excludes nonmatching paths", () => {
      expect(fileUrls("sr")).toContain("file://src/index.ts");
      expect(fileUrls("xz")).toEqual([]);
      expect(fileUrls("nonexistent")).toEqual([]);
    });
  });

  describe("buildMentionSections", () => {
    it("puts files first and drops empty sections", () => {
      const sections = buildMentionSections({
        agents: [{ wireName: "worker_1" }],
        joinRoles: [],
        uploads: [
          { id: "u1", filename: "notes.md", mimeType: "text/markdown", createdAt: new Date(0) },
        ],
        files: [{ path: "src/a.ts" }],
        now: new Date(60_000),
      });
      expect(sections.map((s) => s.id)).toEqual(["files", "uploads", "agents"]);
      expect(sections[1]?.rows[0]?.meta).toBe("1m ago");
      expect(sections[1]?.rows[0]?.thumbnail).toBeUndefined();
      expect(sections[0]?.rows[0]).toMatchObject({
        label: "a.ts",
        meta: "src",
        url: "file://src/a.ts",
      });
    });

    it("inserts the wire name a role row addresses, keeping the role name as its label", () => {
      const texts = (input: Parameters<typeof buildMentionSections>[0]) =>
        Object.fromEntries(
          buildMentionSections(input).flatMap((section) =>
            section.rows.map((row) => [row.key, { label: row.label, text: row.text }]),
          ),
        );
      expect(
        texts({
          roles: [
            { id: "lead", name: "Lead", coordinatesWorkflow: true },
            { id: "docs", name: "Tech Docs" },
          ],
          now: new Date(0),
        }),
      ).toEqual({
        "role:lead": { label: "Lead", text: "@coordinator" },
        "role:docs": { label: "Tech Docs", text: "@tech_docs" },
      });
      const join = { joinRoles: [{ id: "docs", name: "Docs" }], now: new Date(0) };
      expect(texts({ ...join, taskWires: ["coordinator", "dev"] })["join:docs"]?.text).toBe(
        "@docs",
      );
      expect(texts({ ...join, taskWires: ["coordinator", "docs"] })["join:docs"]?.text).toBe(
        "@docs_2",
      );
    });
  });
});

describe("mention-sources", () => {
  /**
   * The task, wireframe and document sources of the `#` popover, client side:
   * ranking and caps in `buildReferenceSections`, section order in
   * `buildMentionSections`, and what a document row draws when the surface has
   * no `onDocumentSelect` to attach it.
   *
   * Node environment, so rows render through `renderToStaticMarkup`.
   */

  const NOW = new Date("2026-10-08T12:00:00Z");

  function task(number: number, title: string, archived = false): MentionTask {
    return { ref: `unc://p/task/${String(number)}`, number, title, archived };
  }

  function wireframe(seq: number, title: string): MentionWireframe {
    return { ref: `unc://p/wireframe/${String(seq)}`, title };
  }

  function document(seq: number, title: string, attached?: boolean): MentionDocument {
    return {
      ref: `unc://p/document/${String(seq)}`,
      title,
      kind: null,
      projectSlug: "p",
      attached,
    };
  }

  function referenceRows(input: {
    query: string;
    tasks?: MentionTask[];
    wireframes?: MentionWireframe[];
    category?: "tasks" | "wireframes";
  }) {
    return flattenMentionSections(
      buildReferenceSections({
        ...input,
        now: NOW,
        hasRepo: false,
        hasUploads: false,
      }),
    );
  }

  describe("reference picker tasks", () => {
    const tasks = [
      task(40, "It mentions12 in its title"),
      task(7, "12 monkeys"),
      task(12, "Plain"),
    ];

    it("ranks the exact task number above title matches", () => {
      expect(referenceRows({ tasks, query: "#12" }).map((row) => row.url)).toEqual([
        "unc://p/task/12",
      ]);
      expect(referenceRows({ tasks, query: "12" }).map((row) => row.url)).toEqual([
        "unc://p/task/12",
        "unc://p/task/7",
        "unc://p/task/40",
      ]);
    });

    it("matches titles case-insensitively and drops rows that match nothing", () => {
      const tasks = [task(1, "Ship the importer"), task(2, "Fix login"), task(3, "SHIP docs")];
      expect(referenceRows({ tasks, query: "ship" }).map((row) => row.url)).toEqual([
        "unc://p/task/3",
        "unc://p/task/1",
      ]);
      expect(referenceRows({ tasks, query: "zzz" })).toEqual([]);
    });

    it("offers a category and three recent tasks on a bare #", () => {
      const tasks = Array.from({ length: 20 }, (_, i) => task(20 - i, `Task ${String(i)}`));
      const rows = referenceRows({ tasks, query: "" });
      expect(rows.find((row) => row.category === "tasks")?.label).toBe("Tasks");
      expect(rows.filter((row) => row.url).map((row) => row.url)).toEqual([
        "unc://p/task/20",
        "unc://p/task/19",
        "unc://p/task/18",
      ]);
    });
  });

  describe("reference picker wireframes", () => {
    it("ranks a title prefix above a word match and excludes a fuzzy-only match", () => {
      const wireframes = [
        wireframe(1, "ChEck the OUt"),
        wireframe(2, "Login a checkout"),
        wireframe(3, "Checkout flow"),
      ];
      expect(referenceRows({ wireframes, query: "checkout" }).map((row) => row.label)).toEqual([
        "Checkout flow",
        "Login a checkout",
      ]);
    });

    it("returns nothing when no title matches", () => {
      expect(referenceRows({ wireframes: [wireframe(1, "Login")], query: "xq" })).toEqual([]);
    });
  });

  describe("buildMentionSections with documents, tasks and wireframes", () => {
    const everySource = {
      files: [{ path: "src/a.ts" }],
      uploads: [{ id: "u1", filename: "shot.png", mimeType: "image/png", createdAt: NOW }],
      agents: [{ wireName: "coordinator" }],
      joinRoles: [{ id: "r-join", name: "Reviewer" }],
      documents: [document(1, "Handbook")],
      tasks: [task(12, "Plain")],
      wireframes: [wireframe(3, "Checkout flow")],
      now: NOW,
    };

    it("separates @ agents from # reference categories", () => {
      expect(buildAtMentionSections(everySource).map((s) => s.id)).toEqual(["agents", "join"]);
      const sections = buildReferenceSections({
        ...everySource,
        query: "",
        hasRepo: true,
        hasUploads: true,
      });
      expect(sections[0]?.rows.map((row) => row.category)).toEqual([
        "tasks",
        "documents",
        "uploads",
        "wireframes",
        "files",
      ]);
    });

    it("uses the flat ranked # list as the keyboard list", () => {
      const keys = flattenMentionSections(
        buildReferenceSections({ ...everySource, query: "h", hasRepo: true, hasUploads: true }),
      ).map((row) => row.key);
      expect(keys).not.toContain("agent:coordinator");
      expect(keys).not.toContain("file:src/a.ts");
      expect(keys).toContain("document:unc://p/document/1");
    });

    it("drops the task and wireframe sections when they are empty", () => {
      const sections = buildMentionSections({ ...everySource, tasks: [], wireframes: [] });
      expect(sections.map((section) => section.id)).not.toContain("tasks");
      expect(sections.map((section) => section.id)).not.toContain("wireframes");
    });

    it("caps the flat results and expands each selected category", () => {
      const tasks = Array.from({ length: 25 }, (_, i) => task(i + 1, `Alpha ${String(i)}`));
      const wireframes = Array.from({ length: 25 }, (_, i) =>
        wireframe(i + 1, `Alpha ${String(i)}`),
      );
      expect(referenceRows({ tasks, wireframes, query: "alpha" })).toHaveLength(8);
      for (const [category, icon] of [
        ["tasks", "task"],
        ["wireframes", "wireframe"],
      ] as const) {
        const rows = referenceRows({ tasks, wireframes, category, query: "alpha" });
        expect(rows).toHaveLength(20);
        expect(rows.every((row) => row.icon === icon)).toBe(true);
      }
    });

    it("inserts the ref itself for task and wireframe rows, and never attaches them", () => {
      const [taskRow, wireframeRow] = flattenMentionSections(
        buildMentionSections({
          tasks: [task(12, "Plain")],
          wireframes: [wireframe(3, "Flow")],
          now: NOW,
        }),
      );
      expect(taskRow).toMatchObject({
        icon: "task",
        testId: "mention-task-unc://p/task/12",
        label: "Plain",
        meta: "#12",
        text: "Plain",
        url: "unc://p/task/12",
      });
      expect(wireframeRow).toMatchObject({
        icon: "wireframe",
        testId: "mention-wireframe-unc://p/wireframe/3",
        text: "Flow",
        url: "unc://p/wireframe/3",
      });
      // Only document rows carry documentRef; a pick that sees it calls
      // onDocumentSelect, which must never fire for a task or a wireframe.
      expect(taskRow?.documentRef).toBeUndefined();
      expect(wireframeRow?.documentRef).toBeUndefined();
      expect(taskRow?.checked).toBeUndefined();
      expect(wireframeRow?.checked).toBeUndefined();
    });

    it("marks an archived task in its meta", () => {
      const [row] = flattenMentionSections(
        buildMentionSections({ tasks: [task(5, "Old", true)], now: NOW }),
      );
      expect(row?.meta).toBe("#5 · archived");
    });
  });

  describe("document rows with and without onDocumentSelect", () => {
    function render(documents: MentionDocument[]): string {
      return renderToStaticMarkup(
        createElement(MentionSectionList, {
          sections: buildMentionSections({ documents, now: NOW }),
          selected: -1,
          onHover: () => undefined,
          onPick: () => undefined,
        }),
      );
    }

    it("draws no check and no check slot when the surface cannot attach", () => {
      // The popover leaves `attached` undefined without onDocumentSelect.
      const [row] = flattenMentionSections(
        buildMentionSections({ documents: [document(1, "Handbook")], now: NOW }),
      );
      expect(row?.checked).toBeUndefined();
      const html = render([document(1, "Handbook")]);
      expect(html).toContain("Handbook");
      expect(html).not.toContain('aria-label="Attached"');
      expect(html).not.toContain("ml-auto flex size-4");
    });

    it("still inserts the document ref without onDocumentSelect", () => {
      const [row] = flattenMentionSections(
        buildMentionSections({ documents: [document(1, "Handbook")], now: NOW }),
      );
      expect(row).toMatchObject({ text: "Handbook", url: "unc://p/document/1" });
    });

    it("holds the slot for an unattached row and checks an attached one where a pick attaches", () => {
      const unattached = render([document(1, "Handbook", false)]);
      expect(unattached).toContain("ml-auto flex size-4");
      expect(unattached).not.toContain('aria-label="Attached"');
      expect(render([document(1, "Handbook", true)])).toContain('aria-label="Attached"');
    });

    it("gives each source its own labelled group", () => {
      const html = renderToStaticMarkup(
        createElement(MentionSectionList, {
          sections: buildMentionSections({
            documents: [document(1, "Handbook")],
            tasks: [task(2, "Plain")],
            wireframes: [wireframe(3, "Flow")],
            now: NOW,
          }),
          selected: 0,
          onHover: () => undefined,
          onPick: () => undefined,
        }),
      );
      const groups = [...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);
      expect(groups).toEqual(["Documents", "Tasks", "Wireframes"]);
      // Index runs across sections, so the keyboard reaches every row.
      const indexes = [...html.matchAll(/data-mention-index="(\d+)"/g)].map((m) => m[1]);
      expect(indexes).toEqual(["0", "1", "2"]);
    });
  });
});

describe("# Channels category", () => {
  const issue = {
    provider: "github",
    host: "github.com",
    repoId: "123",
    targetKind: "issue",
    number: 14,
    title: "Export report",
    url: "https://github.com/example/project/issues/14",
    updatedAt: "2026-11-24T12:00:00Z",
  } as const;
  const mergeRequest = {
    ...issue,
    provider: "gitlab",
    host: "gitlab.com",
    repoId: "456",
    targetKind: "pr",
    number: 19,
    title: "Add CSV",
    url: "https://gitlab.com/example/project/-/merge_requests/19",
    updatedAt: "2026-11-25T12:00:00Z",
  } as const;
  const input = {
    query: "",
    hasRepo: false,
    hasUploads: false,
    forgeItems: [issue, mergeRequest],
    tasks: [{ ref: "unc://p/task/14", title: "An internal task", number: 14, archived: false }],
    now: new Date(0),
  };

  it("offers Channels only in the # category picker with forge availability", () => {
    const rows = (hasForge: boolean) =>
      flattenMentionSections(buildReferenceSections({ ...input, hasForge }));
    expect(rows(true).find((row) => row.category === "channels")).toMatchObject({
      label: "Channels",
      testId: "mention-category-channels",
    });
    expect(rows(false).some((row) => row.category === "channels" || row.forgeItem)).toBe(false);
    expect(flattenMentionSections(buildAtMentionSections(input)).some((row) => row.forgeItem)).toBe(
      false,
    );
  });

  it("drills into forge items by recency with typed identity, never internal task refs", () => {
    const rows = flattenMentionSections(
      buildReferenceSections({ ...input, hasForge: true, category: "channels" }),
    );
    expect(rows.map(({ text, url, meta, forgeItem }) => ({ text, url, meta, forgeItem }))).toEqual([
      {
        text: "#19 Add CSV",
        url: mergeRequest.url,
        meta: "#19 · MR",
        forgeItem: { host: "gitlab.com", repoId: "456", targetKind: "pr", number: 19 },
      },
      {
        text: "#14 Export report",
        url: issue.url,
        meta: "#14 · Issue",
        forgeItem: { host: "github.com", repoId: "123", targetKind: "issue", number: 14 },
      },
    ]);
    const [first] = flattenMentionSections(
      buildReferenceSections({ ...input, hasForge: true, category: "channels", query: "14" }),
    );
    expect(first?.url).toBe(issue.url);
  });
});
