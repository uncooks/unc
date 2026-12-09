import type { JsonValue } from "@/lib/json-value";
import type { ResolvedMcpSession } from "../session";
import { coreRenderers } from "./core";
import { coordinationRenderers } from "./coordination";
import { readsRenderers } from "./reads";
import { memoryRenderers } from "./memory";
import { renderGeneric } from "./generic";
import type { ToolPresentation, ToolRenderers } from "./types";

/** Reject duplicate tool renderer names across package maps. */
export function mergeToolRenderers(...packages: ToolRenderers[]): ToolRenderers {
  const merged: ToolRenderers = {};
  for (const entries of packages) {
    for (const [name, renderer] of Object.entries(entries)) {
      if (Object.hasOwn(merged, name)) throw new Error(`Duplicate MCP tool renderer: ${name}`);
      merged[name] = renderer;
    }
  }
  return merged;
}
const renderers = mergeToolRenderers(
  coreRenderers,
  coordinationRenderers,
  readsRenderers,
  memoryRenderers,
);

export function renderToolResult(
  toolName: string,
  data: JsonValue,
  session: ResolvedMcpSession,
  presentation?: ToolPresentation,
): string {
  return renderers[toolName]?.(data, session, presentation) ?? renderGeneric(data);
}
