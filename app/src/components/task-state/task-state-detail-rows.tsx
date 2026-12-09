import { Fragment } from "react";

import { taskStateBadges, type TaskStateBadge } from "@/lib/task-state/presentation";
import type {
  TaskStatePresentationFacts,
  TaskStatePresentationInput,
} from "@/lib/task-state/presentation";

/**
 * The composite state as prose rows, for the right sidebar's TASK tooltip.
 *
 * The sidebar is 240px. The badge row wrapped to three lines of pills and the
 * revision reference to three more, above an agent list they pushed below the
 * fold — so the pane keeps the dot alone and everything else lives here, where
 * it costs no width until asked for.
 *
 * **The `mode` badge group is split back into what it actually holds.**
 * `taskStateBadges` funnels four different things into that one group — the
 * closure cause, the plan gate, the assess mode, then the `mode` set members —
 * so a row labelled "Mode" was showing "PR merged", which is a closure cause.
 * As coloured pills nobody noticed; as a labelled row the name has to be true.
 * The split reads the key namespaces the mapping already stamps
 * (`closure:`, `plan_gate:`, `assess_mode:`), so the vocabulary stays owned by
 * `presentation.ts` and this file only decides what to call each bucket.
 */
const ROWS = [
  { key: "attention", label: "Needs attention", match: inGroup("attention") },
  { key: "activity", label: "Activity", match: inGroup("activity") },
  { key: "outcome", label: "Outcome", match: hasPrefix("closure:") },
  { key: "plan", label: "Plan", match: hasPrefix("plan_gate:") },
  { key: "review", label: "Review", match: hasPrefix("assess_mode:") },
  { key: "mode", label: "Mode", match: bareModeMember },
] as const;

function inGroup(group: TaskStateBadge["group"]) {
  return (badge: TaskStateBadge) => badge.group === group;
}

function hasPrefix(prefix: string) {
  return (badge: TaskStateBadge) => badge.key.startsWith(prefix);
}

/** A `mode` badge that is a real `mode` set member — the derived ones are all
 *  namespaced, so anything unprefixed is the axis itself. */
function bareModeMember(badge: TaskStateBadge): boolean {
  return badge.group === "mode" && !badge.key.includes(":");
}

export function TaskStateDetailRows({
  state,
  facts,
}: {
  state: TaskStatePresentationInput;
  facts?: TaskStatePresentationFacts;
}) {
  const badges = taskStateBadges(state, facts);
  const rows = ROWS.map((row) => ({
    key: row.key,
    label: row.label,
    value: badges
      .filter(row.match)
      .map((badge) => badge.label)
      .join(", "),
  })).filter((row) => row.value.length > 0);

  return (
    // A two-column grid, not a stack of flex rows: the labels differ in width,
    // so per-row flex left every value starting at its own x and the column read
    // as ragged. `auto` sizes the label column to the widest label once, and
    // every value shares one left edge — which is the edge you scan.
    <dl className="grid max-w-[18rem] grid-cols-[auto_1fr] gap-x-2 gap-y-1 font-mono text-11 leading-tight">
      {rows.map((row) => (
        <Fragment key={row.key}>
          <dt className="opacity-60">{row.label}:</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{row.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}
