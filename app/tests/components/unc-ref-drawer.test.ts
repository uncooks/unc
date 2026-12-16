import { readFileSync } from "node:fs";
import {
  cloneElement,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { containDrawerEscape } from "@/components/ui/drawer";
import {
  combineRefStates,
  readTimeoutLatch,
  refQueryState,
  RefDrawerState,
  UNC_REF_DRAWER_COPY,
} from "@/components/unc-ref-state";
import {
  DOCUMENT_DRAWER_COPY,
  inheritDocumentRouteTaskContext,
  resolveDocumentDrawerTarget,
  revisionReviewTarget,
} from "@/components/unc-ref/document-body";
import {
  TaskBody,
  taskLinkFullPagePath,
  type TaskBodyTarget,
} from "@/components/unc-ref/task-body";
import { HANDOFF_UNAVAILABLE_COPY, HandoffBody } from "@/components/unc-ref/handoff-body";
import { taskEntityQueryFlags } from "@/hooks/use-task-entity-cache";
import { taskStateCompactLabel } from "@/lib/task-state/presentation";
import { taskEntityFixture } from "../helpers/task-entity";
import { withoutEntry, type UncLinkEntry } from "@/contexts/unc-link";
import { linkedEntryDue, linkedEntryValue } from "@/components/unc-link-stack";
import {
  RefContextsReset,
  RefDrawerContext,
  RequestedRefContext,
  resolveHeaderRef,
  useHeaderRef,
  type RefDrawerContextValue,
} from "@/components/ref-header/ref-contexts";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import {
  RefHeader,
  RefHeaderAction,
  RefHeaderMenu,
  type RefHeaderProps,
} from "@/components/ref-header/ref-header";
import { jsxNodes } from "../helpers/shallow-component";

const { readTaskEntity, readTaskMeta, readArtifactSlice, readProjectSlug } = vi.hoisted(() => ({
  readTaskEntity: vi.fn(),
  readTaskMeta: vi.fn(),
  readArtifactSlice: vi.fn(),
  readProjectSlug: vi.fn<(projectId: string | null | undefined) => string | null>(() => "proj"),
}));

// Finish the helper import before queuing mocks so it cannot race their registration.
const shallow = await vi.hoisted(async () => {
  const { shallowHooks } = await import("../helpers/shallow-hooks");
  return { harness: shallowHooks(), active: false };
});
// Hooks run for real under `renderToStaticMarkup`; only a shallow render
// (`shallow.active`) keeps state across calls so a setter can be exercised.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  const { hooks } = shallow.harness;
  return {
    ...react,
    useState: (...args: Parameters<typeof hooks.useState>) =>
      shallow.active ? hooks.useState(...args) : react.useState(...args),
    useCallback: (...args: Parameters<typeof react.useCallback>) =>
      shallow.active ? hooks.useCallback(...args) : react.useCallback(...args),
    useMemo: (...args: Parameters<typeof react.useMemo>) =>
      shallow.active ? hooks.useMemo(...args) : react.useMemo(...args),
  };
});

interface SlotProps {
  className?: string;
  "data-slot"?: string;
  children?: ReactNode;
}

/** Radix and Base UI parts that need their Root, as plain elements carrying their slot. */
function slotted(tag: string, slot: string) {
  return ({
    asChild,
    render,
    children,
    ...props
  }: {
    asChild?: boolean;
    render?: ReactElement<SlotProps>;
    children?: ReactNode;
  }) => {
    const child = asChild && isValidElement<SlotProps>(children) ? children : render;
    return child
      ? cloneElement(child, { ...props, "data-slot": slot }, ...(render ? [children] : []))
      : createElement(tag, { ...props, "data-slot": slot }, children);
  };
}

// Render the real TaskBody header and text selection without Vaul's portal
// or a data provider. The browser spec covers the real drawer positioning.
vi.mock("@/components/ui/drawer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/drawer")>()),
  DrawerContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  DrawerTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
  DrawerDescription: slotted("p", "drawer-description"),
  DrawerClose: slotted("button", "drawer-close"),
}));
vi.mock("@/components/ui/dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/dialog")>()),
  DialogTitle: slotted("h2", "dialog-title"),
  DialogDescription: slotted("p", "dialog-description"),
  DialogClose: slotted("button", "dialog-close"),
}));
vi.mock("@/hooks/use-task-entity-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-task-entity-cache")>()),
  useTaskEntity: readTaskEntity,
}));
vi.mock("@/components/providers", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/providers")>();
  function override<T extends object>(target: T, props: Record<string, object>): T {
    return new Proxy(target, {
      get: (value, key, receiver) =>
        typeof key === "string" && Object.hasOwn(props, key)
          ? props[key]
          : Reflect.get(value, key, receiver),
    });
  }
  return {
    ...original,
    trpc: override(original.trpc, {
      project: override(original.trpc.project, { get: { useQuery: () => ({ data: undefined }) } }),
      task: override(original.trpc.task, {
        taskMetaSlice: { useQuery: readTaskMeta },
        documentsSlice: {
          useQuery: () => ({ isPending: false, isError: false, data: { attachments: [] } }),
        },
        // The fixture has no related task, so the chain is complete locally and never fetched.
        relatedChain: { useQuery: () => ({ data: undefined }) },
        artifactSlice: { useQuery: readArtifactSlice },
      }),
      useUtils: () => ({ task: { artifactSlice: { reset: vi.fn() } } }),
    }),
  };
});
vi.mock("@/contexts/project-slugs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/project-slugs")>()),
  useProjectSlug: readProjectSlug,
}));
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) =>
    createElement("pre", { "data-markdown": "" }, value),
}));

