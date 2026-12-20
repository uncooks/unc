import { CoverageChangedError } from "@/server/git/coverage-changed-error";

/** The publication fence's expected connection refusal is not a provider outage. */
// oxlint-disable-next-line typescript/no-restricted-types -- Catches can throw arbitrary values; narrow only the typed refusal.
export function publicationConnectionChangedReason(error: unknown): string | null {
  return error instanceof CoverageChangedError
    ? "Repository connection changed during publication"
    : null;
}
