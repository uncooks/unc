import { currentSeedDefinitions, seedMessageFields } from "./groups/inbound";
import type { Group } from "./types";
export function assertSeedCoverage(groups: readonly Group[]): void {
  const expected = new Set(
    currentSeedDefinitions()
      .flatMap(seedMessageFields)
      // A disabled field delivers nothing, so the catalogue does not render it.
      .filter((field) => field.active)
      .map((field) => field.key),
  );
  const rendered = new Set(
    groups.flatMap((group) =>
      group.entries.flatMap((entry) =>
        entry.variants.flatMap((variant) => variant.loopFields ?? []),
      ),
    ),
  );
  const missing = [...expected].filter((key) => !rendered.has(key));
  const stale = [...rendered].filter((key) => !expected.has(key));
  if (missing.length || stale.length)
    throw new Error(
      `loop coverage:\n  missing: ${missing.join(", ")}\n  stale: ${stale.join(", ")}`,
    );
}