describe("unc-ref-drawer", () => {
  /**
   * The four states every ref body owes its reader, and the guarantee that every
   * body actually goes through them.
   *
   * The drawer shell itself is not rendered here on purpose: Vaul portals its
   * content, so `renderToStaticMarkup` returns an empty string for it and a
   * render test would assert nothing. The composed proof — a plan ref opening its
   * drawer, a missing one landing on the not-found body — is `e2e/task-link.spec.ts`.
   */

  describe("ref query state", () => {
    it("separates a failure from an absence, which a boolean cannot", () => {
      // react-query drops `isPending` the moment a query SETTLES, error included,
      // so `isPending ? spinner : body` renders an empty panel on failure.
      expect(refQueryState({ isPending: true, isError: false, data: undefined })).toBe("loading");
      expect(refQueryState({ isPending: false, isError: true, data: undefined })).toBe("error");
      expect(refQueryState({ isPending: false, isError: false, data: null })).toBe("missing");
      expect(refQueryState({ isPending: false, isError: false, data: { id: "x" } })).toBe("ready");
    });

    it("counts a request still pending past the bound as a failure, not a wait", () => {
      expect(
        refQueryState({ isPending: true, isError: false, data: undefined, timedOut: true }),
      ).toBe("error");
    });

    // `document.get` and `document.revision` answer an absent row with tRPC
    // `NOT_FOUND`. Read as an error, a ref to a deleted document offers a Retry
    // that can only fail the same way and never says the thing is gone.
    it("reads a NOT_FOUND as an absence, ahead of the error arm", () => {
      expect(
        refQueryState({ isPending: false, isError: true, isMissing: true, data: undefined }),
      ).toBe("missing");
      // Every other failure stays a failure.
      expect(
        refQueryState({ isPending: false, isError: true, isMissing: false, data: undefined }),
      ).toBe("error");
    });

    // The arm no render reaches, and the one Retry has to be able to leave.
    it("lets Retry clear a latch a still-pending request cannot", () => {
      const latched = { pending: true, generation: 0, timedOut: true };
      // Same request, still pending, no Retry: the error arm stands.
      expect(readTimeoutLatch(latched, true, 0)).toEqual({ stale: false, timedOut: true });
      // Retry bumps the generation. Without that second key the latch reads
      // `timedOut` forever, because `refetch()` on a hung request never flips
      // `isPending` — the drawer keeps its error body and the button does nothing.
      expect(readTimeoutLatch(latched, true, 1)).toEqual({ stale: true, timedOut: false });
      // The request finally settling clears it too.
      expect(readTimeoutLatch(latched, false, 0)).toEqual({ stale: true, timedOut: false });
    });

    it("gates the second hop on the first", () => {
      expect(combineRefStates("loading", "ready")).toBe("loading");
      expect(combineRefStates("error", "ready")).toBe("error");
      expect(combineRefStates("missing", "ready")).toBe("missing");
      // The case that matters: the resolver said yes and the BODY's query failed.
      // Without this the drawer reaches `ready` and renders a blank panel.
      expect(combineRefStates("ready", "error")).toBe("error");
      expect(combineRefStates("ready", "ready")).toBe("ready");
    });
  });

  describe("RefDrawerState", () => {
    const render = (state: "loading" | "error" | "missing", missingText?: string) =>
      renderToStaticMarkup(
        createElement(RefDrawerState, {
          state,
          label: "unc://proj/plan/9",
          onRetry: () => undefined,
          missingText,
        }),
      );

    it("renders the error copy with a Retry, and never claims a missing permission", () => {
      const html = render("error");
      expect(html).toContain(UNC_REF_DRAWER_COPY.error);
      expect(html).toContain("Retry");
      expect(html).toContain("unc://proj/plan/9");
      expect(html).not.toMatch(/access|permission|allowed/i);
    });

    it("names the ref it could not find", () => {
      expect(render("missing")).toContain(UNC_REF_DRAWER_COPY.missing("unc://proj/plan/9"));
      expect(render("missing", "Plan not found")).toContain("Plan not found");
    });

    it("renders something for every arm — no branch is empty", () => {
      for (const state of ["loading", "error", "missing"] as const) {
        expect(render(state)).toContain(`data-testid="unc-ref-${state}"`);
        expect(render(state).length).toBeGreaterThan(80);
      }
    });
  });

  // The contract the four states are worth nothing without: a body that fetches
  // and renders `data ? body : spinner` puts the empty panel back.
  describe("every ref body routes its primary query through the derivation", () => {
    it.each([
      "src/components/unc-ref/task-body.tsx",
      "src/components/unc-ref/todo-body.tsx",
      "src/components/unc-ref/plan-body.tsx",
      "src/components/unc-ref/result-body.tsx",
      "src/components/unc-ref/document-body.tsx",
      "src/components/unc-ref/wireframe-body.tsx",
      "src/components/unc-ref-drawer.tsx",
      // Not under `unc-ref/`, but it is the body a validation ref opens, and it
      // owns a second hop of its own (`task.getValidationTarget`).
      "src/components/validation-findings.tsx",
      // Shared with the document page, and the document body's live arm.
      "src/components/document-editor.tsx",
    ])("%s", (file) => {
      const source = readFileSync(file, "utf8");
      expect(source).toContain("useRefQueryState");
      expect(source).toContain("RefDrawerState");
      // Retry has to go through the hook. A bare `refetch()` leaves the timeout
      // latch set, so on a hung request the button changes nothing.
      expect(source).not.toMatch(/onRetry=\{\(\) => \{\s*void \w+\.refetch\(\);\s*\}\}/);
      // And what Retry performs has to be a RESET. TanStack replaces an in-flight
      // fetch only when the query already holds data, so `refetch()` on a first
      // request that never settles issues nothing at all.
      expect(source).toMatch(/reset: \(\) => \{/);
    });

    // The one body whose reset is not its own: both slice-backed bodies delegate
    // to `useTaskHeavySlices`, so the reset has to live there.
    it("the heavy-slice hook resets rather than refetching", () => {
      const source = readFileSync("src/hooks/use-task-heavy-slices.ts", "utf8");
      expect(source).toContain("utils.task.planSlice.reset(input)");
      expect(source).not.toMatch(/query\.refetch\(\)/);
    });

    // On top of the shared contract, the document body keeps its own
    // PROJECT-directory arms: those are about access to the project, not about a
    // row, and they have their own copy and test ids that the browser proof pins.
    it("document body keeps its own project-resolution arms", () => {
      const source = readFileSync("src/components/unc-ref/document-body.tsx", "utf8");
      expect(source).toContain("document-drawer-unavailable");
      expect(source).toContain("DOCUMENT_DRAWER_COPY");
    });
  });
});

describe("unc-ref-document-body", () => {
  const slugs = new Map([
    ["project-current", { accountSlug: "account-current", projectSlug: "current" }],
    ["project-target", { accountSlug: "account-target", projectSlug: "target" }],
  ]);

  describe("document link drawer routing", () => {
    it("uses the target project's slugs for a cross-project document", () => {
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-target", documentId: "doc-target" },
          "project-current",
          slugs,
        ),
      ).toEqual({
        state: "ready",
        projectId: "project-target",
        accountSlug: "account-target",
        projectSlug: "target",
      });
    });

    it("does not send the route task to a cross-project document drawer", () => {
      const target = {
        projectId: "project-target",
        documentId: "doc-target",
        revisionId: "revision-target",
      };
      expect(
        inheritDocumentRouteTaskContext(
          target,
          "project-target",
          "project-current",
          "task-current",
        ),
      ).toBe(target);
      expect(
        inheritDocumentRouteTaskContext(
          {
            projectId: "project-current",
            documentId: "doc-current",
            revisionId: "revision-current",
          },
          "project-current",
          "project-current",
          "task-current",
        ),
      ).toEqual({
        projectId: "project-current",
        documentId: "doc-current",
        revisionId: "revision-current",
        actingTaskId: "task-current",
      });
    });

    it("preserves explicit acting-task authority on exact Result evidence", () => {
      const target = {
        projectId: "project-current",
        documentId: "doc-current",
        revisionId: "revision-current",
        actingTaskId: "task-evidence",
      };
      expect(
        inheritDocumentRouteTaskContext(target, "project-current", "project-current", "task-route"),
      ).toBe(target);
    });

    it("resolves an explicit document project from a projectless route", () => {
      expect(
        resolveDocumentDrawerTarget({ projectId: "project-target", seq: 7 }, undefined, slugs),
      ).toEqual({
        state: "ready",
        projectId: "project-target",
        accountSlug: "account-target",
        projectSlug: "target",
      });
    });

    it("does not invent route slugs when the target project is unknown", () => {
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-unknown", documentId: "doc-target" },
          "project-current",
          slugs,
        ),
      ).toEqual({ state: "unavailable" });
    });

    // The stack renders this state instead of returning null. A legacy document
    // link travels into memories, plan bodies and other drawers, so the miss is
    // reachable from prose, and a recognized scheme that renders nothing at all
    // is a dead click.
    it("still resolves to a rendered state with no project scope at all", () => {
      expect(resolveDocumentDrawerTarget({ seq: 3 }, undefined, slugs)).toEqual({
        state: "unavailable",
      });
    });

    // The directory is an async query. Before it answers, every project is a
    // miss, and reporting "not available" then would flash an error on a cold
    // open of a perfectly good document.
    it("waits rather than reporting while the project directory is loading", () => {
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-target", seq: 7 },
          undefined,
          new Map(),
          "loading",
        ),
      ).toEqual({ state: "pending" });
    });

    // A failed `project.list` leaves the map empty exactly like a genuine miss
    // does, and react-query drops `isPending` on error as well as on success. Fold
    // the two together and the reader is told they lack access to a document they
    // may well own, on the strength of a request that never completed.
    it("separates a failed directory load from a project that is not there", () => {
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-target", seq: 7 },
          undefined,
          new Map(),
          "error",
        ),
      ).toEqual({ state: "error" });
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-unknown", seq: 7 },
          undefined,
          slugs,
          "ready",
        ),
      ).toEqual({ state: "unavailable" });
    });

    // An exact revision names its project and revision ids; a linked project
    // missing from `project.list` still renders it. The editor path keeps the gate.
    it("renders an exact revision without the project directory", () => {
      for (const status of ["ready", "loading", "error"] as const) {
        expect(
          resolveDocumentDrawerTarget(
            { projectId: "project-linked", documentId: "doc-1", revisionId: "rev-1" },
            undefined,
            new Map(),
            status,
          ),
        ).toEqual({ state: "revision", projectId: "project-linked" });
      }
      expect(
        resolveDocumentDrawerTarget(
          { projectId: "project-linked", documentId: "doc-1" },
          undefined,
          new Map(),
          "error",
        ),
      ).toEqual({ state: "error" });
    });
  });

  describe("revision review target", () => {
    it("diffs an exact revision against the one before it, and revision 1 against nothing", () => {
      const ref = { kind: "documentRevision", projectSlug: "docs", documentSequence: 7 } as const;
      expect(revisionReviewTarget({ ...ref, revision: 3 })).toEqual({
        kind: "revision_diff",
        documentRef: "unc://docs/document/7",
        fromRef: "unc://docs/document/7-2",
        toRef: "unc://docs/document/7-3",
      });
      expect(revisionReviewTarget({ ...ref, revision: 1 })).toEqual({
        kind: "revision_diff",
        documentRef: "unc://docs/document/7",
        fromRef: null,
        toRef: "unc://docs/document/7-1",
      });
    });

    it("opens the review drawer only for a task-scoped exact revision, with the read-only view as its fallback", () => {
      const source = readFileSync("src/components/unc-ref/document-body.tsx", "utf8");
      expect(source).toMatch(/if \(review && contextual\.revisionId && contextual\.documentId\)/);
      expect(source).toContain("onUnavailable={fallback}");
      const drawer = readFileSync("src/components/unc-ref-drawer.tsx", "utf8");
      expect(drawer).toMatch(/ref\?\.kind === "documentRevision" && entry\.reviewTask/);
    });
  });

  describe("unresolved document drawer copy", () => {
    // Asserting the STRING, not just that a branch rendered: the defect was
    // entirely in what the words claimed. The component reads these same
    // constants, so this pins what the reader actually sees.
    it("makes no access claim when the directory failed to load", () => {
      expect(DOCUMENT_DRAWER_COPY.error).not.toMatch(
        /cannot open|can't open|do not have|don't have|not allowed|no access|permission/i,
      );
      // And it points at the step that would actually work.
      expect(DOCUMENT_DRAWER_COPY.error).toMatch(/try again/i);
    });

    it("keeps the access claim on the one state that earned it", () => {
      expect(DOCUMENT_DRAWER_COPY.unavailable).toMatch(/cannot open/i);
      expect(DOCUMENT_DRAWER_COPY.unavailable).not.toMatch(/try again/i);
    });
  });
});

