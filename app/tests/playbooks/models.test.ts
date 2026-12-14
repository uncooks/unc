import { describe, expect, it } from "vitest";
import type { AdapterOption } from "@/lib/available-adapters";
import { resolveTierAgent } from "@/server/playbooks/models";
import { MANAGER_DEFAULT_AGENT } from "@/server/engine/manager";

const claude: AdapterOption = {
  id: "claude",
  name: "Claude",
  models: [
    { efforts: [], id: "claude-sonnet-5", family: "sonnet", version: "5", tier: "fast" },
    { efforts: [], id: "sonnet", family: "sonnet", resolvesTo: "claude-sonnet-5", tier: "fast" },
    { efforts: [], id: "fable", family: "fable", tier: "frontier" },
    { efforts: [], id: "opus", family: "opus", tier: "deep" },
    { efforts: [], id: "haiku", family: "haiku" },
  ],
};
const codex: AdapterOption = {
  id: "codex",
  name: "Codex",
  models: [
    { efforts: [], id: "gpt-6.1-sol", family: "sol", version: "6.1", tier: "deep" },
    { efforts: [], id: "luna", family: "luna" },
  ],
};
const opencode: AdapterOption = {
  id: "opencode",
  name: "OpenCode",
  models: [
    { efforts: [], id: "deepseek/deepseek-v4-pro", tier: "deep" },
    { efforts: [], id: "anthropic/opus", family: "anthropic/opus", tier: "deep" },
  ],
};
const untiered: AdapterOption = {
  id: "opencode",
  name: "OpenCode",
  models: [
    { efforts: [], id: "zai/glm-4.5v" },
    { efforts: [], id: "anthropic/claude-3-opus" },
  ],
};
const empty = (id: AdapterOption["id"]): AdapterOption => ({ id, name: id, models: [] });

describe("resolveTierAgent", () => {
  it("picks the advertised model of the requested tier, family alias first", () => {
    expect(resolveTierAgent([claude, codex], "frontier")).toEqual({
      type: "claude",
      model: "fable",
    });
    expect(resolveTierAgent([claude, codex], "deep")).toEqual({ type: "claude", model: "opus" });
    expect(resolveTierAgent([claude, codex], "fast")).toEqual({ type: "claude", model: "sonnet" });
  });

  it("follows catalog order across adapters", () => {
    expect(resolveTierAgent([codex, claude], "deep")).toEqual({ type: "claude", model: "opus" });
    expect(resolveTierAgent([opencode, codex], "deep")).toEqual({
      type: "opencode",
      model: "anthropic/opus",
    });
  });

  it("takes a concrete model when no alias of the tier is advertised", () => {
    expect(resolveTierAgent([codex], "deep")).toEqual({ type: "codex", model: "gpt-6.1-sol" });
  });

  it("uses the first model of the first adapter when nothing carries the tier", () => {
    expect(resolveTierAgent([untiered, codex], "fast")).toEqual({
      type: "opencode",
      model: "zai/glm-4.5v",
    });
    expect(resolveTierAgent([codex], "frontier")).toEqual({ type: "codex", model: "gpt-6.1-sol" });
  });

  it("skips adapters that advertise no models", () => {
    expect(resolveTierAgent([empty("opencode"), untiered], "deep")).toEqual({
      type: "opencode",
      model: "zai/glm-4.5v",
    });
    expect(resolveTierAgent([empty("opencode"), codex], "fast")).toEqual({
      type: "codex",
      model: "gpt-6.1-sol",
    });
  });

  it("uses the Manager's default without runtimes or models", () => {
    expect(resolveTierAgent([], "deep")).toEqual(MANAGER_DEFAULT_AGENT);
    expect(resolveTierAgent([empty("opencode"), empty("claude")], "fast")).toEqual(
      MANAGER_DEFAULT_AGENT,
    );
  });
});
