interface ArtifactInvalidationEvent {
  id: string;
  payload: { type: string };
}

const ARTIFACT_CHANGE_EVENTS = new Set([
  "ArtifactCreated",
  "WebhookCheckCompleted",
  "WebhookMergeConflict",
  "WebhookMergeabilityChanged",
]);

/** Journal rows and catch-up through its cursor cannot invalidate restored artifacts. */
export function selectTaskArtifactInvalidation({
  events,
  journalHydrated,
  maxJournalEventId,
  seenEventIds,
}: {
  events: readonly ArtifactInvalidationEvent[];
  journalHydrated: boolean;
  maxJournalEventId: string | null;
  seenEventIds: ReadonlySet<string>;
}): { invalidateArtifacts: boolean; observedEventIds: string[] } {
  if (!journalHydrated) return { invalidateArtifacts: false, observedEventIds: [] };
  const observed = new Set<string>();
  let invalidateArtifacts = false;
  for (const event of events) {
    if (maxJournalEventId && event.id <= maxJournalEventId) continue;
    if (seenEventIds.has(event.id) || observed.has(event.id)) continue;
    observed.add(event.id);
    if (ARTIFACT_CHANGE_EVENTS.has(event.payload.type)) invalidateArtifacts = true;
  }
  return { invalidateArtifacts, observedEventIds: [...observed] };
}
