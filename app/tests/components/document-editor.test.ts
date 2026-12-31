import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DocumentEditor,
  composeDraftBody,
  documentDraftFromView,
  documentSaveInput,
  EditorProviderContinuationFence,
  mergeProviderDraft,
  reloadLatestDocumentDraft,
} from "@/components/document-editor";

import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
import type { DocumentViewState } from "@/contexts/document-view";
import { DocumentMetaActions } from "@/components/document-meta-panel";
import { jsxNodes, callChild } from "../helpers/shallow-component";
import { deferred } from "../helpers/client-commands";
import { must } from "../helpers/assert";

type Inputs = inferRouterInputs<AppRouter>["document"];
type Outputs = inferRouterOutputs<AppRouter>["document"];
type Doc = Outputs["get"];
interface NativeCallbacks {
  onMutate: () => void;
  onSuccess: (document: Outputs["update"], input: Inputs["update"]) => Promise<void>;
}
interface AccessCallbacks {
  onSuccess: (result: undefined, input: Inputs["updateAttachmentAccess"]) => Promise<void>;
  onError: (error: Error, input: Inputs["updateAttachmentAccess"]) => void;
}

const fake = vi.hoisted(() => ({
  document: undefined as Doc | undefined,
  readError: null as { message: string; data: { code: string } } | null,
  refetch: vi.fn(() => Promise.resolve()),
  remove: vi.fn<(input: Inputs["delete"]) => Promise<Outputs["delete"]>>(),
  selectedRevisionId: null as string | null,
  view: null as DocumentViewState | null,
  update: vi.fn<(input: Inputs["update"]) => Promise<Outputs["update"]>>(),
  updateAccess: vi.fn<(input: Inputs["updateAttachmentAccess"]) => Promise<void>>(),
  pull: vi.fn<(input: Inputs["providerPull"]) => Promise<Outputs["providerPull"]>>(),
  providerUpdate: vi.fn<(input: Inputs["providerUpdate"]) => Promise<Outputs["providerUpdate"]>>(),
  invalidate: vi.fn(() => Promise.resolve()),
  editing: true,
  setEditing: vi.fn(),
  publish: vi.fn(),
  nativePending: false,
  accessPending: false,
  toast: { error: vi.fn(), success: vi.fn() },
}));
// Finish the helper import before queuing mocks so it cannot race their registration.
const harness = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return shallowHooks();
});
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  ...harness.hooks,
  // The page renders the editor without a document drawer's header slot.
  useContext: (context: { displayName?: string }) =>
    context.displayName === "DocumentHeaderSlot"
      ? null
      : { policy: { canonicalOrigin: "", subdomains: false }, tenantSlug: null },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/milkdown-editor", () => ({ MilkdownEditor: () => null }));
vi.mock("@/components/prose-input", () => ({ ProseInput: () => null }));
vi.mock("@/components/document-revision-view", () => ({ DocumentRevisionView: () => null }));
vi.mock("@/components/document-actions-menu", () => ({ DocumentActionsMenu: () => null }));
vi.mock("@/components/task-link", () => ({ TaskLink: () => null }));
vi.mock("sonner", () => ({ toast: fake.toast }));
vi.mock("@/contexts/document-view", async (original) => ({
  ...(await original<typeof import("@/contexts/document-view")>()),
  useSelectedRevision: () => ({
    editing: fake.editing,
    selectedRevisionId: fake.selectedRevisionId,
    selectRevision: noChange,
    setEditing: fake.setEditing,
  }),
  useDocumentView: () => fake.view,
  useDocumentViewContext: () => ({ publishView: fake.publish }),
}));
vi.mock("@/components/providers", () => {
  const query = { invalidate: fake.invalidate, getData: () => fake.document };
  const idleMutation = { useMutation: () => ({ isPending: false, mutate: vi.fn() }) };
  const utils = {
    document: { get: query, list: query, groupCounts: query, revisions: query },
    client: {
      document: {
        providerPull: { mutate: fake.pull },
        providerUpdate: { mutate: fake.providerUpdate },
      },
    },
  };
  return {
    trpc: {
      task: { list: { _def: () => ({ path: ["task", "list"] }) } },
      search: { everything: { _def: () => ({ path: ["search", "everything"] }) } },
      useUtils: () => utils,
      project: { get: { useQuery: () => ({ data: undefined }) } },
      document: {
        get: {
          useQuery: () => ({
            data: fake.document,
            error: fake.readError,
            isLoading: false,
            isFetching: false,
            refetch: fake.refetch,
          }),
        },
        kinds: { useQuery: () => ({ data: undefined }) },
        create: idleMutation,
        delete: { useMutation: () => ({ isPending: false, mutateAsync: fake.remove }) },
        remirrorCanvas: idleMutation,
        attach: idleMutation,
        detach: idleMutation,
        update: {
          useMutation: (callbacks: NativeCallbacks) => ({
            isPending: fake.nativePending,
            mutateAsync: async (input: Inputs["update"]) => {
              fake.nativePending = true;
              callbacks.onMutate();
              try {
                const value = await fake.update(input);
                await callbacks.onSuccess(value, input);
                return value;
              } finally {
                fake.nativePending = false;
              }
            },
          }),
        },
        updateAttachmentAccess: {
          useMutation: (callbacks: AccessCallbacks) => ({
            isPending: fake.accessPending,
            mutateAsync: async (input: Inputs["updateAttachmentAccess"]) => {
              fake.accessPending = true;
              try {
                await fake.updateAccess(input);
                await callbacks.onSuccess(undefined, input);
              } catch (error) {
                callbacks.onError(error as Error, input);
                throw error;
              } finally {
                fake.accessPending = false;
              }
            },
          }),
        },
      },
    },
  };
});