describe("unc-ref-task-body", () => {
  const entity = taskEntityFixture("01JTASKULID", { number: 42, title: "Target task" });
  const render = (target: TaskBodyTarget, data: typeof entity | null, brief = "", content = "") => {
    readTaskEntity.mockReturnValue({
      data,
      isPending: false,
      isLoading: false,
      isError: false,
      reset: vi.fn(),
    });
    readTaskMeta.mockReturnValue({
      data: data ? { task: { brief, content, baseBranch: null } } : undefined,
      isPending: false,
      isError: false,
    });
    return renderToStaticMarkup(
      createElement(TaskBody, { target, projectId: entity.projectId, onClose: vi.fn() }),
    );
  };

  /** The shared header's markup, ahead of the body. */
  const headerOf = (html: string) =>
    /<header\b[^>]*data-slot="ref-header"[\s\S]*?<\/header>/.exec(html)?.[0] ?? "";

  it("puts the one icon link to the full page in the header for ready and missing id targets", () => {
    for (const [target, data] of [
      [{ number: 42 }, entity],
      [{ taskId: entity.id }, null],
    ] as const) {
      const html = render(target, data);
      const header = headerOf(html);
      expect(html.match(/href="\/api\/go\/task\/01JTASKULID"/g)).toHaveLength(1);
      expect(header).toMatch(
        /<a\b[^>]*aria-label="Open full task page"[^>]*data-testid="task-drawer-open-full-page"[^>]*>/,
      );
      expect(header).toMatch(/<svg\b[^>]*class="[^"]*lucide-arrow-up-right/);
      expect(header).not.toContain(">Open full task page<");
    }
  });

  it("keeps the link out of the drawer when the task number does not resolve", () => {
    const html = render({ number: 42 }, null);
    expect(html).toContain("Task #42 not found");
    expect(html).not.toContain("task-drawer-open-full-page");
  });

  it("leads the title with the compact status dot and names the task by its ref", () => {
    const html = render({ number: 42 }, entity);
    const header = headerOf(html);
    const label = taskStateCompactLabel(entity, entity);
    expect(header).toContain(`role="img" aria-label="${label}" title="${label}"`);
    expect(header.indexOf(`aria-label="${label}"`)).toBeLessThan(
      header.indexOf("<h2>Target task</h2>"),
    );
    expect(header).toContain('data-copy-ref="unc://proj/task/42"');
    expect(header).toContain(`<span>${label}</span>`);
  });

  it("shows no ref until the task and its project's slug resolve", () => {
    // A task opened by id names no ref of its own: there is no href to fall back on.
    expect(headerOf(render({ taskId: entity.id }, null))).not.toContain("data-copy-ref");
    readProjectSlug.mockReturnValueOnce(null);
    expect(headerOf(render({ number: 42 }, entity))).not.toContain("data-copy-ref");
  });

  it("shows the requested ref while the task it names is missing", () => {
    readTaskEntity.mockReturnValue({
      data: null,
      isPending: false,
      isLoading: false,
      isError: false,
      reset: vi.fn(),
    });
    readTaskMeta.mockReturnValue({ data: undefined, isPending: false, isError: false });
    const html = renderToStaticMarkup(
      createElement(
        RequestedRefContext.Provider,
        { value: "unc://proj/task/42" },
        createElement(TaskBody, {
          target: { number: 42 },
          projectId: entity.projectId,
          onClose: vi.fn(),
        }),
      ),
    );
    expect(headerOf(html)).toContain('data-copy-ref="unc://proj/task/42"');
    expect(headerOf(html)).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Task<\/h2>/);
  });

  describe("handoff", () => {
    const handoffRow = {
      title: "Source: Ship the importer",
      refData: {
        handoff_id: "handoff-1",
        target_task_id: entity.id,
        target_project_id: entity.projectId,
      },
    };
    const renderHandoff = (slice: object) => {
      readArtifactSlice.mockReturnValue(slice);
      readTaskEntity.mockReturnValue({
        data: entity,
        isPending: false,
        isLoading: false,
        isError: false,
        reset: vi.fn(),
      });
      readTaskMeta.mockReturnValue({
        data: { task: { brief: "", content: "", baseBranch: null } },
        isPending: false,
        isError: false,
      });
      return renderToStaticMarkup(
        createElement(HandoffBody, {
          projectId: "owner-project",
          taskId: "owner-task",
          handoffId: "handoff-1",
          onClose: vi.fn(),
        }),
      );
    };

    it("opens the target task with the handoff row as context", () => {
      const html = renderHandoff({
        isPending: false,
        isError: false,
        data: { artifacts: [handoffRow] },
      });
      expect(headerOf(html)).toContain("<h2>Target task</h2>");
      expect(headerOf(html)).toContain(
        '<span data-testid="task-drawer-context">Source: Ship the importer</span>',
      );
    });

    it("reads a row the viewer can no longer follow as missing", () => {
      const html = renderHandoff({
        isPending: false,
        isError: false,
        data: {
          artifacts: [{ ...handoffRow, refData: { handoff_id: "handoff-1" } }],
        },
      });
      expect(html).toContain(HANDOFF_UNAVAILABLE_COPY);
      expect(headerOf(html)).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Task<\/h2>/);
    });

    it("offers Retry when the artifacts fail to load", () => {
      const html = renderHandoff({ isPending: false, isError: true, data: undefined });
      expect(html).toContain(">Retry<");
      expect(html).not.toContain(HANDOFF_UNAVAILABLE_COPY);
    });
  });

  it.each([
    { brief: "Same text", content: "Same text", expected: "Same text" },
    { brief: " Same\n\ntext ", content: "Same text", expected: " Same\n\ntext " },
    {
      brief: "Opening line",
      content: "Opening\nline\n\nExtra",
      expected: "Opening\nline\n\nExtra",
    },
    { brief: "Opening line\n\nExtra", content: "Opening line", expected: "Opening line\n\nExtra" },
    { brief: "Only brief", content: "", expected: "Only brief" },
    { brief: " \n ", content: "Only content", expected: "Only content" },
  ])(
    "renders one unlabelled text when brief=$brief and content=$content",
    ({ brief, content, expected }) => {
      const html = render({ number: 42 }, entity, brief, content);
      expect(html.match(/data-markdown/g)).toHaveLength(1);
      expect(html).toContain(`<pre data-markdown="">${expected}</pre>`);
      expect(html).not.toMatch(/>(Brief|Content)</);
    },
  );

  it("renders distinct text in Brief then Content sections", () => {
    const html = render({ number: 42 }, entity, "First", "Different");
    expect(html).toMatch(
      />Brief<\/div><pre data-markdown="">First<\/pre>[\s\S]*>Content<\/div><pre data-markdown="">Different<\/pre>/,
    );
  });

  /**
   * `/api/go/task/:id` resolves a task **ULID**. A legacy task link target only
   * knows the per-project wire number, so the fallback link may only be built
   * from the resolved row — building it from the wire form is what made the
   * drawer's "Open full task page" escape hatch 404 as reliably as the drawer
   * itself failed.
   */
  describe("taskLinkFullPagePath", () => {
    it("uses the resolved row's id for a number target", () => {
      expect(taskLinkFullPagePath({ number: 42 }, { id: "01JTASKULID" })).toBe(
        "/api/go/task/01JTASKULID",
      );
    });

    it("has no link for an unresolved number target", () => {
      // Deliberately null rather than `/api/go/task/task_42`: a fallback that
      // cannot resolve hides the failure instead of showing it.
      expect(taskLinkFullPagePath({ number: 42 }, null)).toBeNull();
      expect(taskLinkFullPagePath({ number: 42 }, undefined)).toBeNull();
    });

    it("has no link for an out-of-range number either", () => {
      // The drawer opens and reports it, but there is still nothing to link to.
      expect(taskLinkFullPagePath({ number: 2147483648 }, null)).toBeNull();
    });

    it("keeps an id target's link even when the row is missing", () => {
      // Deleted or cross-project: the redirect route looks the id up globally and
      // can still find its real project.
      expect(taskLinkFullPagePath({ taskId: "01JOTHERULID" }, null)).toBe(
        "/api/go/task/01JOTHERULID",
      );
      expect(taskLinkFullPagePath({ taskId: "01JOTHERULID" }, { id: "01JOTHERULID" })).toBe(
        "/api/go/task/01JOTHERULID",
      );
    });
  });

  /**
   * A task chip opens the drawer by id. When a sidebar list already installed
   * that task in `TaskEntityCache`, `useTaskEntity` disables its query and serves
   * the resident entity. TanStack reports a disabled query with no data of its own
   * as pending, which held the drawer on its spinner (collab capstone, linked dev
   * task opened from the source transcript).
   */
  describe("taskEntityQueryFlags", () => {
    const disabledQuery = { isPending: true, isLoading: false };
    const resident = { id: "01JTASKULID", number: 1 };

    it("settles a disabled query that serves a resident entity", () => {
      const flags = taskEntityQueryFlags(disabledQuery, true);
      expect(flags).toEqual({ isPending: false, isLoading: false });
      expect(refQueryState({ isPending: flags.isPending, isError: false, data: resident })).toBe(
        "ready",
      );
    });

    it("keeps a query with nothing to serve pending", () => {
      expect(taskEntityQueryFlags({ isPending: true, isLoading: true }, false)).toEqual({
        isPending: true,
        isLoading: true,
      });
    });

    it("settles on a fetched null, so a missing task reads as missing", () => {
      const flags = taskEntityQueryFlags({ isPending: false, isLoading: false }, true);
      expect(refQueryState({ isPending: flags.isPending, isError: false, data: null })).toBe(
        "missing",
      );
    });
  });
});

