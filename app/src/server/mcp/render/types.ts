import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { ResolvedMcpSession } from "../session";

export type McpPresentationMode = "text" | "machine";
/** Non-wire hints: never included in machine output or invocation receipts. */
export type ToolPresentation = JsonObject;
export type ToolRenderer = (
  data: JsonValue,
  session: ResolvedMcpSession,
  presentation?: ToolPresentation,
) => string;
export type ToolRenderers = Partial<Record<string, ToolRenderer>>;
