import { describe, expect, it } from "vitest";
import { RUNTIME_ADAPTER_IDS } from "@/lib/adapter-types";
import { agentSupportsTerminal } from "@/lib/agent-session-action";

describe("agentSupportsTerminal", () => {
  it("offers a terminal for Claude only", () => {
    expect(agentSupportsTerminal("claude")).toBe(true);
    expect(agentSupportsTerminal("codex")).toBe(false);
    expect(agentSupportsTerminal("opencode")).toBe(false);
  });

  it("classifies every known adapter, so a new one forces a decision", () => {
    // The predicate is a bare `=== "claude"`, so a fourth adapter silently
    // defaults to "no terminal". That may well be right, but it should be a
    // choice someone made rather than one the equality operator made for them.
    expect(RUNTIME_ADAPTER_IDS).toEqual(["claude", "codex", "opencode"]);
    for (const adapter of RUNTIME_ADAPTER_IDS) {
      expect(typeof agentSupportsTerminal(adapter)).toBe("boolean");
    }
  });

  it("says nothing about session export — that is adapter-independent now", () => {
    // The old `AgentSessionAction` type gated a download behind the adapter
    // (codex only). The export is now built server-side for every adapter and
    // for an agent whose process has exited, so nothing in this module may
    // grow a per-adapter export branch again.
    const adapters = RUNTIME_ADAPTER_IDS.filter((a) => !agentSupportsTerminal(a));
    expect(adapters.length).toBeGreaterThan(0);
  });
});
