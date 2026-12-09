import { createElement } from "react";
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
