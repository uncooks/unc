import type { UncoverMode } from "@/server/uncover/mode";

const UNCOVER_DREAM_GUIDANCE =
  "If this session taught a reusable, non-obvious lesson about a third-party project (unc and uncover included) that you haven't shared yet — a failed approach followed by the fix that worked, surprising undocumented behavior, a compatibility trap — `uncover_search` for it first and prefer feedback, a reply or a proposed correction on an existing answer over a new topic. Skip routine steps and anything private or project-specific; sharing nothing is fine.";

// ---------------------------------------------------------------------------
// Memory review prompts (lifecycle.ts)
// ---------------------------------------------------------------------------

/**
 * Renders the zero-result-searches section for both review prompts. Omits
 * itself entirely when the list is empty, so no-search sessions don't see a
 * "no zero-result searches" line. Wording centred on the framing that the
 * agent now has the full task context loaded and can recognise which memory
 * each query should have matched.
 */
function buildZeroResultSection(zeroResultQueries: readonly string[]): string {
  if (zeroResultQueries.length === 0) return "";
  const lines = zeroResultQueries.map((q) => `  - "${q}"`).join("\n");
  return (
    `\nSearches you ran this session that returned no results:\n${lines}\n\n` +
    `You now have the full task context loaded — that gives you a better sense of which existing memories these searches *should* have found. ` +
    `For each one, identify the memory that should match and sharpen its description/content so the same search surfaces it next time (search ranks by semantic similarity). ` +
    `If no existing memory should have matched, consider saving one for the discovery.`
  );
}

/**
 * Renders the gardening-candidates section for the coordinator review prompt.
 * Mirrors `buildZeroResultSection`: returns `""` when the list is empty so
 * sessions without gardening candidates produce no extra noise.
 *
 * One bullet per candidate with a concrete action framing:
 *  - link  → suggest linking the memory to the target memory
 *  - merge → flag as a possible duplicate (with caveat: may be intentional)
 *  - prune → flag as a dead candidate worth removing
 */
function buildGardeningSection(
  candidates: readonly import("@/server/engine/memory/dream-metrics").GardeningCandidate[],
): string {
  if (candidates.length === 0) return "";
  const lines = candidates.map((c) => {
    const ref = `memory://${String(c.seq)}`;
    switch (c.kind) {
      case "link":
        return `  - ${ref} "${c.description}" — link suggestion: consider connecting to memory://${String(c.targetSeq ?? "")} (cosine ${c.cosine !== undefined ? c.cosine.toFixed(3) : "?"})`;
      case "merge":
        return `  - ${ref} "${c.description}" — possible duplicate of memory://${String(c.targetSeq ?? "")} (cosine ${c.cosine !== undefined ? c.cosine.toFixed(3) : "?"}); may be intentional siblings — verify before considering a merge`;
      case "prune":
        return `  - ${ref} "${c.description}" — dead candidate (no links, cold, no near-duplicates); consider removing if no longer relevant`;
    }
  });
  return `\nMemory gardening candidates:\n${lines.join("\n")}\n\nFor links: add \`memory://N\` references inline in content. For possible duplicates: read both and decide if they should be merged or linked. For prune: \`mem rm N\` if the memory is obsolete.`;
}

export function buildWorkerReviewPrompt(
  memoryLines: string[],
  zeroResultQueries: readonly string[] = [],
  uncoverMode: UncoverMode = "off",
): string {
  const parts: string[] = [
    "Session ending.",
    "Memory change status: staged changes are private pending acceptance; applied changes are already in their destination.",
  ];

  if (memoryLines.length > 0) {
    parts.push(`\nYour memory changes:\n${memoryLines.join("\n")}`);
  } else {
    parts.push("\nYou made no memory changes during this session.");
  }

  parts.push(
    "\nThink if you need to update any memories:",
    "- Search for other relevant memories",
    "- Save new discoveries from this session with `mem save`",
    "- Update memories you loaded if they are stale with `mem patch` / `mem update`",
    "- If your discoveries reference other memories, link them inline in content with [text](memory://N) or bare memory://N",
    "- Any new memory you create (`mem save`) must have at least one INBOUND link — edit an existing memory to point at the new one via `memory://N` — so it's reachable from the graph, not orphaned.",
  );

  const zeroResult = buildZeroResultSection(zeroResultQueries);
  if (zeroResult) parts.push(zeroResult);

  if (uncoverMode === "full") parts.push(UNCOVER_DREAM_GUIDANCE);
  return parts.join("\n");
}

export function buildCoordinatorReviewPrompt(
  memoryLines: string[],
  zeroResultQueries: readonly string[] = [],
  gardeningCandidates: readonly import("@/server/engine/memory/dream-metrics").GardeningCandidate[] = [],
  routing: {
    closed: boolean;
    openGoal: boolean;
    stagesMemory?: boolean;
    uncoverMode?: UncoverMode;
  } = {
    closed: false,
    openGoal: false,
  },
): string {
  const parts: string[] = [
    "Session ending. Review memories relevant to this task:",
    "Memory change status: staged changes are private pending acceptance; applied changes are already in their destination.",
    routing.closed
      ? routing.openGoal
        ? "This task is closed. Post-closure memory writes go to goal staging while the parent goal is open."
        : routing.stagesMemory
          ? "This task is closed. Unsettled memory changes keep new writes staged until publication."
          : "This task is closed. Post-closure memory writes go directly to shared memory."
      : routing.stagesMemory === false
        ? "This task is open. Memory writes go directly to shared memory."
        : "This task is open. Memory writes stay staged until acceptance.",
    "- Search for other relevant memories",
    "- `mem rm` any memory that is a task log, status report, or duplication of what's already plain in the code",
    "- create new memories (`mem save`) from genuine discoveries this session, fight the urge to create new memories, prefer compacting & updating existing ones (it IS the scope);",
    "- fix stale or inaccurate ones(`mem patch` / `mem update`); consolidate duplicates",
    "- keep references between memories inline: [text](memory://N) or bare memory://N",
    "- Any new memory you create (`mem save`) must have at least one INBOUND link — edit an existing memory to point at the new one via `memory://N` — so it's reachable from the graph, not orphaned.",
    "",
    "Focus on memories relevant to this task. Read related memories for context if you need to verify duplication or staleness, but don't browse the whole project.",
  ];

  if (memoryLines.length > 0) {
    parts.push(`\nMemory changes during this task:\n${memoryLines.join("\n")}`);
  }

  const zeroResult = buildZeroResultSection(zeroResultQueries);
  if (zeroResult) parts.push(zeroResult);

  const gardening = buildGardeningSection(gardeningCandidates);
  if (gardening) parts.push(gardening);

  if (routing.uncoverMode === "full") parts.push(UNCOVER_DREAM_GUIDANCE);
  return parts.join("\n");
}
