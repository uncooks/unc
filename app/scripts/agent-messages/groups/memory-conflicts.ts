import {
  formatMemoryConflictMessage,
  formatResultMemoryConflictsBlocked,
  formatRestrictedMemoryRepairRemainder,
  MEMORY_REPAIR_CONTINUE_MESSAGE,
  POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE,
  POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE,
  MEMORY_APPLICATION_IN_PROGRESS,
  MEMORY_CONFLICT_NOTIFICATION_PENDING,
  MEMORY_CONFLICT_DESCRIPTION_REQUIRED,
  MEMORY_CONFLICT_IMMUTABLE,
  MEMORY_CONFLICT_MARKERS,
} from "@/server/engine/messages";
import type { Group, Entry } from "../types";
const seqs = [
  {
    seq: 42,
    path: "$UNC_AGENT_DIR/unc/mem/42.md",
    categories: [
      "content",
      "description",
      "kind",
      "visibility",
      "delete_changed",
      "delete_referenced",
      "destination_deleted",
      "destination_immutable",
      "missing_reference",
      "size_limit",
    ],
    currentDescription: "Current entity",
    proposedDescription: "Proposed entity",
  },
];
const refusals: Entry[] = [
  ["MEMORY_APPLICATION_IN_PROGRESS", MEMORY_APPLICATION_IN_PROGRESS],
  ["MEMORY_CONFLICT_NOTIFICATION_PENDING", MEMORY_CONFLICT_NOTIFICATION_PENDING],
  ["MEMORY_CONFLICT_DESCRIPTION_REQUIRED", MEMORY_CONFLICT_DESCRIPTION_REQUIRED],
  ["MEMORY_CONFLICT_IMMUTABLE", MEMORY_CONFLICT_IMMUTABLE],
  ["MEMORY_CONFLICT_MARKERS", MEMORY_CONFLICT_MARKERS],
].map(([symbol, text]) => ({
  symbol: symbol ?? "",
  module: "memory-conflicts.ts",
  onBarrel: true,
  what: "A staged-memory write refusal. Retry application/notification holds; resolve markers, supply --desc, or preserve immutable current content as directed.",
  senders: ["server/engine/memory/stage-store.ts", "server/engine/memory/write-guards.ts"],
  recipient: "the memory-writing agent",
  trigger: "the memory mutation cannot be admitted",
  branches: [],
  variants: [{ label: "Refusal", when: "the matching guard fails", covers: [], text: text ?? "" }],
}));
export const MEMORY_CONFLICTS_GROUP: Group = {
  slug: "memory-conflict-repair",
  title: "Memory conflict repair",
  blurb:
    "The notice text is immutable. Its file prerequisite is materialized for the receiving incarnation before delivery; settled heads obsolete it without waking the agent.",
  entries: [
    {
      symbol: "MEMORY_REPAIR_CONTINUE_MESSAGE",
      module: "notices.ts",
      onBarrel: true,
      what: "Manager-authorized memory repair finished; resubmit without memory edits.",
      senders: ["server/engine/memory/repair-coordinator.ts"],
      recipient: "the task coordinator",
      trigger: "a manager resolves every conflicted memory head of a blocked Result",
      branches: [],
      variants: [
        {
          label: "Repair complete",
          when: "always",
          covers: [],
          text: MEMORY_REPAIR_CONTINUE_MESSAGE,
        },
      ],
    },
    {
      symbol: "POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE",
      module: "notices.ts",
      onBarrel: true,
      what: "The post-merge variant: memory repair finished for a merged task.",
      senders: ["server/engine/results/provider-document-application.ts"],
      recipient: "the reopened post-merge coordinator",
      trigger: "post-merge repair continues after manager memory repair",
      branches: [],
      variants: [
        {
          label: "Post-merge repair complete",
          when: "always",
          covers: [],
          text: POSTMERGE_MEMORY_REPAIR_CONTINUE_MESSAGE,
        },
      ],
    },
    {
      symbol: "formatRestrictedMemoryRepairRemainder",
      module: "notices.ts",
      onBarrel: true,
      what: "Restricted memories were repaired by a manager; the listed materialized conflicts remain.",
      senders: ["server/engine/results/provider-document-application.ts"],
      recipient: "the reopened post-merge coordinator",
      trigger:
        "post-merge repair resumes with manager-resolved restricted heads and unresolved others",
      branches: [],
      variants: [
        {
          label: "Remaining conflicts",
          when: "always",
          covers: [],
          text: formatRestrictedMemoryRepairRemainder([42, 57]),
        },
      ],
    },
    {
      symbol: "POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE",
      module: "notices.ts",
      onBarrel: true,
      what: "Appended to a post-merge memory repair notice: the merged Result's documents carry into the replacement submission; `exclude` drops one.",
      senders: ["server/engine/results/provider-document-application.ts"],
      recipient: "the reopened post-merge coordinator",
      trigger:
        "a post-merge memory repair reopens a non-goal task whose merged Result froze document proposals",
      branches: [],
      variants: [
        {
          label: "Documents carry",
          when: "always",
          covers: [],
          text: POSTMERGE_REPAIR_DOCUMENT_CARRY_NOTE,
        },
      ],
    },
    {
      symbol: "formatMemoryConflictMessage",
      module: "memory-conflicts.ts",
      onBarrel: true,
      what: "A repair notice listing every conflicted memory, category and prepared file. Destination kind/visibility win; immutable current content is submitted unchanged.",
      senders: [
        "server/engine/results/memory-application.ts",
        "server/engine/memory/repair-coordinator.ts",
        "server/engine/memory/terminal-repair.ts",
      ],
      recipient:
        "the task coordinator, child coordinator, goalie or provisioned repair coordinator",
      trigger: "a staged memory application records conflicts",
      branches: [
        {
          id: "B1",
          when: "every conflict category has its resolution direction",
          source: "#formatMemoryConflictMessage",
        },
        {
          id: "B2",
          when: "description conflicts show current/proposed descriptions",
          source: "#formatMemoryConflictMessage",
        },
        {
          id: "B3",
          when: "the root goalie must re-enter assessment",
          source: "#formatMemoryConflictMessage",
        },
        {
          id: "B4",
          when: "postmerge repair explains that provider merge is complete",
          source: "#formatMemoryConflictMessage",
        },
        {
          id: "B6",
          when: "terminal repair restores success without a Result or another merge",
          source: "#formatMemoryConflictMessage",
        },
        {
          id: "B5",
          when: "unknown future category receives generic repair guidance",
          source: "#formatMemoryConflictMessage",
        },
      ],
      variants: [
        ...(["task", "goal_child", "goal", "completion", "postmerge", "terminal"] as const).map(
          (variant) => ({
            label: variant,
            when: `recipient variant ${variant}`,
            covers: [
              "B1",
              "B2",
              ...(variant === "goal" ? ["B3"] : []),
              ...(variant === "postmerge" ? ["B4"] : []),
              ...(variant === "terminal" ? ["B6"] : []),
            ],
            text: formatMemoryConflictMessage(variant, { seqs }),
          }),
        ),
        {
          label: "Unknown category",
          when: "a newer server category is encountered",
          covers: ["B5"],
          text: formatMemoryConflictMessage("task", {
            seqs: [{ seq: 42, path: seqs[0]?.path ?? "", categories: ["future_category"] }],
          }),
        },
      ],
    },
    {
      symbol: "formatResultMemoryConflictsBlocked",
      module: "memory-conflicts.ts",
      onBarrel: true,
      what: "Submission/member completion refusal listing the task's conflicted memory seqs.",
      senders: ["server/engine/results/submission.ts", "server/engine/review.ts"],
      recipient: "the submitting coordinator or member completion caller",
      trigger: "conflict heads remain",
      branches: [],
      variants: [
        {
          label: "Two conflicts",
          when: "submission is refused",
          covers: [],
          text: formatResultMemoryConflictsBlocked([2, 42]),
        },
      ],
    },
    ...refusals,
  ],
};
