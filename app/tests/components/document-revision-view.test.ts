import { cloneElement, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * A revision is the body verbatim, so the view renders it once as one
 * document: no anchor list and no per-section wrappers. The section strip
 * reads headings from the rendered body in the browser, so it is absent from
 * server markup.
 *
 * The query and the link interceptor are stubbed — both reach for providers
 * that are absent here, and neither is what this pins.
 */
const revisionQuery = vi.fn();
// The upload owner calls tRPC for deletes; the view under test sends nothing.
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => null,
}));
vi.mock("@/components/providers", () => ({
  trpc: { document: { revision: { useQuery: revisionQuery } } },
}));
vi.mock("@/contexts/task-navigation", () => ({
  useTaskNavigation: () => null,
  useInPlaceTaskNavigate: () => null,
}));
vi.mock("@/hooks/use-custom-link-interceptor", () => ({
  useCustomLinkInterceptor: () => ({
    effectiveProjectId: "p1",
    effectiveTaskId: "t1",
    onClickCapture: () => undefined,
    onTouchStartCapture: () => undefined,
    onTouchEndCapture: () => undefined,
    onTouchMoveCapture: () => undefined,
  }),
}));

// The page renders without a slot; a drawer case sets one. Mocked rather than
// provided so the direct-call case below can run the hook outside a render.
const headerSlot = vi.fn<
  () => import("@/components/document-header-slot").DocumentHeaderSlot | null
>(() => null);
vi.mock("@/components/document-header-slot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/document-header-slot")>()),
  useDocumentHeaderSlot: headerSlot,
}));
// The drawer header's Title and Description need Vaul's root; plain elements here.
vi.mock("@/components/ui/drawer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/ui/drawer")>()),
  DrawerTitle: ({ children }: { children?: ReactNode }) => createElement("h2", null, children),
  DrawerDescription: ({
    asChild,
    children,
    className,
  }: {
    asChild?: boolean;
    children?: ReactNode;
    className?: string;
  }) =>
    asChild && isValidElement<{ "data-slot"?: string }>(children)
      ? cloneElement(children, { "data-slot": "drawer-description" })
      : createElement("p", { className, "data-slot": "drawer-description" }, children),
}));

const { DocumentRevisionView } = await import("@/components/document-revision-view");

type Props = Parameters<typeof DocumentRevisionView>[0];

function render(extra: Partial<Props> = {}) {
  return renderToStaticMarkup(
    createElement(DocumentRevisionView, {
      projectId: "p1",
      documentId: "doc-1",
      revisionId: "revision_exact",
      actingTaskId: "t1",
      ...extra,
    }),
  );
}