describe("unc-link-stack", () => {
  /**
   * Closing a ref surface addresses an entry, not a position.
   *
   * The stack is rendered from one array and a body can resolve while the reader
   * has opened something on top of it: approve a pending plan, open one of its
   * validation chips before the mutation answers, and the plan's `onResolved`
   * fires from the second drawer down. Popping the top there dismisses the
   * validation the reader is looking at and leaves the decided plan open.
   */

  const plan: UncLinkEntry = {
    id: 1,
    target: { kind: "plan", taskId: "task-1", planId: "plan-1" },
    urlKey: "planId",
  };
  const validation: UncLinkEntry = {
    id: 2,
    target: {
      kind: "validation",
      taskId: "task-1",
      selection: { validationId: "v1" },
      findingRef: null,
    },
  };

  describe("closing a stack entry", () => {
    it("removes the entry that asked, wherever it sits", () => {
      expect(withoutEntry([plan, validation], plan.id)).toEqual([validation]);
      expect(withoutEntry([plan, validation], validation.id)).toEqual([plan]);
    });

    // A body that resolves twice — a mutation callback plus an unmount — must not
    // take an unrelated drawer with it.
    it("is a no-op for an id already gone", () => {
      const remaining = withoutEntry([plan, validation], plan.id);
      expect(withoutEntry(remaining, plan.id)).toEqual([validation]);
    });

    it("keeps the stack out of the close path's hands", () => {
      const stack = readFileSync("src/components/unc-link-stack.tsx", "utf8");
      // `closeTop()` here is the bug: it ignores which entry asked.
      expect(stack).not.toContain("closeTop");
      expect(stack).toContain("closeEntry?.(entry.id)");
      // The query key is cleared by the same handler, so a URL-backed entry
      // cannot lose its key while its drawer survives.
      expect(stack).toContain("next.delete(entry.urlKey)");
    });
  });
});

