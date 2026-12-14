import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const params = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useParams: () => params.value,
}));

import { AppShellSkeleton } from "@/components/app-shell-skeleton";
import { RightSidebarProvider, SidebarProvider } from "@/components/ui/sidebar";

// The vitest environment is "node" with no DOM, so these assert on the
// server-rendered markup, which is also what the bootstrap wait paints first.
function render(): string {
  return renderToStaticMarkup(
    createElement(
      SidebarProvider,
      { defaultWidth: 320 },
      createElement(RightSidebarProvider, { defaultWidth: 300 }, createElement(AppShellSkeleton)),
    ),
  );
}

beforeEach(() => {
  params.value = {};
});

describe("AppShellSkeleton", () => {
  it("draws the whole shell on a task route", () => {
    params.value = { accountSlug: "acme", projectSlug: "app", taskNumber: "12" };
    const html = render();

    expect(html).toContain("--sidebar-width:320px");
    expect(html).toMatch(
      /data-slot="sidebar"[^>]*data-side="left"|data-side="left"[^>]*data-slot="sidebar"/,
    );
    expect(html).toContain('data-testid="client-cache-loading"');
    expect(html).toContain('data-slot="sidebar-inset"');
    expect(html).toContain('data-variant="chat"');
    expect(html).not.toContain('data-testid="app-loading-mark"');
    // The right dock at the provider's width.
    expect(html).toContain("width:300px");
    expect(html).toContain("rside-body");
    expect(html).not.toMatch(/contenteditable|<input|<textarea/);
  });

  it("puts the brand mark in the main column and no right dock elsewhere", () => {
    params.value = { accountSlug: "acme", projectSlug: "app" };
    const html = render();

    expect(html).toContain('data-testid="client-cache-loading"');
    expect(html).toContain('data-testid="app-loading-mark"');
    expect(html).not.toContain('data-variant="chat"');
    expect(html).not.toContain("rside-body");
    expect(html).not.toContain("width:300px");
  });
});
