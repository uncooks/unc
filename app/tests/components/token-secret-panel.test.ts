/**
 * The client-setup steps in the reveal-once token panel. The vitest
 * environment is "node", so this server-renders the markup and walks the
 * element tree to fire the copy button's handler directly.
 */

import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { ClientSetupSteps } from "@/app/(app)/account/_components/token-secret-panel";
import { UNC_SKILL_INSTALL_PROMPT, UNC_SKILL_URL } from "@/lib/unc-skill";

interface Props {
  children?: ReactNode;
  "data-testid"?: string;
  onClick?: () => void;
}

/** Expands plain function components (none here use hooks) into host elements. */
function expand(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expand);
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<Props>;
  if (typeof element.type === "function") {
    return expand((element.type as (props: Props) => ReactNode)(element.props));
  }
  const children: ReactNode = element.props.children;
  return { ...element, props: { ...element.props, children: expand(children) } };
}

function findByTestId(node: ReactNode, testId: string): ReactElement<Props> | undefined {
  if (Array.isArray(node)) {
    for (const child of node as ReactNode[]) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<Props>;
  if (element.props["data-testid"] === testId) return element;
  return findByTestId(element.props.children, testId);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ClientSetupSteps", () => {
  const steps = createElement(ClientSetupSteps, {
    mcpSnippet: "claude mcp add --transport http unc https://example.test/mcp",
    mcpHelp: "Run this command.",
  });

  it("renders the MCP step followed by the paste-into-your-agent skill step", () => {
    const html = renderToStaticMarkup(steps);
    expect(html).toContain("1. Register the MCP server.");
    expect(html).toContain("2. Install the unc skill. Paste this into your agent.");
    expect(html).toContain(UNC_SKILL_URL);
    expect(html.indexOf("settings-token-mcp-step")).toBeLessThan(
      html.indexOf("settings-token-skill-step"),
    );
    expect(UNC_SKILL_INSTALL_PROMPT).toContain(UNC_SKILL_URL);
    expect(UNC_SKILL_INSTALL_PROMPT).toContain("adapt it");
  });

  it("copies exactly the install instruction", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const button = findByTestId(expand(steps), "settings-token-skill-step-copy");
    expect(button?.props.onClick).toBeTypeOf("function");
    button?.props.onClick?.();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(UNC_SKILL_INSTALL_PROMPT);
    });
  });
});