describe("DocumentRevisionView", () => {
  it("renders the whole revision body as one document", () => {
    revisionQuery.mockReturnValue({
      isLoading: false,
      error: null,
      data: {
        title: "Handbook",
        body: "## Stable\n\nOld content.\n\n## Next\n\nMore.",
        backing: { kind: "native" },
        access: { read: true, edit: false, reason: "read_only" },
        retention: { pinned: false, reasons: [] },
        resultRef: "unc://web/document/7-1",
      },
    });
    const html = render();
    expect(revisionQuery).toHaveBeenCalledWith(
      {
        projectId: "p1",
        documentId: "doc-1",
        revisionId: "revision_exact",
        actingTaskId: "t1",
      },
      { enabled: true },
    );
    expect(html).toContain("Handbook");
    expect(html).toContain("Historical revision");
    expect(html).toContain('data-testid="document-revision-body"');
    expect(html).toContain('<h2 data-line="1" data-line-end="1">Stable</h2>');
    expect(html).toContain('<h2 data-line="5" data-line-end="5">Next</h2>');
    expect(html).toContain("Old content.");
    expect(html).toContain("More.");
    expect(html.match(/class="md-prose"/g)).toHaveLength(1);
    expect(html).not.toContain("Revision sections");
    expect(html).not.toContain('id="section-');
  });

  it("renders a caller-loaded current revision without the history badge", () => {
    revisionQuery.mockClear();
    revisionQuery.mockReturnValue({ isLoading: true, error: null, data: undefined });
    const html = render({
      current: true,
      action: createElement("button", { type: "button" }, "Edit"),
      snapshot: {
        title: "Live handbook",
        body: "Current content.",
        backing: { kind: "native" },
        access: { read: true, edit: true, reason: "source_task" },
        retention: { pinned: false, reasons: [] },
        resultRef: "unc://web/document/7-2",
      },
    });
    expect(revisionQuery).toHaveBeenCalledWith(expect.anything(), { enabled: false });
    expect(html).toContain("Live handbook");
    expect(html).toContain("Current content.");
    expect(html).toContain(">Edit</button>");
    expect(html).not.toContain("Historical revision");
    expect(html).not.toContain("Select any part of the document to comment on it.");
  });

  it("keys the loaded review and surface-note lifetime by exact revision", () => {
    revisionQuery.mockReturnValue({ isLoading: false, error: null, data: undefined });
    const snapshot: NonNullable<Props["snapshot"]> = {
      title: "Handbook",
      body: "Revision content.",
      backing: { kind: "native" },
      access: { read: true, edit: true, reason: "source_task" },
      retention: { pinned: false, reasons: [] },
      resultRef: "unc://web/document/7-1",
    };
    const props: Props = {
      projectId: "p1",
      documentId: "doc-1",
      revisionId: "first",
      snapshot,
    };
    const first = DocumentRevisionView(props);
    const second = DocumentRevisionView({
      ...props,
      revisionId: "second",
      snapshot: { ...snapshot, resultRef: "unc://web/document/7-2" },
    });
    expect(first.key).toBe("unc://web/document/7-1");
    expect(second.key).toBe("unc://web/document/7-2");
  });

  describe("in a document drawer", () => {
    const snapshot: NonNullable<Props["snapshot"]> = {
      title: "Handbook",
      body: "Revision content.",
      backing: { kind: "native" },
      access: { read: true, edit: true, reason: "source_task" },
      retention: { pinned: false, reasons: [] },
      resultRef: "unc://web/document/7-3",
    };
    const details = createElement("section", { "data-testid": "document-meta-panel" });
    const renderIn = (slot: { exactRevision?: boolean }, props: Partial<Props> = {}) => {
      headerSlot.mockReturnValue({ belowHeader: details, ...slot });
      try {
        return renderToStaticMarkup(
          createElement(DocumentRevisionView, {
            projectId: "p1",
            documentId: "doc-1",
            revisionId: "r3",
            ...props,
          }),
        );
      } finally {
        headerSlot.mockReturnValue(null);
      }
    };
    const headers = (html: string) => html.match(/data-slot="ref-header"/g)?.length ?? 0;

    it("renders one shared header above the Details panel, naming the live document", () => {
      revisionQuery.mockReturnValue({ isLoading: false, error: null, data: undefined });
      const html = renderIn({}, { snapshot, current: true });
      expect(headers(html)).toBe(1);
      expect(html).not.toContain("<h1");
      expect(html).toContain('<h2><span data-testid="document-view-title">Handbook</span></h2>');
      expect(html).toContain('data-copy-ref="unc://web/document/7"');
      expect(html.indexOf('data-slot="ref-header"')).toBeLessThan(
        html.indexOf('data-testid="document-meta-panel"'),
      );
    });

    it("names a held or exact revision by its exact ref", () => {
      revisionQuery.mockReturnValue({ isLoading: false, error: null, data: undefined });
      const held = renderIn({}, { snapshot, current: false });
      expect(held).toContain('data-copy-ref="unc://web/document/7-3"');
      expect(held).toContain("Historical revision");
      const exact = renderIn({ exactRevision: true }, { snapshot, current: true });
      expect(exact).toContain('data-copy-ref="unc://web/document/7-3"');
      expect(exact).not.toContain("Historical revision");
    });

    it("keeps the kind-only header in its loading and not-found returns", () => {
      revisionQuery.mockReturnValue({ isLoading: true, error: null, data: undefined });
      const loading = renderIn({});
      expect(headers(loading)).toBe(1);
      expect(loading).toMatch(/data-slot="ref-header-kind"[^>]*>.*?<h2>Document<\/h2>/);
      expect(loading).toContain('data-testid="document-meta-panel"');
      revisionQuery.mockReturnValue({
        isLoading: false,
        error: { message: "Revision not found" },
        data: undefined,
      });
      const missing = renderIn({});
      expect(headers(missing)).toBe(1);
      expect(missing).toContain("Revision not found");
    });
  });

  it("reports a missing revision instead of an empty page", () => {
    revisionQuery.mockReturnValue({
      isLoading: false,
      error: { message: "Revision not found" },
      data: undefined,
    });
    const html = render();
    expect(html).toContain('role="alert"');
    expect(html).toContain("Revision not found");
  });
});
