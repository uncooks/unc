import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/**
 * The cleanup-command row lives behind the repository gate.
 *
 * A repo-less project's agents work in a scratch workspace: there is no build
 * to clean and no worktree to clean it in, so offering the field would be an
 * setting that silently does nothing. The gate is one boolean and easy to lose
 * in a refactor, which is why it is pinned here rather than left to review.
 */
const project = {
  id: "p1",
  cleanupCommand: "cargo clean",
  nudgeOnMergeConflict: true,
  autoResumeOnQuota: true,
  taskDataRetentionDays: 30,
  validatorMaxTodos: 2,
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

const { ProjectSettingsLimits } = await import("@/components/project-settings-limits");

function render(repoUrl: string | null): string {
  project.repoUrl = repoUrl;
  return renderToStaticMarkup(createElement(ProjectSettingsLimits, { projectId: "p1" }));
}

describe("project settings: cleanup command row", () => {
  it("renders the field, its stored value and the suggested command for a repo project", () => {
    const html = render("https://github.com/o/r");
    expect(html).toContain("limits-cleanup-command");
    expect(html).toContain("Cleanup command");
    expect(html).toContain("cargo clean");
    // The placeholder is where a user learns what this is supposed to look like.
    expect(html).toContain("pnpm -C app clean");
  });

  it("omits it for a project with no repository", () => {
    const html = render(null);
    expect(html).not.toContain("limits-cleanup-command");
    // The rest of the panel is still there — this is a gate, not a blank tab.
    expect(html).toContain("Clear stale tasks");
  });
});
