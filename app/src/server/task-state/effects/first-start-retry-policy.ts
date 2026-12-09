/**
 * In-place re-arms a first-start spawn gets after transient `SpawnFailed`s.
 * The count lives in the effect payload; it is not the windowed restart budget.
 */
export const FIRST_START_TRANSIENT_RETRY_LIMIT = 3;
