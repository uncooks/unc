// The registered-tool scanner shared by the MCP tool catalogue
// (`render-mcp-tools.ts`) and the mutation inventory test. It reads the
// modules `register-tools.ts` wires in and finds every tool name they
// register, including the channel tools registered from a `[name, operation]`
// tuple rather than a literal `registerTool("…")` call.
import fs from "node:fs";
import path from "node:path";

const MCP_DIR = path.join(import.meta.dirname, "..", "..", "src", "server", "mcp");

/** Registration modules outside `tools/` that `register-tools.ts` wires in. */
const SHARED_MODULES = ["channel-tools.ts", "composer-tools.ts"] as const;

export interface ToolModuleSource {
  /** Path relative to `src/server/mcp`, e.g. `tools/coordinator.ts`. */
  module: string;
  source: string;
}

export function captures(source: string, expression: RegExp): string[] {
  return [...source.matchAll(expression)].map((match) => match[1] ?? "").sort();
}

/** Every module whose registrations reach `registerMcpTools`, in path order. */
export function toolModuleSources(): ToolModuleSource[] {
  const registry = fs.readFileSync(path.join(MCP_DIR, "register-tools.ts"), "utf8");
  const tools = [...new Set(captures(registry, /from\s+["']\.\/tools\/([^"']+)["']/g))].map(
    (name) => `tools/${name}.ts`,
  );
  return [...tools, ...SHARED_MODULES].sort().map((module) => ({
    module,
    source: fs.readFileSync(path.join(MCP_DIR, module), "utf8"),
  }));
}

/** All registration modules as one text, for whole-surface scans. */
export function toolSources(): string {
  return toolModuleSources()
    .map(({ source }) => source)
    .join("\n");
}

/** Tool names registered in `source`, one entry per registration site. */
export function registeredToolNames(source: string): string[] {
  return [
    ...captures(source, /registerTool\(\s*["']([^"']+)["']/g),
    ...captures(source, /\[\s*["']([^"']+)["'],\s*["'](?:readChannel|listParticipants)["']\s*\]/g),
  ].sort();
}

/** Tool name → the modules registering it, in path order. */
export function registeredToolModules(
  modules: readonly ToolModuleSource[] = toolModuleSources(),
): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const { module, source } of modules) {
    for (const name of new Set(registeredToolNames(source))) {
      byName.set(name, [...(byName.get(name) ?? []), module]);
    }
  }
  return byName;
}