describe("unc-link-stack ?ref= deep link", () => {
  // The Slack details panel opens an item the web shows in a dialog as
  // `?ref=<exact Result item ref>`; the drawer resolves that one address.
  const itemRef = "unc://docs/result/4-1/2";
  const entry: UncLinkEntry = { id: 7, href: itemRef, urlKey: "ref" };

  it("pushes the ref once and names it by its href", () => {
    expect(linkedEntryDue("ref", itemRef, [], new Map())).toBe(true);
    expect(linkedEntryDue("ref", itemRef, [entry], new Map())).toBe(false);
    expect(linkedEntryValue(entry)).toBe(itemRef);
  });

  it("stays closed for the dismissed ref until the URL names another", () => {
    const dismissed = new Map([["ref", linkedEntryValue(entry) ?? ""]]);
    expect(linkedEntryDue("ref", itemRef, [], dismissed)).toBe(false);
    expect(linkedEntryDue("ref", "unc://docs/result/4-2/1", [], dismissed)).toBe(true);
  });

  it("clears the ref from the URL with its entry", () => {
    const stack = readFileSync("src/components/unc-link-stack.tsx", "utf8");
    expect(stack).toContain('openUncRef(linkedRef, { projectId: routeProjectId, urlKey: "ref" })');
    expect(stack).toContain("next.delete(entry.urlKey)");
  });
});

