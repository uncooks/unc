import { canonicalCommandRequest } from "@/lib/browser-command";
import type { JsonObject } from "@/lib/json-value";

export function canonicalClientCommandPayload(payload: JsonObject): string {
  return canonicalCommandRequest({ ...payload, commandId: "" });
}
