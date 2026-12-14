import {
  formatGoalDocumentPublicationAttribution,
  formatGoalDocumentPublicationRefusal,
  formatGoalDocumentPublicationRepair,
} from "@/server/engine/messages";
import { NEXT_DOCUMENT_REVISION_REF } from "../fixtures";
import { formatDocumentProposalRef } from "@/lib/unc-ref";
import { sample } from "../render-fixtures";
import type { Entry } from "../types";

const REFUSALS: Parameters<typeof formatGoalDocumentPublicationRefusal>[0][] = [
  "coordinator",
  "invalidManifest",
  "changedManifest",
  "changedActor",
  "member",
  "decision",
  "selection",
  "actor",
  "base",
  "lease",
  "ambiguous",
  "drift",
];
const ATTRIBUTION = {
  rationale: "Merge the accepted child document changes.",
  creatorWireName: "ts",
  sourceTaskNumber: 418,
  sourceTaskTitle: "Move the retry budget to the scheduler",
};

export const GOAL_DOCUMENT_ENTRIES: Entry[] = [
  {
    symbol: "formatGoalDocumentPublicationAttribution",
    module: "goal-documents.ts",
    onBarrel: true,
    what: "Published revision rationale preserves the proposal author and source task.",
    senders: ["server/engine/documents.ts"],
    recipient: "document readers",
    trigger: "a goal document proposal publishes",
    branches: [
      {
        id: "B1",
        when: "source task number is missing",
        source: "#formatGoalDocumentPublicationAttribution",
      },
      {
        id: "B2",
        when: "source task number is present",
        source: "#formatGoalDocumentPublicationAttribution",
      },
      {
        id: "B3",
        when: "numbered source has no title",
        source: "#formatGoalDocumentPublicationAttribution",
      },
    ],
    variants: [
      {
        ...sample("Child provenance", formatGoalDocumentPublicationAttribution(ATTRIBUTION)),
        covers: ["B2"],
      },
      {
        ...sample(
          "Unavailable source",
          formatGoalDocumentPublicationAttribution({
            ...ATTRIBUTION,
            sourceTaskNumber: null,
            sourceTaskTitle: null,
          }),
        ),
        covers: ["B1"],
      },
      {
        ...sample(
          "Numbered source without title",
          formatGoalDocumentPublicationAttribution({
            ...ATTRIBUTION,
            sourceTaskTitle: null,
          }),
        ),
        covers: ["B2", "B3"],
      },
    ],
  },
  {
    symbol: "formatGoalDocumentPublicationRefusal",
    module: "goal-documents.ts",
    onBarrel: true,
    what: "Goal publication refuses changed authority, selection, or base, and unsafe retries.",
    senders: [
      "server/engine/results/goal-document-publication.ts",
      "server/engine/results/document-application.ts",
      "server/engine/results/provider-document-application.ts",
      "server/engine/results/review.ts",
      "server/engine/document-proposals.ts",
    ],
    recipient: "the accepting member or goalie",
    trigger: "goal publication cannot proceed safely",
    branches: [],
    variants: [],
    table: {
      header: ["Reason", "Message"],
      rows: REFUSALS.map((reason) => [reason, formatGoalDocumentPublicationRefusal(reason)]),
      covers: [],
    },
  },
  {
    symbol: "formatGoalDocumentPublicationRepair",
    module: "goal-documents.ts",
    onBarrel: true,
    what: "Publication drift names the exact global revision and private tip to merge before resubmission.",
    senders: ["server/engine/results/goal-document-repair.ts", "server/engine/results/review.ts"],
    recipient: "the goalie",
    trigger: "the frozen global base changes before goal publication",
    branches: [],
    variants: [
      sample(
        "Global drift",
        formatGoalDocumentPublicationRepair({
          currentRevisionRef: NEXT_DOCUMENT_REVISION_REF,
          headProposalRef: formatDocumentProposalRef("unc", 12, 4, 3),
        }),
      ),
    ],
  },
];
