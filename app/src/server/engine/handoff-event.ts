import { parseCanonicalReadRef, type CanonicalReadRef } from "./canonical-ref-owner";
import type { JsonValue } from "@/lib/json-value";
import type { events } from "@/server/db/schema";

type EventRow = typeof events.$inferSelect;

/**
 * Arguments and typed result metadata share the same reference classifier, for every MCP tool.
 * Task identities come only from typed metadata; raw ids in arguments are never references.
 */
export function handoffJournalReferences(payload: EventRow["payload"]) {
  const taskIds = new Set<string>();
  const refs = new Map<string, CanonicalReadRef & { canonicalRef: string }>();
  if (payload.type !== "McpToolCall") return { taskIds: [...taskIds], refs: [...refs.values()] };
  if (payload.entityRef && "taskDbId" in payload.entityRef) taskIds.add(payload.entityRef.taskDbId);
  for (const binding of payload.taskRefBindings ?? [])
    if (binding.taskDbId) taskIds.add(binding.taskDbId);
  const scan = (text: string) => {
    for (const match of text.matchAll(/unc:\/\/[^\s"'`\\<>{}\[\](),;:!?#]+/g)) {
      const value = match[0].replace(/\.+$/, "");
      const ref = parseCanonicalReadRef(value);
      if (ref) refs.set(value, { ...ref, canonicalRef: value });
    }
  };
  scan(payload.args);
  if (payload.entityRef && "sourceRef" in payload.entityRef && payload.entityRef.sourceRef)
    scan(payload.entityRef.sourceRef);
  // Decode JSON escapes before scanning nested strings; malformed retained arguments still get scanned.
  try {
    const pending: JsonValue[] = [JSON.parse(payload.args) as JsonValue];
    while (pending.length) {
      const value = pending.pop();
      if (typeof value === "string") scan(value);
      else if (Array.isArray(value)) pending.push(...value);
      else if (value && typeof value === "object") pending.push(...Object.values(value));
    }
  } catch {
    // Retained journals need no successful argument parse to protect canonical references.
  }
  return { taskIds: [...taskIds], refs: [...refs.values()] };
}

/** Classifying an event must not load provider composition into ordinary publication paths. */
export function isHandoffTranscriptEvent(
  row: Pick<EventRow, "eventType" | "dedupeKey" | "payload">,
) {
  const references = handoffJournalReferences(row.payload);
  return (
    childAdmissionIdFromDedupeKey(row.dedupeKey) !== null ||
    (row.payload.type === "McpToolCall" &&
      (references.taskIds.length > 0 || references.refs.length > 0)) ||
    (row.eventType === "ArtifactCreated" && row.dedupeKey?.endsWith(":source-event") === true) ||
    (row.eventType === "SystemInput" &&
      typeof row.dedupeKey === "string" &&
      row.dedupeKey.includes(":return:"))
  );
}

/** Retain this marker on pending inputs AND their consumed transcript rows. */
export function childAdmissionMarker(childAdmissionId: string, suffix: string) {
  if (!childAdmissionId || childAdmissionId.includes(":"))
    throw new Error("invalid child admission identity");
  return { data: { childAdmissionId }, dedupeKey: `child-admission:${childAdmissionId}:${suffix}` };
}

export function childAdmissionIdFromDedupeKey(dedupeKey: string | null | undefined): string | null {
  return dedupeKey?.match(/^child-admission:([^:]+):/)?.[1] ?? null;
}
