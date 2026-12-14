import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  proposalContext: vi.fn(),
  openProposal: vi.fn(),
  openUpload: vi.fn(),
  toastError: vi.fn(),
  openUncRef: vi.fn(),
  projects: new Map<string, { accountSlug: string; projectSlug: string }>(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T>(callback: T) => callback,
    useRef: <T>(initial: T) => ({ current: initial }),
  };
});

vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({
      document: {
        proposalContext: { fetch: mocks.proposalContext },
        get: { fetch: vi.fn() },
        revisions: { fetch: vi.fn() },
      },
      task: {
        get: { fetch: vi.fn() },
        listAgents: { fetch: vi.fn() },
        resolveArtifactBySeq: { fetch: vi.fn() },
      },
    }),
  },
}));
vi.mock("@/contexts/route-entities", () => ({
  useRouteEntities: () => ({
    projectId: "route-project",
    projectSlug: "docs",
    taskId: "route-task",
  }),
}));
vi.mock("@/contexts/project-slugs", () => ({ useProjectSlugs: () => mocks.projects }));
vi.mock("@/contexts/settings-modal", () => ({
  useSettingsModal: () => ({ openProjectSettings: vi.fn() }),
}));
vi.mock("@/contexts/artifact-dialog", () => ({
  useArtifactDialogContext: () => ({ openUpload: mocks.openUpload }),
}));
vi.mock("@/contexts/memory-link", () => ({ useMemoryLinkContext: () => null }));
vi.mock("@/contexts/role-link", () => ({ useRoleLinkContext: () => null }));
vi.mock("@/contexts/unc-link", () => ({ useUncLink: () => ({ openUncRef: mocks.openUncRef }) }));
vi.mock("@/contexts/document-diff-drawer", () => ({
  useDocumentDiffDrawer: () => ({ openDocumentProposalDiff: mocks.openProposal }),
}));

import { useCustomLinkInterceptor, useOpenCustomLink } from "@/hooks/use-custom-link-interceptor";
import { parseCustomLink } from "@/lib/custom-link";

type Interceptor = ReturnType<typeof useCustomLinkInterceptor>;

class FakeElement {
  readonly classList: { contains: (name: string) => boolean };

  constructor(
    private readonly href: string,
    className = "",
  ) {
    this.classList = { contains: (name) => className.split(" ").includes(name) };
  }

  closest(selector: string): FakeElement | null {
    return selector === "a" ? this : null;
  }

  getAttribute(name: string): string | null {
    return name === "href" ? this.href : null;
  }
}

/** The `<code>` inside `a.md-code-ref`: the click lands on it, not the anchor. */
class FakeCodeElement extends FakeElement {
  constructor(private readonly anchor: FakeElement) {
    super("");
  }

  override closest(selector: string): FakeElement | null {
    return selector === "a" ? this.anchor : null;
  }
}

function useCapturedInterceptor(
  options: Parameters<typeof useCustomLinkInterceptor>[0],
): Interceptor {
  return useCustomLinkInterceptor(options);
}

async function click(interceptor: Interceptor, href: string) {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  interceptor.onClickCapture({
    target: new FakeElement(href),
    preventDefault,
    stopPropagation,
    metaKey: false,
    ctrlKey: false,
  } as never);
  await Promise.resolve();
  await Promise.resolve();
  return { preventDefault, stopPropagation };
}

describe("document proposal and upload custom links", () => {
  beforeEach(() => {
    vi.stubGlobal("Element", FakeElement);
    mocks.proposalContext.mockReset();
    mocks.openProposal.mockReset();
    mocks.openUpload.mockReset();
    mocks.toastError.mockReset();
    mocks.openUncRef.mockReset();
    mocks.projects = new Map();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves the canonical proposal and dispatches its persisted project and task", async () => {
    const proposalRef = "unc://docs/document/7/proposal/3";
    mocks.proposalContext.mockResolvedValue({ projectId: "stored-project", taskId: "stored-task" });
    const interceptor = useCapturedInterceptor({
      editable: false,
      projectId: "render-project",
      taskId: "render-task",
    });

    const { preventDefault, stopPropagation } = await click(interceptor, proposalRef);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(mocks.proposalContext).toHaveBeenCalledWith({
      proposalRef,
      contextProjectId: "render-project",
    });
    await vi.waitFor(() => {
      expect(mocks.openProposal).toHaveBeenCalledWith({
        projectId: "stored-project",
        taskId: "stored-task",
        proposalRef,
      });
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("opens an upload in the shared file dialog without resolving a document proposal", async () => {
    const interceptor = useCapturedInterceptor({ editable: false });
    const uploadId = "00000000-0000-4000-8000-000000000123";
    const { preventDefault, stopPropagation } = await click(interceptor, `upload://${uploadId}`);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(mocks.openUpload).toHaveBeenCalledExactlyOnceWith(uploadId);
    expect(mocks.proposalContext).not.toHaveBeenCalled();
    expect(mocks.openProposal).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("opens an inline code ref from a click on its code element", () => {
    const uploadId = "00000000-0000-4000-8000-000000000123";
    const code = new FakeCodeElement(new FakeElement(`upload://${uploadId}`, "md-code-ref"));
    for (const editable of [false, true]) {
      mocks.openUpload.mockReset();
      const interceptor = useCapturedInterceptor({ editable });
      const preventDefault = vi.fn();
      const stopPropagation = vi.fn();
      interceptor.onClickCapture({
        target: code,
        preventDefault,
        stopPropagation,
        metaKey: false,
        ctrlKey: false,
      } as never);

      expect(preventDefault).toHaveBeenCalledOnce();
      expect(stopPropagation).toHaveBeenCalledOnce();
      expect(mocks.openUpload).toHaveBeenCalledExactlyOnceWith(uploadId);
    }
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("does not open a drawer when proposal context cannot be authorized", async () => {
    const proposalRef = "unc://docs/document/7/proposal/3";
    mocks.proposalContext.mockRejectedValue(new Error("not found"));
    const interceptor = useCapturedInterceptor({ editable: false });

    const { preventDefault, stopPropagation } = await click(interceptor, proposalRef);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(stopPropagation).toHaveBeenCalledOnce();
    await vi.waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith("Could not open document proposal: not found", {
        description: proposalRef,
      });
    });
    expect(mocks.openProposal).not.toHaveBeenCalled();
  });

  it("opens a linked project's document in that project, without the acting task", () => {
    mocks.projects = new Map([
      ["host-project", { accountSlug: "acme", projectSlug: "docs" }],
      ["linked-project", { accountSlug: "acme", projectSlug: "web" }],
    ]);
    const { openCustomLink } = useOpenCustomLink({ projectId: "host-project", taskId: "task" });
    for (const href of ["unc://web/document/1", "unc://docs/document/1"]) {
      const link = parseCustomLink(href);
      if (!link) throw new Error(`unparsed ${href}`);
      openCustomLink(link, { metaKey: false, ctrlKey: false }, href);
    }
    expect(mocks.openUncRef.mock.calls).toEqual([
      [
        "unc://web/document/1",
        {
          projectId: "linked-project",
          actingTaskId: undefined,
          // The host task reviews revisions it wrote, in any project.
          reviewTask: { projectId: "host-project", taskId: "task" },
        },
      ],
      [
        "unc://docs/document/1",
        {
          projectId: "host-project",
          actingTaskId: "task",
          reviewTask: { projectId: "host-project", taskId: "task" },
        },
      ],
    ]);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
