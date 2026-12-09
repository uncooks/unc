const ENVELOPE_KINDS = {
  "task.list": "list",
  "task.listDone": "done",
  "search.everything": "search",
  "task.snapshot": "snapshot",
  "task.childrenSlice": "references",
} as const;

export type TaskEntityEnvelopeKind = (typeof ENVELOPE_KINDS)[keyof typeof ENVELOPE_KINDS];

/** Every normalized membership has one persistence representation. */
export function taskEntityEnvelopeKind(path: string | null): TaskEntityEnvelopeKind | null {
  return path && Object.hasOwn(ENVELOPE_KINDS, path)
    ? ENVELOPE_KINDS[path as keyof typeof ENVELOPE_KINDS]
    : null;
}
