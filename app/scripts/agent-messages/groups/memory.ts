import type { GardeningCandidate } from "@/server/engine/memory/dream-metrics";
import { buildCoordinatorReviewPrompt, buildWorkerReviewPrompt } from "@/server/engine/messages";
import type { Group } from "../types";

const MEMORY_LINES = [
  "  saved memory://812 'Agent message catalogue generator'",
  "  updated memory://60 'Agent-facing message single-source convention'",
];

const ZERO_RESULT = ["agent message branch coverage", "document normalization trailing whitespace"];

const CANDIDATES: GardeningCandidate[] = [
  {
    seq: 477,
    kind: "link",
    description: "Untrusted cross-project text in agent prompts",
    targetSeq: 60,
    cosine: 0.8142,
  },
  {
    seq: 655,
    kind: "merge",
    description: "Slack inbound framing and the trust split",
    targetSeq: 657,
    cosine: 0.9317,
  },
  // A prune candidate carries neither field: both are optional, and the prune
  // branch reads neither.
  { seq: 208, kind: "prune", description: "Old PTY paste framing notes" },
];

export const MEMORY_GROUP: Group = {
  slug: "memory-review-and-operator-messages",
  title: "Memory review and operator messages",
  blurb:
    "The last thing an agent reads before it stops. The two review prompts pull in opposite directions on purpose: a worker is asked to record what it found, a coordinator is asked to resist recording and to compact instead, because the failure mode at the end of a task is a pile of memories that restate what the code already says.",
  entries: [
    {
      symbol: "buildWorkerReviewPrompt",
      module: "memory-review.ts",
      onBarrel: true,
      what: "The worker's memory review. Shorter than the coordinator's, and the one hard rule is the inbound link: a new memory nothing points at is unreachable from the graph, so it will never be found again.",
      senders: ["server/engine/lifecycle.ts", "server/engine/dormancy.ts"],
      recipient: "a worker being stopped",
      trigger: "a worker's session ends",
      branches: [
        {
          id: "B1",
          when: "recorded changes are listed, or the session says it made none",
          source: "#buildWorkerReviewPrompt",
        },
        {
          id: "B2",
          when: "zero-result searches add their section",
          source: "#buildWorkerReviewPrompt",
        },
      ],
      variants: [
        {
          label: "With changes",
          when: "the worker wrote memories this session",
          covers: ["B1"],
          text: buildWorkerReviewPrompt(MEMORY_LINES),
        },
        {
          label: "No changes",
          when: "the worker wrote none",
          covers: ["B1"],
          text: buildWorkerReviewPrompt([]),
        },
      ],
      fragments: [
        {
          label: "With zero-result searches",
          when: "searches ran this session that found nothing",
          covers: ["B2"],
          text: buildWorkerReviewPrompt(MEMORY_LINES, ZERO_RESULT),
        },
      ],
    },
    {
      symbol: "buildCoordinatorReviewPrompt",
      module: "memory-review.ts",
      onBarrel: true,
      what: "The coordinator's memory review, which runs last, after every worker has had its own. Opens by asking for deletions and says outright that fighting the urge to create memories IS the scope.",
      senders: ["server/engine/lifecycle.ts", "server/engine/dormancy.ts"],
      recipient: "the coordinator at the end of the task",
      trigger: "the coordinator's session ends and no live un-stopped worker remains",
      branches: [
        {
          id: "B11",
          when: "closed task retains an unsettled overlay",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B10",
          when: "open task routes writes directly to shared memory",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B7",
          when: "closed task under an open goal",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B8",
          when: "closed task without an open goal",
          source: "#buildCoordinatorReviewPrompt",
        },
        { id: "B9", when: "task is still open", source: "#buildCoordinatorReviewPrompt" },
        {
          id: "B1",
          when: "recorded changes add their section; absent, nothing is said",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B2",
          when: "zero-result searches add their section",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B3",
          when: "gardening candidates add their section",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B4",
          when: "a `link` candidate suggests a connection",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B5",
          when: "a `merge` candidate flags a possible duplicate, with the sibling caveat",
          source: "#buildCoordinatorReviewPrompt",
        },
        {
          id: "B6",
          when: "a `prune` candidate flags a dead memory",
          source: "#buildCoordinatorReviewPrompt",
        },
      ],
      notes: [
        "Both sections omit themselves entirely when empty, so a session with no searches does not read a line telling it there were no searches. A `link` or `merge` candidate with no cosine on record prints `?` rather than a number.",
      ],
      variants: [
        {
          label: "Closed task with unsettled overlay",
          when: "legacy heads keep the effective destination staged",
          covers: ["B11"],
          text: buildCoordinatorReviewPrompt([], [], [], {
            closed: true,
            openGoal: false,
            stagesMemory: true,
          }),
        },
        {
          label: "Open direct-writing task",
          when: "optional task with no goal owner or unsettled overlay",
          covers: ["B10"],
          text: buildCoordinatorReviewPrompt(MEMORY_LINES, [], [], {
            closed: false,
            openGoal: false,
            stagesMemory: false,
          }),
        },
        {
          label: "Closed under open goal",
          when: "closure review routes into goal staging",
          covers: ["B7"],
          text: buildCoordinatorReviewPrompt([], [], [], { closed: true, openGoal: true }),
        },
        {
          label: "Closed without open goal",
          when: "closure review routes into shared memory",
          covers: ["B8"],
          text: buildCoordinatorReviewPrompt([], [], [], { closed: true, openGoal: false }),
        },
        {
          label: "Open task",
          when: "writes remain staged",
          covers: ["B9"],
          text: buildCoordinatorReviewPrompt([]),
        },
        {
          label: "With changes",
          when: "the coordinator wrote memories during the task",
          covers: ["B1"],
          text: buildCoordinatorReviewPrompt(MEMORY_LINES),
        },
        {
          label: "No changes",
          when: "nothing was written; the section is absent rather than empty",
          covers: ["B1"],
          text: buildCoordinatorReviewPrompt([]),
        },
      ],
      fragments: [
        {
          label: "With zero-result searches and gardening candidates",
          when: "both sections present, one candidate of each kind",
          covers: ["B2", "B3", "B4", "B5", "B6"],
          text: buildCoordinatorReviewPrompt(MEMORY_LINES, ZERO_RESULT, CANDIDATES),
        },
      ],
    },
  ],
};