const noChange = () => undefined;
beforeEach(() => {
  vi.clearAllMocks();
  fake.editing = true;
  fake.readError = null;
  fake.selectedRevisionId = null;
  fake.nativePending = false;
  fake.accessPending = false;
});
afterEach(() => {
  harness.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("document editor saves", () => {
  it("sends the body under the loaded version with trimmed title and rationale", () => {
    expect(
      documentSaveInput(
        { id: "doc_internal", projectId: "project-a" },
        {
          baseVersion: 3,
          title: "  Spaced title ",
          kind: "notes",
          body: "## Goal\n\nShip.",
          rationale: " Why ",
        },
      ),
    ).toEqual({
      projectId: "project-a",
      documentId: "doc_internal",
      version: 3,
      title: "Spaced title",
      kind: "notes",
      body: "## Goal\n\nShip.",
      rationale: "Why",
    });
  });

  it("reloads the awaited same-document result after a conflict and saves from its version", async () => {
    const original = {
      id: "doc_internal",
      projectId: "project-a",
      version: 1,
      title: "Local v1",
      kind: "notes" as const,
      body: "## Goal\n\nLocal.",
    };
    const remote = { ...original, version: 2, title: "Remote v2", body: "## Goal\n\nRemote." };
    let fetchedSelector: { projectId: string; documentId: string } | undefined;

    const reloaded = await reloadLatestDocumentDraft(
      { projectId: original.projectId, documentId: original.id },
      (selector) => {
        fetchedSelector = selector;
        return Promise.resolve(remote);
      },
    );

    expect(fetchedSelector).toEqual({ projectId: "project-a", documentId: "doc_internal" });
    expect(reloaded).toEqual(documentDraftFromView(remote));
    const save = documentSaveInput(remote, {
      ...reloaded,
      title: "Resolved edit",
      rationale: "Resolve the concurrent edit",
    });
    expect(save).toMatchObject({ documentId: remote.id, version: 2, title: "Resolved edit" });
    expect(save.body).toBe(remote.body);
  });
});

describe("draft body composition", () => {
  // What Milkdown makes of the stored spelling: `*` bullets and `_` emphasis.
  const base = "- one\n- two\n\nSome *text* here.\n\n## Heading\n\nTail paragraph.";
  const normalized = "* one\n* two\n\nSome _text_ here.\n\n## Heading\n\nTail paragraph.";

  it("sends the stored body byte-for-byte when nothing was typed", () => {
    expect(composeDraftBody(base, normalized, normalized)).toBe(base);
  });

  it("keeps the stored spelling of every untouched block around an edit", () => {
    // The edited paragraph keeps the editor's spelling; the untouched list
    // and tail return to the stored one.
    const edited = "* one\n* two\n\nSome _text_ here, edited.\n\n## Heading\n\nTail paragraph.";
    expect(composeDraftBody(base, normalized, edited)).toBe(
      "- one\n- two\n\nSome _text_ here, edited.\n\n## Heading\n\nTail paragraph.",
    );
  });

  it("carries a new block through with the editor's spelling", () => {
    const edited = `${normalized}\n\n* added item`;
    expect(composeDraftBody(base, normalized, edited)).toBe(`${base}\n\n* added item`);
  });
});

describe("provider Canvas draft merge", () => {
  const base = { title: "Canvas", body: "## A\n\nbase a\n\n## B\n\nbase b" };

  it("keeps non-overlapping Slack and unc edits in the merged editor value", () => {
    const result = mergeProviderDraft(
      base,
      { ...base, body: "## A\n\nSlack a\n\n## B\n\nbase b" },
      { ...base, body: "## A\n\nbase a\n\n## B\n\nunc b" },
    );
    expect(result.overlap).toBe(false);
    expect(result.body).toBe("## A\n\nSlack a\n\n## B\n\nunc b");
    expect(result.title).toBe("Canvas");
  });

  it("uses Slack for an overlapping region and reports the overlap", () => {
    const result = mergeProviderDraft(
      base,
      { ...base, body: "## A\n\nSlack a\n\n## B\n\nbase b" },
      { ...base, body: "## A\n\nunc a\n\n## B\n\nbase b" },
    );
    expect(result.overlap).toBe(true);
    expect(result.body).toBe("## A\n\nSlack a\n\n## B\n\nbase b");
  });

  it("keeps an independent local insert when Slack wins another region", () => {
    const result = mergeProviderDraft(
      base,
      { ...base, body: "## A\n\nSlack a\n\n## B\n\nbase b" },
      { ...base, body: "## A\n\nunc a\n\n## B\n\nbase b\n\n## C\n\nlocal c" },
    );
    expect(result.overlap).toBe(true);
    expect(result.body).toBe("## A\n\nSlack a\n\n## B\n\nbase b\n\n## C\n\nlocal c");
  });

  it("merges the title as one region", () => {
    expect(mergeProviderDraft(base, base, { ...base, title: "Local" })).toMatchObject({
      title: "Local",
      overlap: false,
    });
    expect(mergeProviderDraft(base, { ...base, title: "Slack" }, base)).toMatchObject({
      title: "Slack",
      overlap: false,
    });
    expect(
      mergeProviderDraft(base, { ...base, title: "Slack" }, { ...base, title: "Local" }),
    ).toMatchObject({ title: "Slack", overlap: true });
    expect(
      mergeProviderDraft(base, { ...base, title: "Same" }, { ...base, title: "Same" }),
    ).toMatchObject({ title: "Same", overlap: false });
  });
});

describe("provider Canvas editor continuation fence", () => {
  it("aborts an in-flight continuation on visibility, unmount, or authority invalidation", () => {
    const fence = new EditorProviderContinuationFence();
    for (const boundary of ["unmount", "document", "provider"]) {
      const continuation = fence.beginSave();
      expect(continuation.controller.signal.aborted).toBe(false);
      fence.invalidate();
      expect(continuation.controller.signal.aborted).toBe(true);
      expect(() => {
        fence.assertCurrent(continuation);
      }, boundary).toThrow("stale_editor_provider_continuation");
    }
  });

  it("refuses state after provider I/O and after a committed local response", async () => {
    const fence = new EditorProviderContinuationFence();
    let releaseProvider!: () => void;
    const provider = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const duringProvider = fence.beginSave();
    const providerContinuation = (async () => {
      await provider;
      fence.assertCurrent(duringProvider);
      return "applied";
    })();
    fence.invalidate();
    releaseProvider();
    await expect(providerContinuation).rejects.toThrow("stale_editor_provider_continuation");

    let releaseCommit!: () => void;
    const commit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    const afterCommit = fence.beginSave();
    const commitContinuation = (async () => {
      await Promise.resolve("provider response");
      fence.assertCurrent(afterCommit);
      await commit;
      fence.assertCurrent(afterCommit);
      return "applied";
    })();
    await Promise.resolve();
    fence.invalidate();
    releaseCommit();
    await expect(commitContinuation).rejects.toThrow("stale_editor_provider_continuation");
  });

  it("aborts a poll when the tab is hidden", () => {
    const fence = new EditorProviderContinuationFence();
    const poll = fence.beginPoll();
    if (!poll) throw new Error("poll did not start");
    expect(fence.suspend()).toBe(true);
    expect(poll.controller.signal.aborted).toBe(true);
    expect(() => {
      fence.assertCurrent(poll);
    }).toThrow("stale_editor_provider_continuation");
  });

  it("keeps a running save through a poll tick, focus, or hidden tab", () => {
    const fence = new EditorProviderContinuationFence();
    const save = fence.beginSave();
    expect(fence.beginPoll()).toBeNull();
    expect(fence.suspend()).toBe(false);
    expect(save.controller.signal.aborted).toBe(false);
    expect(() => {
      fence.assertCurrent(save);
    }).not.toThrow();
    expect(fence.finish(save)).toBe(true);
    expect(fence.beginPoll()).not.toBeNull();
  });

  it("lets a save abort a running poll", () => {
    const fence = new EditorProviderContinuationFence();
    const poll = fence.beginPoll();
    if (!poll) throw new Error("poll did not start");
    const save = fence.beginSave();
    expect(poll.controller.signal.aborted).toBe(true);
    expect(fence.isCurrent(save)).toBe(true);
  });

  it("lets only the newest overlapping focus or timer poll continue", async () => {
    vi.useFakeTimers();
    const fence = new EditorProviderContinuationFence();
    const first = fence.beginPoll();
    if (!first) throw new Error("first poll did not start");
    const timerContinuations: ReturnType<EditorProviderContinuationFence["beginPoll"]>[] = [];
    setTimeout(() => {
      timerContinuations.push(fence.beginPoll());
    }, 10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first.controller.signal.aborted).toBe(true);
    expect(timerContinuations).toHaveLength(1);
    expect(() => {
      fence.assertCurrent(first);
    }).toThrow("stale_editor_provider_continuation");
    const timerContinuation = timerContinuations[0];
    if (!timerContinuation) throw new Error("timer continuation did not start");
    expect(() => {
      fence.assertCurrent(timerContinuation);
    }).not.toThrow();
  });
});

it("does not offer document body upload controls or file handlers", () => {
  const source = readFileSync("src/components/document-editor.tsx", "utf8");
  expect(source).not.toMatch(
    /PaperclipButton|FileDropOverlay|useProseUploads|useComposerUploadOwnership/,
  );
  const bodyEditor = source.slice(
    source.indexOf('data-testid="document-body"'),
    source.indexOf("{/* The rationale"),
  );
  expect(bodyEditor).toContain("<MilkdownEditor");
  expect(bodyEditor).not.toMatch(/uploadScope=|onFiles=|onInsertRef=/);
});

function documentView(): Doc {
  const createdAt = new Date("2026-09-01T00:00:00Z");
  return {
    id: "doc-1",
    projectId: "project-1",
    title: "Title",
    body: "## A\n\nbase A\n\n## B\n\nbase B",
    seq: 1,
    kind: "notes",
    version: 1,
    placement: "library",
    revision: { id: "rev-1", version: 1, contentHash: "content", createdAt },
    sourceTask: { id: null, title: null, wire: null, deleted: false },
    backing: { kind: "native" },
    canvasMirror: null,
    attachment: null,
    access: { read: true, edit: true, reason: "source_task" },
    retention: { pinned: false, reasons: [] },
    released: null,
    resultRef: "unc://project/document/1-1",
    createdAt,
    updatedAt: createdAt,
    task: null,
  };
}

interface EditorNode {
  children?: ReactNode;
  "data-testid"?: string;
  "data-async"?: string;
  "aria-label"?: string;
  ariaLabel?: string;
  disabled?: boolean;
  editable?: boolean;
  value?: string;
  onClick?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  composerRef?: {
    current: { getMarkdown: () => string; roundTrip: (markdown: string) => string } | null;
  };
  onMetaEnter?: () => void;
}
const tick = () => vi.advanceTimersByTimeAsync(0);

function editorHarness(document: Doc) {
  vi.useFakeTimers();
  const window = Object.assign(new EventTarget(), { setInterval, clearInterval });
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  fake.document = document;
  const root = harness.mount();
  const editor = harness.mount();
  const onSaved = vi.fn();
  fake.setEditing.mockImplementation((editing: boolean) => {
    fake.editing = editing;
  });
  const original = root(() =>
    DocumentEditor({
      viewId: "drawer",
      projectId: document.projectId,
      documentId: document.id,
      accountSlug: "account",
      projectSlug: "project",
      onSaved,
    }),
  );
  function draw() {
    const loaded = root(() =>
      DocumentEditor({
        viewId: "drawer",
        projectId: document.projectId,
        documentId: document.id,
        accountSlug: "account",
        projectSlug: "project",
        onSaved,
      }),
    );
    expect(loaded.type).toBe(original.type);
    expect(loaded.key).toBe(original.key);
    return editor(() => callChild(loaded));
  }
  function view(label = "Save") {
    const nodes = jsxNodes<EditorNode>(draw());
    const title = must(
      nodes.find(({ props }) => props["aria-label"] === "Document title"),
      "title input",
    );
    const body = must(
      nodes.find(({ props }) => props.ariaLabel === "Document body"),
      "body editor",
    );
    const save = must(
      nodes.find(
        ({ type, props }) =>
          type === "button" && Array.isArray(props.children) && props.children.includes(label),
      ),
      label,
    );
    return { title: title.props, body, save: save.props };
  }
  return { view, draw, onSaved };
}

const readFailure = (code: string) => ({ message: "Read failed", data: { code } });

/** What the editor's column shows once the document query has settled. */
function settledRead(document: Doc | undefined, code: string) {
  fake.document = document;
  fake.readError = readFailure(code);
  const root = harness.mount();
  return root(() =>
    DocumentEditor({
      viewId: "drawer",
      projectId: "project-1",
      documentId: "doc-1",
      accountSlug: "account",
      projectSlug: "project",
    }),
  );
}

/** A peer's save, as the refreshed `document.get` returns it. */
function newerVersion(doc: Doc): Doc {
  return {
    ...doc,
    version: 2,
    title: "Peer title",
    body: "Peer body",
    revision: { ...doc.revision, id: "rev-2", version: 2 },
  };
}

interface ReadingViewProps {
  children?: ReactNode;
  snapshot?: { title: string; body: string };
  notice?: ReactNode;
  action?: ReactNode;
}
const refreshNotice = (tree: ReactNode) =>
  jsxNodes<{ children?: ReactNode; "data-testid"?: string; failure?: { retry: () => void } }>(
    tree,
  ).find(({ props }) => props["data-testid"] === "document-refresh-error")?.props.failure;

function readingView(tree: ReactNode): ReadingViewProps {
  return must(
    jsxNodes<ReadingViewProps>(tree).find(({ props }) => props.action !== undefined),
    "reading view",
  ).props;
}

/** Press Delete the way the actions menu does, and return the version it sent. */
async function deletedVersion() {
  fake.remove.mockRejectedValueOnce(new Error("not deleted"));
  const published = fake.publish.mock.lastCall?.[1] as DocumentViewState;
  await published.deleteDocument("");
  return fake.remove.mock.lastCall?.[0].version;
}

describe("document refresh failures", () => {
  it.each([
    ["a failed first read", false, "INTERNAL_SERVER_ERROR", "error"],
    ["a refused reader", true, "FORBIDDEN", "error"],
    ["a signed-out reader", true, "UNAUTHORIZED", "error"],
    ["a deleted document", true, "NOT_FOUND", "missing"],
  ])("replaces the document after %s", (_name, loaded, code, state) => {
    const tree = settledRead(loaded ? documentView() : undefined, code);
    const states = jsxNodes<{ children?: ReactNode; state?: string }>(tree)
      .map(({ props }) => props.state)
      .filter((value) => value !== undefined);
    expect(states).toEqual([state]);
  });

  it("keeps the draft in Edit and the body in the reading view, each with a Retry", () => {
    const doc = documentView();
    const f = editorHarness(doc);
    f.view().title.onChange?.({ target: { value: "Unsaved title" } });
    fake.readError = readFailure("INTERNAL_SERVER_ERROR");
    expect(f.view().title.value).toBe("Unsaved title");
    refreshNotice(f.draw())?.retry();
    expect(fake.refetch).toHaveBeenCalledOnce();

    fake.editing = false;
    const reading = readingView(f.draw());
    expect(reading.snapshot).toMatchObject({ body: doc.body });
    refreshNotice(reading.notice)?.retry();
    expect(fake.refetch).toHaveBeenCalledTimes(2);

    fake.readError = null;
    expect(readingView(f.draw()).notice).toBeUndefined();
    fake.editing = true;
    expect(refreshNotice(f.draw())).toBeUndefined();
    expect(f.view().title.value).toBe("Unsaved title");
  });

  it("stays in Edit on the saved text until the reading view can show it", async () => {
    const doc = documentView();
    const f = editorHarness(doc);
    f.view().title.onChange?.({ target: { value: "Saved title" } });
    const saved = { ...doc, version: 2, title: "Saved title" };
    fake.update.mockResolvedValueOnce(saved);
    f.view().save.onClick?.();
    fake.readError = readFailure("INTERNAL_SERVER_ERROR");
    await tick();

    expect(f.onSaved).toHaveBeenCalledOnce();
    expect(fake.editing).toBe(true);
    expect(f.view().title.value).toBe("Saved title");
    expect(refreshNotice(f.draw())).toBeDefined();
    expect(await deletedVersion()).toBe(2);

    f.view("Cancel").save.onClick?.();
    const reading = readingView(f.draw());
    expect(reading.snapshot).toMatchObject({ title: doc.title });
    expect(await deletedVersion()).toBe(1);

    jsxNodes<EditorNode>(reading.action)
      .find(({ props }) => props["data-testid"] === "document-edit")
      ?.props.onClick?.();
    expect(fake.editing).toBe(true);
    expect(f.view().title.value).toBe("Saved title");
    expect(await deletedVersion()).toBe(2);
  });
});

describe("Delete version after a peer's save", () => {
  it.each([
    ["the live document without a draft", undefined, null, 2],
    ["an unsaved title", "Document title", null, 1],
    ["an unsaved body", "Document body", null, 1],
    ["an unsaved kind", "Document kind", null, 1],
    ["an unsaved rationale", "Save rationale", null, 1],
    ["an older revision", undefined, "rev-1", 1],
  ])("from the reading view with %s", async (_name, field, selectedRevisionId, version) => {
    const doc = documentView();
    const f = editorHarness(doc);
    // Opened at version 1, before the peer's save.
    void f.draw();
    if (field) {
      const input = must(
        jsxNodes<{
          children?: ReactNode;
          "aria-label"?: string;
          ariaLabel?: string;
          onChange?: (value: string | { target: { value: string } }) => void;
        }>(f.draw()).find(({ props }) => (props["aria-label"] ?? props.ariaLabel) === field),
        field,
      );
      const plain = field === "Document body" || field === "Save rationale";
      input.props.onChange?.(plain ? "Unsaved" : { target: { value: "Unsaved" } });
    }
    fake.editing = false;
    fake.selectedRevisionId = selectedRevisionId;
    fake.document = newerVersion(doc);
    void f.draw();
    expect(await deletedVersion()).toBe(version);
  });

  it("from Edit sends the version the draft was opened at", async () => {
    const doc = documentView();
    const f = editorHarness(doc);
    // Opened at version 1, before the peer's save.
    void f.draw();
    fake.document = newerVersion(doc);
    void f.draw();
    expect(await deletedVersion()).toBe(1);
  });
});

describe("typing the fields have not reported yet", () => {
  function typing() {
    const doc = documentView();
    const f = editorHarness(doc);
    const live = { body: `${doc.body}\n\nLast words`, rationale: "Last reason" };
    const fields = jsxNodes<EditorNode>(f.draw());
    for (const [label, key] of [
      ["Document body", "body"],
      ["Save rationale", "rationale"],
    ] as const) {
      must(
        fields.find(({ props }) => props.ariaLabel === label)?.props.composerRef,
        label,
      ).current = { getMarkdown: () => live[key], roundTrip: (markdown) => markdown };
    }
    const values = () => {
      fake.editing = true;
      fake.selectedRevisionId = null;
      const nodes = jsxNodes<EditorNode>(f.draw());
      return ["Document body", "Save rationale"].map(
        (label) => nodes.find(({ props }) => props.ariaLabel === label)?.props.value,
      );
    };
    return { doc, f, live, values };
  }

  it("survives picking a revision and counts as an unsaved draft", async () => {
    const { doc, f, live, values } = typing();
    fake.editing = false;
    fake.selectedRevisionId = "rev-2";
    fake.document = newerVersion(doc);
    void f.draw();
    void f.draw();
    expect(await deletedVersion()).toBe(1);
    expect(values()).toEqual([live.body, live.rationale]);
  });

  it("is dropped by Cancel", () => {
    const { doc, f, values } = typing();
    f.view("Cancel").save.onClick?.();
    void f.draw();
    expect(values()).toEqual([doc.body, "User update"]);
  });
});

describe("Canvas sync stop", () => {
  it.each(["save", "poll"] as const)(
    "shows one sync-stop alert when the document is unlinked during %s",
    async (trigger) => {
      const doc = documentView();
      const response = deferred<Outputs["providerPull"]>();
      fake.pull.mockReturnValueOnce(response.promise);
      fake.editing = trigger === "save";
      const view = editorHarness({
        ...doc,
        backing: {
          kind: "provider",
          provider: "slack",
          availability: "available",
          bindingId: "binding",
          observationId: "obs-1",
          documentRevisionId: "rev-1",
          integrationName: "Slack",
          entityKind: "canvas",
          entityExternalId: "canvas",
          entityDisplayName: null,
          creationProvenance: "import",
          observedAt: null,
          verifiedCurrentAt: null,
          providerRevisionToken: null,
        },
      });
      if (trigger === "save") {
        const current = view.view("Save to Canvas");
        const composer = must(current.body.props.composerRef, "body ref");
        composer.current = {
          getMarkdown: () => `${doc.body}\n\nSave my draft.`,
          roundTrip: (markdown) => markdown,
        };
        current.save.onClick?.();
      } else {
        void view.draw();
        window.dispatchEvent(new Event("focus"));
      }

      await tick();
      expect(fake.pull).toHaveBeenCalledOnce();
      response.resolve({ kind: "not_provider_backed" });
      await tick();
      const tree = view.draw();
      const readNotice = jsxNodes<{ notice?: ReactNode; children?: ReactNode }>(tree).find(
        ({ props }) => props.notice != null,
      )?.props.notice;
      const nodes = jsxNodes<EditorNode>(trigger === "poll" ? readNotice : tree);
      const alerts = nodes.filter(
        ({ props }) => props["data-testid"] === "document-canvas-sync-stop",
      );
      expect(alerts).toHaveLength(1);
      expect(renderToStaticMarkup(alerts[0])).toContain(
        "This document is no longer linked to a Slack Canvas. Live editing has stopped.",
      );
      expect(
        jsxNodes<EditorNode>(tree).some(
          ({ props }) => props["data-testid"] === "document-save-refusal",
        ),
      ).toBe(false);
      expect(fake.providerUpdate).not.toHaveBeenCalled();
      expect(fake.toast.error).not.toHaveBeenCalled();
    },
  );
});

describe("document editor writes while typing", () => {
  it("keeps post-submit native keystrokes without remounting and saves them from the acknowledged version", async () => {
    const doc = documentView();
    const first = deferred<Outputs["update"]>();
    fake.update.mockReturnValueOnce(first.promise);
    const second = deferred<Outputs["update"]>();
    fake.update.mockReturnValueOnce(second.promise);
    const f = editorHarness(doc);
    const before = f.view();
    const composer = must(before.body.props.composerRef, "body ref");
    let live = `${doc.body}\n\nSubmitted paragraph`;
    composer.current = { getMarkdown: () => live, roundTrip: (markdown) => markdown };
    before.save.onClick?.();
    await tick();
    expect(fake.update).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ version: 1, body: live }),
    );
    expect(f.view().title["data-async"]).toBe("saving");
    expect(f.view().body.props.editable).toBe(true);
    live += "\n\nNewer paragraph";
    f.view().title.onChange?.({ target: { value: "Typed during save" } });
    f.view();
    const saved = { ...doc, version: 2, body: `${doc.body}\n\nSubmitted paragraph` };
    fake.document = { ...saved, revision: { ...saved.revision, id: "rev-2", version: 2 } };
    first.resolve(saved);
    await tick();

    const after = f.view();
    expect(f.onSaved).not.toHaveBeenCalled();
    expect(after.title).toMatchObject({ value: "Typed during save", "data-async": "saved" });
    expect(after.body.type).toBe(before.body.type);
    expect(after.body.key).toBe(before.body.key);
    expect(after.body.props.composerRef).toBe(composer);
    expect(composer.current.getMarkdown()).toBe(live);
    after.save.onClick?.();
    await tick();
    expect(fake.update).toHaveBeenCalledTimes(2);
    expect(fake.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ version: 2, title: "Typed during save", body: live }),
    );
    second.resolve({ ...saved, version: 3, title: "Typed during save", body: live });
    await tick();
    expect(f.onSaved).toHaveBeenCalledOnce();
  });

  it("rebases a Canvas conflict while keeping newer overlapping text and advances the retry revision and observation", async () => {
    const doc = documentView();
    const f = editorHarness({
      ...doc,
      backing: {
        kind: "provider",
        provider: "slack",
        availability: "available",
        bindingId: "binding",
        observationId: "obs-1",
        documentRevisionId: "rev-1",
        integrationName: "Slack",
        entityKind: "canvas",
        entityExternalId: "canvas",
        entityDisplayName: null,
        creationProvenance: "import",
        observedAt: null,
        verifiedCurrentAt: null,
        providerRevisionToken: null,
      },
    });
    fake.pull
      .mockResolvedValueOnce({
        kind: "unchanged",
        documentRevisionId: "rev-1",
        observationId: "obs-1",
        semanticChanged: false,
      })
      .mockResolvedValueOnce({
        kind: "unchanged",
        documentRevisionId: "rev-2",
        observationId: "obs-2",
        semanticChanged: false,
      });
    const response = deferred<Outputs["providerUpdate"]>();
    const retry = deferred<Outputs["providerUpdate"]>();
    fake.providerUpdate.mockReturnValueOnce(response.promise).mockReturnValueOnce(retry.promise);
    const before = f.view("Save to Canvas");
    const composer = must(before.body.props.composerRef, "Canvas editor ref");
    const proposed = { title: doc.title, body: doc.body.replace("base B", "submitted B") };
    let live = proposed.body;
    composer.current = { getMarkdown: () => live, roundTrip: (markdown) => markdown };
    before.save.onClick?.();
    await tick();
    expect(fake.providerUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ revisionId: "rev-1", observationId: "obs-1", body: proposed.body }),
      expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }),
    );
    expect(f.view("Save to Canvas").body.props.editable).toBe(true);
    live = doc.body.replace("base B", "newer local B");
    const slackLatest = {
      title: doc.title,
      body: doc.body.replace("base A", "Slack A").replace("base B", "Slack B"),
    };
    response.resolve({
      kind: "conflict",
      base: { title: doc.title, body: doc.body },
      proposed,
      slackLatest,
      latestRevisionId: "rev-2",
      latestObservationId: "obs-2",
      conflicts: [],
      appliedSteps: 0,
    });
    await tick();
    const after = f.view("Save to Canvas");
    const merged = "## A\n\nSlack A\n\n## B\n\nnewer local B";
    expect(after.body.props.value).toBe(merged);
    expect(after.body.props.composerRef).toBe(composer);
    expect(after.title["data-async"]).toBe("error");
    expect(f.onSaved).not.toHaveBeenCalled();

    // A value swap applies the merged body to the still-mounted composer.
    live = must(after.body.props.value, "rebased editor value");
    after.save.onClick?.();
    await tick();
    expect(fake.providerUpdate).toHaveBeenCalledTimes(2);
    expect(fake.providerUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ revisionId: "rev-2", observationId: "obs-2", body: merged }),
      expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }),
    );
    retry.resolve({ kind: "stale_version", version: 3 });
    await tick();
  });
});

