import { createElement, type PropsWithChildren } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetched: false,
  fetching: true,
  fetchedInDocument: false,
  target: vi.fn(),
  freshness: vi.fn(() => ({ isConfirmed: () => false })),
}));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({}),
}));
vi.mock("@trpc/react-query", () => ({ getQueryKey: () => [["task", "getValidationTarget"]] }));
vi.mock("@/lib/client-cache/query-state", () => ({
  wasClientQueryFetched: () => mocks.fetchedInDocument,
}));
vi.mock("@/hooks/use-task-slice-freshness", () => ({ useTaskSliceFreshness: mocks.freshness }));
// The upload owner calls tRPC for deletes; the view under test sends nothing.
vi.mock("@/hooks/use-composer-upload-ownership", () => ({
  useComposerUploadOwnership: () => null,
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ task: {} }),
    project: { get: { useQuery: () => ({ data: { repoUrl: null, defaultBranch: null } }) } },
    task: {
      taskMetaSlice: { useQuery: () => ({ data: undefined }) },
      getValidationTarget: { useQuery: mocks.target },
      answerValidationFinding: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
      actOnValidationFinding: { useMutation: () => ({ isPending: false, mutate: vi.fn() }) },
    },
  },
}));
vi.mock("@/components/unc-ref-state", () => ({
  useRefQueryState: () => ({ state: "ready", retry: vi.fn() }),
  RefDrawerState: () => null,
  UNC_REF_DRAWER_CONTENT_CLASS: "drawer",
}));
vi.mock("@/components/ui/drawer", () => {
  const box = ({ children }: PropsWithChildren) => createElement("div", null, children);
  return {
    DrawerClose: box,
    DrawerContent: box,
    DrawerDescription: box,
    DrawerHeader: box,
    DrawerTitle: box,
  };
});
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children }: PropsWithChildren) => createElement("div", null, children),
}));
vi.mock("@/components/markdown-view", () => ({
  MarkdownView: ({ value }: { value: string }) => createElement("div", null, value),
}));
vi.mock("@/components/prose-input", () => ({ ProseInput: () => null }));
vi.mock("@/contexts/project-slugs", async (original) => ({
  ...(await original<typeof import("@/contexts/project-slugs")>()),
  useProjectSlug: () => "other",
}));

import { ValidationFindingsBody } from "@/components/validation-findings";

beforeEach(() => {
  mocks.fetched = false;
  mocks.fetching = true;
  mocks.fetchedInDocument = false;
  mocks.freshness.mockClear();
  mocks.target.mockReset().mockImplementation(() => targetRead());
});
/** The target read, with its data overridden where a case needs to. */
function targetRead(data: { selectedValidationId?: string | null; passes?: object[] } = {}) {
  return {
    isSuccess: true,
    isFetchedAfterMount: mocks.fetched,
    isFetching: mocks.fetching,
    data: {
      target: { kind: "plan", canActOnFindings: true },
      selectedValidationId: null,
      passes: [],
      all: [
        {
          id: "finding",
          ref: "unc://other/validation/12/3",
          severity: "MAJOR",
          title: "Cross-task finding",
          detail: "Needs a decision",
          path: null,
          note: null,
          status: "open",
          closedReason: null,
          decision: null,
          decisionStatus: "pending",
          proposal: "Allow the change?",
          options: ["Allow the change", "Keep the scope"],
        },
      ],
      ...data,
    },
  };
}
const render = () =>
  renderToStaticMarkup(
    createElement(ValidationFindingsBody, {
      projectId: "other-project",
      taskId: "other-task",
      selection: { validationId: "validation" },
    }),
  );
function control(html: string, testId: string) {
  return new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];
}
describe("cross-task validation drawer confirmation", () => {
  it("enables answer and owner-action controls after the target read without validationSlice", () => {
    const held = render();
    expect(control(held, "finding-decision-option")).toContain('disabled=""');
    expect(control(held, "finding-decision-own")).toContain('disabled=""');
    expect(control(held, "finding-owner-action-trigger")).toContain('disabled=""');
    mocks.fetched = true;
    mocks.fetching = false;
    const confirmed = render();
    expect(confirmed.match(/data-testid="finding-decision-option"/g)).toHaveLength(2);
    expect(control(confirmed, "finding-decision-option")).toBeDefined();
    expect(control(confirmed, "finding-decision-option")).not.toContain('disabled=""');
    expect(control(confirmed, "finding-decision-own")).not.toContain('disabled=""');
    expect(control(confirmed, "finding-owner-action-trigger")).toBeDefined();
    expect(control(confirmed, "finding-owner-action-trigger")).not.toContain('disabled=""');
    expect(mocks.freshness).toHaveBeenLastCalledWith({
      projectId: "",
      taskId: "",
      paths: ["task.validationSlice"],
    });
  });
  it("keeps remounted drawer controls confirmed by the earlier document read", () => {
    mocks.fetching = false;
    mocks.fetchedInDocument = true;
    expect(control(render(), "finding-decision-own")).not.toContain('disabled=""');
  });
});

describe("validation drawer header", () => {
  const pass = {
    id: "pass-12",
    number: 12,
    attempt: 1,
    purpose: "plan",
    status: "completed",
    completedAt: null,
    summary: null,
    findings: [],
  };
  const withPasses = (selectedValidationId: string | null) => {
    mocks.target.mockReturnValue(targetRead({ selectedValidationId, passes: [pass] }));
  };

  it("names the selected pass by its validation ref", () => {
    withPasses("pass-12");
    const html = render();
    expect(html).toContain('data-copy-ref="unc://other/validation/12"');
    expect(html).not.toContain("All passes");
  });

  it("names no ref for All passes, which is no single pass", () => {
    withPasses(null);
    const html = render();
    expect(html).not.toContain("data-copy-ref");
    expect(html).toContain("<span>All passes</span>");
  });
});
