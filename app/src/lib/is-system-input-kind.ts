import type { SystemInputKind } from "@/server/db/json-types";
import { SYSTEM_INPUT_CLASS } from "@/lib/system-input-kinds";

/** Recognize active input kinds at persisted-data and wire boundaries. */
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- persisted and wire values are narrowed at this boundary.
export function isSystemInputKind(value: unknown): value is SystemInputKind {
  return typeof value === "string" && Object.hasOwn(SYSTEM_INPUT_CLASS, value);
}
