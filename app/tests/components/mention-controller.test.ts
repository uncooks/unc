import { Schema } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { type EditorView } from "@milkdown/kit/prose/view";
import { SlashProvider } from "@milkdown/kit/plugin/slash";
import { describe, expect, it, vi } from "vitest";
import { extractMentionQuery, MentionBridge } from "@/components/mention-popover";
import {
  buildMentionSections,
  buildAtMentionSections,
  buildReferenceSections,
  filterAgents,
  filterFiles,
  filterRoles,
  filterTasks,
  filterWireframes,
  flattenMentionSections,
  type MentionDocument,
  MentionSectionList,
  type MentionTask,
  type MentionWireframe,
} from "@/components/mention-rows";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

describe("mention-controller", () => {
  /**
   * Unit tests for extractMentionQuery from mention-popover.
   *
   * Tests the state-machine that extracts the query string from text after an @ mention.
   * Pure function, no side effects, works in node environment.
   */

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

  describe("extractMentionQuery", () => {
    it("returns null for empty string", () => {
      const result = extractMentionQuery("", 0);
      expect(result).toBeNull();
    });

    it("returns null when no @ before pos", () => {
      const result = extractMentionQuery("hello world", 11);
      expect(result).toBeNull();
    });

    it("returns empty string when cursor right after @", () => {
      const result = extractMentionQuery("@", 1);
      expect(result).toBe("");
    });

    it("returns query after @ at end of string", () => {
      const result = extractMentionQuery("@foo", 4);
      expect(result).toBe("foo");
    });

    it("returns query after @ in middle of string", () => {
      const result = extractMentionQuery("hello @foo", 10);
      expect(result).toBe("foo");
    });

    it("returns null when there is space after @", () => {
      const result = extractMentionQuery("@ foo", 5);
      expect(result).toBeNull();
    });

    it("uses last @ before pos when multiple @ present", () => {
      const result = extractMentionQuery("@foo bar @ba", 12);
      expect(result).toBe("ba");
    });

    it("returns partial query when cursor is mid-query", () => {
      const result = extractMentionQuery("@foo", 2);
      expect(result).toBe("f");
    });

    it("returns query when @ is in middle of text with text after", () => {
      const result = extractMentionQuery("text @foo text", 9);
      expect(result).toBe("foo");
    });

    it("returns null when cursor is before @", () => {
      const result = extractMentionQuery("text @foo text", 4);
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
    { path: "src/components", type: "tree" },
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

  describe("filterFiles", () => {
    it("waits for a query", () => {
      expect(filterFiles(FILES, "")).toHaveLength(0);
    });

    it("returns only blob entries", () => {
      const result = filterFiles(FILES, "s");
      expect(result.every((f) => f.type === "blob")).toBe(true);
      expect(result.find((f) => f.path === "src/components")).toBeUndefined();
    });

    it("filters blobs by path substring", () => {
      const result = filterFiles(FILES, "src");
      expect(result.map((f) => f.path)).toEqual(["src/index.ts", "src/utils.ts"]);
    });

    it("ranks a basename match above a directory match", () => {
      const result = filterFiles(
        [
          { path: "setup/index.ts", type: "blob" },
          { path: "tests/setup.ts", type: "blob" },
        ],
        "setup",
      );
      expect(result.map((f) => f.path)).toEqual(["tests/setup.ts", "setup/index.ts"]);
    });

    it("caps results at 10", () => {
      const manyFiles = Array.from({ length: 40 }, (_, i) => ({
        path: `src/file${String(i)}.ts`,
        type: "blob",
      }));
      expect(filterFiles(manyFiles, "file")).toHaveLength(10);
    });

    it("returns empty array when no blobs match the query", () => {
      expect(filterFiles(FILES, "nonexistent")).toHaveLength(0);
    });

    it("matches fuzzy: sr matches src/index.ts (s...r in order)", () => {
      const result = filterFiles(FILES, "sr");
      expect(result.map((f) => f.path)).toContain("src/index.ts");
    });

    it("does NOT match xz against any file path (no x then z in order)", () => {
      const result = filterFiles(FILES, "xz");
      expect(result).toHaveLength(0);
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
   * The task, wireframe and document sources of the `@` popover, client side:
   * ranking and caps (`filterTasks`, `filterWireframes`), section order in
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

  const numbers = (rows: readonly MentionTask[]) => rows.map((row) => row.number);

  describe("filterTasks", () => {
    // Server order: the newest title match first, the exact number last. Only the
    // client ranking can put #12 on top here.
    const page = [task(40, "Mentions 12 in its title"), task(7, "12 monkeys"), task(12, "Plain")];

    it("ranks the exact number first for #12 and for 12", () => {
      expect(numbers(filterTasks(page, "#12"))[0]).toBe(12);
      expect(numbers(filterTasks(page, "12"))[0]).toBe(12);
    });

    it("ranks a title prefix above a title substring after the number match", () => {
      expect(numbers(filterTasks(page, "12"))).toEqual([12, 7, 40]);
    });

    it("matches titles case-insensitively and drops rows that match nothing", () => {
      const rows = [task(1, "Ship the importer"), task(2, "Fix login"), task(3, "SHIP docs")];
      expect(numbers(filterTasks(rows, "ship"))).toEqual([1, 3]);
      expect(filterTasks(rows, "zzz")).toEqual([]);
    });

    it("keeps the server order for a bare @ and caps it at 5", () => {
      const rows = Array.from({ length: 20 }, (_, i) => task(20 - i, `Task ${String(i)}`));
      expect(numbers(filterTasks(rows, ""))).toEqual([20, 19, 18, 17, 16]);
    });

    it("caps a query at 10", () => {
      const rows = Array.from({ length: 20 }, (_, i) => task(i + 100, `Deploy ${String(i)}`));
      expect(filterTasks(rows, "deploy")).toHaveLength(10);
    });

    it("does not let a bare # outrank a title match on anything but order", () => {
      // Every number key starts with `#`, so `#` alone ties every row: the
      // server order survives.
      const rows = [task(3, "c"), task(1, "a"), task(2, "b")];
      expect(numbers(filterTasks(rows, "#"))).toEqual([3, 1, 2]);
    });
  });

  describe("filterWireframes", () => {
    it("ranks a title prefix above a substring above an in-order match", () => {
      const rows = [
        wireframe(1, "Login a checkout"),
        wireframe(2, "Check the output"),
        wireframe(3, "Checkout flow"),
      ];
      expect(filterWireframes(rows, "checkout").map((row) => row.title)).toEqual([
        "Checkout flow",
        "Login a checkout",
        "Check the output",
      ]);
    });

    it("caps a bare @ at 5 and a query at 10", () => {
      const rows = Array.from({ length: 20 }, (_, i) => wireframe(i + 1, `Screen ${String(i)}`));
      expect(filterWireframes(rows, "")).toHaveLength(5);
      expect(filterWireframes(rows, "screen")).toHaveLength(10);
    });

    it("returns nothing when no title matches", () => {
      expect(filterWireframes([wireframe(1, "Login")], "xq")).toEqual([]);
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

    it("caps each new section through its filter: 5 for a bare @, 10 for a query", () => {
      const manyTasks = Array.from({ length: 20 }, (_, i) => task(i + 1, `Alpha ${String(i)}`));
      const manyWireframes = Array.from({ length: 20 }, (_, i) =>
        wireframe(i + 1, `Alpha ${String(i)}`),
      );
      for (const [query, cap] of [
        ["", 5],
        ["alpha", 10],
      ] as const) {
        const sections = buildMentionSections({
          tasks: filterTasks(manyTasks, query),
          wireframes: filterWireframes(manyWireframes, query),
          now: NOW,
        });
        expect(sections.map((section) => [section.id, section.rows.length])).toEqual([
          ["tasks", cap],
          ["wireframes", cap],
        ]);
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