describe("shared drawer Escape boundary", () => {
  it("leaves default dismissal enabled but stops other native listeners", () => {
    const document = new EventTarget();
    const backgroundDismiss = vi.fn();
    const consumer = vi.fn();
    document.addEventListener("keydown", (event) => {
      containDrawerEscape(event as KeyboardEvent, consumer);
      expect(event.defaultPrevented).toBe(false);
    });
    document.addEventListener("keydown", backgroundDismiss);
    document.dispatchEvent(new Event("keydown", { cancelable: true }));
    expect(consumer).toHaveBeenCalledOnce();
    expect(backgroundDismiss).not.toHaveBeenCalled();
  });

  it.each([
    { source: "drawer", stack: ["drawer-content", "dialog-content"], delegates: true },
    { source: "page", stack: ["drawer-content", "dialog-content"], delegates: true },
    { source: "dialog", stack: ["dialog-content", "drawer-content"], delegates: false },
    { source: "page", stack: ["drawer-content", "popover-content"], delegates: true },
    { source: "drawer", stack: ["drawer-content", "closed-dialog-content"], delegates: false },
    { source: "drawer", stack: ["drawer-content", "dialog-overlay"], delegates: false },
  ])("uses open surface order, not $source focus: $stack", ({ source, stack, delegates }) => {
    const surfaces = stack.map((kind) => {
      const closed = kind.startsWith("closed-");
      const slot = kind.replace("closed-", "");
      return {
        matches(selector: string) {
          return selector === '[data-slot="drawer-content"]'
            ? slot === "drawer-content"
            : !closed && selector.includes(`[data-slot="${slot}"]`);
        },
      };
    });
    const querySelectorAll = vi.fn((selector: string) =>
      surfaces.filter((surface) => surface.matches(selector)),
    );
    vi.stubGlobal("document", { querySelectorAll });
    try {
      const target = Object.assign(new EventTarget(), { surface: source });
      const modalDismiss = vi.fn();
      target.addEventListener("keydown", (event) => {
        containDrawerEscape(event as KeyboardEvent);
      });
      target.addEventListener("keydown", modalDismiss);
      const event = new Event("keydown", { cancelable: true });
      target.dispatchEvent(event);
      expect(event.target).toBe(target);
      expect(event.defaultPrevented).toBe(delegates);
      expect(modalDismiss).toHaveBeenCalledTimes(delegates ? 1 : 0);
      expect(querySelectorAll).toHaveBeenCalledWith(expect.stringContaining("[data-open]"));
      expect(querySelectorAll).toHaveBeenCalledWith(expect.stringContaining('[data-state="open"]'));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves a consumer's prevented dismissal and propagation policy", () => {
    const document = new EventTarget();
    const nextHandler = vi.fn();
    document.addEventListener("keydown", (event) => {
      containDrawerEscape(event as KeyboardEvent, (key) => {
        key.preventDefault();
      });
    });
    document.addEventListener("keydown", nextHandler);
    const event = new Event("keydown", { cancelable: true });
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(nextHandler).toHaveBeenCalledOnce();
  });
});

describe("ref header", () => {
  const drawerContext = (
    overrides: Partial<RefDrawerContextValue> = {},
  ): RefDrawerContextValue => ({
    expanded: false,
    setExpanded: vi.fn(),
    expandable: true,
    ...overrides,
  });
  const header = (props: Partial<RefHeaderProps>) =>
    createElement(RefHeader, { surface: "drawer", kind: "todo", kindLabel: "Todo", ...props });
  const inDrawer = (node: ReactNode, requested: string | null = "unc://proj/todo/7-1") =>
    createElement(
      RefDrawerContext.Provider,
      { value: drawerContext() },
      createElement(RequestedRefContext.Provider, { value: requested }, node),
    );
  const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;
  const titles = (html: string) => count(html, /<h2\b/g);
  const descriptions = (html: string) => count(html, /data-slot="(?:drawer|dialog)-description"/g);

  it("titles a kind-only surface with its strip label", () => {
    const html = renderToStaticMarkup(inDrawer(header({})));
    expect(html).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Todo<\/h2>/);
    expect(titles(html)).toBe(1);
  });

  it("renders exactly one Title and one Description in every shape", () => {
    const shapes: Partial<RefHeaderProps>[] = [
      {},
      { refValue: null },
      { refValue: "unc://proj/todo/7-1", facts: "Open" },
      { title: "Target task" },
      { title: "Target task", refValue: "unc://proj/task/42", description: "The brief" },
      { title: "Target task", refValue: null, description: "The brief" },
      { title: createElement("input"), accessibleTitle: "Edit plan" },
      { accessibleTitle: "Edit plan", refValue: null },
    ];
    for (const surface of ["drawer", "dialog"] as const) {
      for (const shape of shapes) {
        const html = renderToStaticMarkup(inDrawer(header({ surface, ...shape })));
        expect([titles(html), descriptions(html)], JSON.stringify({ surface, ...shape })).toEqual([
          1, 1,
        ]);
      }
    }
    // The description owns the primitive; the ref line beside it is plain.
    const html = renderToStaticMarkup(
      inDrawer(header({ title: "T", refValue: "unc://proj/task/42", description: "The brief" })),
    );
    expect(html).toMatch(/<div[^>]*data-slot="drawer-description"[^>]*>The brief<\/div>/);
    // A visible title that is not text names the surface through an sr-only Title.
    const edit = renderToStaticMarkup(
      inDrawer(header({ title: createElement("input"), accessibleTitle: "Edit plan" })),
    );
    expect(edit).toContain("<h2>Edit plan</h2>");
    expect(edit).toContain("<span");
  });

  it("resolves the ref line from the identity's three states", () => {
    expect(resolveHeaderRef(undefined, "unc://p/task/1")).toBe("unc://p/task/1");
    expect(resolveHeaderRef("unc://p/task/2", "unc://p/task/1")).toBe("unc://p/task/2");
    expect(resolveHeaderRef(null, "unc://p/task/1")).toBeNull();
    const Probe = ({ identity }: { identity: string | null | undefined }) =>
      createElement("output", null, String(useHeaderRef(identity)));
    const seen = [undefined, "unc://p/task/2", null].map((identity) =>
      renderToStaticMarkup(
        createElement(
          RequestedRefContext.Provider,
          { value: "unc://p/task/1" },
          createElement(Probe, { identity }),
        ),
      ),
    );
    expect(seen).toEqual([
      "<output>unc://p/task/1</output>",
      "<output>unc://p/task/2</output>",
      "<output>null</output>",
    ]);

    const shown = (refValue: string | null | undefined) =>
      renderToStaticMarkup(inDrawer(header({ refValue }), "unc://proj/todo/7-1"));
    expect(shown(undefined)).toContain("unc://proj/todo/7-1");
    expect(shown("unc://proj/todo/7-2")).toContain("unc://proj/todo/7-2");
    expect(shown("unc://proj/todo/7-2")).not.toContain("unc://proj/todo/7-1");
    expect(shown(null)).not.toContain("unc://proj/todo/7-1");
  });

  it("keeps a dialog clear of the drawer it is rendered inside", () => {
    const dialog = renderToStaticMarkup(inDrawer(header({ surface: "dialog", title: "Plan" })));
    expect(dialog).not.toContain("unc://proj/todo/7-1");
    expect(dialog).not.toContain('data-slot="drawer-expand"');
    expect(dialog).toContain('data-slot="dialog-close"');
    expect(dialog).not.toContain('data-slot="drawer-close"');
    // Handed its own requested ref, a dialog shows that one.
    expect(
      renderToStaticMarkup(
        inDrawer(header({ surface: "dialog", requestedRef: "unc://proj/plan/3-1" })),
      ),
    ).toContain("unc://proj/plan/3-1");
    // A drawer header under a reset (every dialog's content) sees no drawer at all.
    const reset = renderToStaticMarkup(
      inDrawer(createElement(RefContextsReset, null, header({ title: "Plan" }))),
    );
    expect(reset).not.toContain("unc://proj/todo/7-1");
    expect(reset).not.toContain('data-slot="drawer-expand"');
    expect(reset).not.toContain("ref-header-close");
    const dialogSource = readFileSync("src/components/ui/dialog.tsx", "utf8");
    expect(dialogSource.match(/<RefContextsReset>\{children\}<\/RefContextsReset>/g)).toHaveLength(
      2,
    );
  });

  it("takes expand and the touch-only close from the drawer, explicit props first", () => {
    const html = renderToStaticMarkup(inDrawer(header({ title: "T" })));
    expect(html).toMatch(/<button[^>]*aria-label="Expand drawer"[^>]*data-slot="drawer-expand"/);
    expect(html).toMatch(
      /<button[^>]*aria-label="Close"[^>]*class="[^"]*ref-header-close-touch[^"]*"[^>]*data-slot="drawer-close"/,
    );
    const labelled = renderToStaticMarkup(
      inDrawer(
        header({
          expand: { expanded: true, onToggle: vi.fn(), label: "Collapse", mode: "drawer" },
        }),
      ),
    );
    expect(labelled).toMatch(
      /aria-label="Collapse drawer"[^>]*>.*?<span class="ref-header-label">Collapse<\/span>/,
    );
    const maximize = renderToStaticMarkup(
      header({
        surface: "dialog",
        expand: { expanded: false, onToggle: vi.fn(), mode: "maximize" },
      }),
    );
    expect(maximize).toContain('aria-label="Maximize"');
    expect(renderToStaticMarkup(inDrawer(header({ expand: false })))).not.toContain(
      "drawer-expand",
    );
    // Outside a `RefDrawerContent` there is no drawer to close or expand.
    const bare = renderToStaticMarkup(header({ title: "T" }));
    expect(bare).not.toContain("drawer-expand");
    expect(bare).not.toContain("ref-header-close");

    const css = readFileSync("src/app/components.css", "utf8");
    expect(css).toMatch(/\.ref-header \.ref-header-close-touch \{\s*display: none;/);
    expect(css).toMatch(
      /@media \(hover: none\) \{\s*\.ref-header \.ref-header-close-touch \{\s*display: grid;/,
    );
  });

  it("passes test ids, downloads and external targets through to the action", () => {
    const download = renderToStaticMarkup(
      createElement(RefHeaderAction, {
        label: "Download patch",
        href: "/api/patch",
        download: "change.patch",
        "data-testid": "diff-drawer-download-patch",
      }),
    );
    expect(download).toMatch(
      /<a\b(?=[^>]*href="\/api\/patch")(?=[^>]*download="change\.patch")(?=[^>]*data-testid="diff-drawer-download-patch")(?=[^>]*aria-label="Download patch")/,
    );
    const external = renderToStaticMarkup(
      createElement(RefHeaderAction, {
        label: "Open on GitHub",
        href: "https://github.com/o/r/commit/abc",
        external: true,
        "data-testid": "commit-drawer-sha-link",
      }),
    );
    expect(external).toMatch(
      /<a\b(?=[^>]*target="_blank")(?=[^>]*rel="noopener noreferrer")(?=[^>]*data-testid="commit-drawer-sha-link")/,
    );
    expect(external).toContain("lucide-arrow-up-right");
    const toggle = renderToStaticMarkup(
      createElement(RefHeaderAction, {
        label: "History",
        onClick: vi.fn(),
        pressed: true,
        labelled: true,
        "data-testid": "history-toggle",
      }),
    );
    expect(toggle).toMatch(
      /<button\b(?=[^>]*type="button")(?=[^>]*aria-pressed="true")(?=[^>]*class="[^"]*\bon\b)(?=[^>]*data-testid="history-toggle")/,
    );
    expect(toggle).toContain('<span class="ref-header-label">History</span>');
  });

  it("puts secondary actions behind one labelled ⋯ trigger", () => {
    const html = renderToStaticMarkup(
      createElement(RefHeaderMenu, { "data-testid": "plan-drawer-more" }),
    );
    expect(html).toMatch(
      /<button\b(?=[^>]*aria-label="More actions")(?=[^>]*data-testid="plan-drawer-more")(?=[^>]*class="[^"]*iconbtn size-7)/,
    );
    expect(html).toContain("lucide-ellipsis");
  });

  describe("RefDrawerContent expand state", () => {
    const shell = (props: Partial<Parameters<typeof RefDrawerContent>[0]>) => {
      const render = shallow.harness.mount();
      return (next: Partial<Parameters<typeof RefDrawerContent>[0]> = props) => {
        shallow.active = true;
        try {
          const root = render(() => RefDrawerContent({ children: null, ...next })) as ReactElement<{
            expanded: boolean;
            expandable: boolean;
            children: ReactNode;
          }>;
          const provider = jsxNodes<{ value?: RefDrawerContextValue; children?: ReactNode }>(
            root,
          ).find((node) => node.type === RefDrawerContext.Provider);
          return { root, context: provider?.props.value };
        } finally {
          shallow.active = false;
        }
      };
    };

    it("toggles on its own without the controlled pair", () => {
      const view = shell({});
      const first = view();
      expect(first.root.props.expanded).toBe(false);
      // The drawer's own corner expand stays off: the header holds it.
      expect(first.root.props.expandable).toBe(false);
      expect(first.context?.expandable).toBe(true);
      first.context?.setExpanded(true);
      const second = view();
      expect(second.root.props.expanded).toBe(true);
      expect(second.context?.expanded).toBe(true);
    });

    it("follows its props when controlled", () => {
      const onExpandedChange = vi.fn();
      const view = shell({ expanded: false, onExpandedChange });
      const first = view();
      first.context?.setExpanded(true);
      expect(onExpandedChange).toHaveBeenCalledWith(true);
      expect(view().root.props.expanded).toBe(false);
      const opened = view({ expanded: true, onExpandedChange });
      expect(opened.root.props.expanded).toBe(true);
      expect(opened.context?.expanded).toBe(true);
    });
  });
});
