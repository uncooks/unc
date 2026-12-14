import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The pre-push hook timeout is stored in seconds and edited in minutes, and
 * only a project with a repository has pushes to time.
 */
const project = {
  id: "p1",
  nudgeOnMergeConflict: true,
  prePushHookTimeoutSeconds: 1800,
  repoUrl: "https://github.com/o/r" as string | null,
};

vi.mock("@/hooks/use-project-setting", () => ({
  useProjectSetting: <T>(_id: string, _key: string, value: T) => ({
    value,
    asyncProps: { "data-async": "idle" },
    set: () => Promise.resolve({ ok: true }),
  }),
}));

vi.mock("@/components/providers", () => ({
  trpc: {
    useUtils: () => ({ project: { get: { invalidate: () => Promise.resolve() } } }),
    project: {
      get: { useQuery: () => ({ data: project, isLoading: false }) },
      update: { useMutation: () => ({ mutate: () => undefined, isPending: false }) },
    },
  },
}));

vi.mock("@/components/project-settings-rules", () => ({
  ProjectSettingsRuleSections: () => null,
}));

const { ProjectSettingsBehavior } = await import("@/components/project-settings-behavior");

function render(repoUrl: string | null): string {
  project.repoUrl = repoUrl;
  return renderToStaticMarkup(createElement(ProjectSettingsBehavior, { projectId: "p1" }));
}

describe("project settings: pre-push hook timeout", () => {
  it("shows the stored timeout in minutes with the 1 to 120 bounds", () => {
    const html = render("https://github.com/o/r");
    expect(html).toContain("Pre-push hook timeout");
    expect(html).toContain('id="behavior-pre-push-timeout"');
    expect(html).toContain('value="30"');
    expect(html).toContain('min="1"');
    expect(html).toContain('max="120"');
  });

  it("omits it for a project with no repository", () => {
    expect(render(null)).not.toContain("behavior-pre-push-timeout");
  });
});