it("shows the Update access spinner and both field edges only for the held update", async () => {
  vi.useFakeTimers();
  const attachment = {
    id: "link-1",
    role: "reference",
    consumedRevisionId: "rev-1",
    agentAccess: "read",
  } as const;
  fake.view = {
    document: { ...documentView(), attachment },
    accountSlug: "account",
    projectSlug: "project",
    actingTaskId: "task-1",
    nativeEditable: true,
    activeEditableCanvas: false,
    providerStopped: false,
    deleteDocument: () => Promise.resolve(null),
    deletePending: false,
    mirrorDegraded: null,
    rebuildCanvas: vi.fn(),
    rebuildPending: false,
  };
  const response = deferred<undefined>();
  fake.updateAccess.mockReturnValueOnce(response.promise);
  const mount = harness.mount();
  const view = () => {
    const nodes = jsxNodes<EditorNode>(mount(() => DocumentMetaActions({ viewId: "document" })));
    const triggers = nodes.filter(({ props }) => props["aria-label"]?.includes("for Title"));
    const button = must(
      nodes.find(
        ({ type, props }) =>
          type === "button" &&
          Array.isArray(props.children) &&
          props.children.includes("Update access"),
      ),
      "update access",
    );
    return { triggers, button: button.props, icon: renderToStaticMarkup(button.props.children) };
  };
  expect(view().triggers.map(({ props }) => props["data-async"])).toEqual(["idle", "idle"]);
  expect(view().icon).not.toContain('aria-label="Loading"');
  view().button.onClick?.();
  expect(fake.updateAccess).toHaveBeenCalledExactlyOnceWith({
    projectId: "project-1",
    documentId: "doc-1",
    taskId: "task-1",
    role: "reference",
    agentAccess: "read",
  });
  expect(view().button.disabled).toBe(true);
  expect(view().icon).toContain('aria-label="Loading"');
  expect(view().triggers.map(({ props }) => props["data-async"])).toEqual(["saving", "saving"]);
  response.resolve(undefined);
  await tick();
  expect(view().icon).not.toContain('aria-label="Loading"');
  expect(view().triggers.map(({ props }) => props["data-async"])).toEqual(["saved", "saved"]);
});
