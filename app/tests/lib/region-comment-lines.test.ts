import { describe, expect, it } from "vitest";
import { formatRegionComment, shortQuote } from "@/lib/region-comment-lines";
import {
  formatPlanCommentsMessage,
  formatPlanRejectedMessage,
  type PlanRegionComment,
} from "@/server/engine/messages/delivery";

describe("region-comment-lines", () => {
  describe("formatRegionComment", () => {
    it("leads with the line and the quote", () => {
      expect(formatRegionComment({ quote: "Workers", body: "move this", line: 276 })).toBe(
        "L276 `Workers`: move this",
      );
    });

    it("gives a multi-line region its line range", () => {
      expect(formatRegionComment({ quote: "a\nb", body: "split", line: 12, lineEnd: 15 })).toBe(
        "L12–15 `a b`: split",
      );
    });

    it("keeps the quote alone without a line, and says General without either", () => {
      expect(formatRegionComment({ quote: "queued", body: "why" })).toBe("`queued`: why");
      expect(formatRegionComment({ quote: "", body: "tighten it" })).toBe("General: tighten it");
    });

    it("fences a quote longer than its own backtick runs", () => {
      expect(formatRegionComment({ quote: "a `b` ``c", body: "x" })).toBe("```a `b` ``c```: x");
      expect(formatRegionComment({ quote: "`tick", body: "x" })).toBe("`` `tick ``: x");
    });

    it("indents a body's later lines under the comment", () => {
      expect(formatRegionComment({ quote: "x", body: "one\ntwo\n\nthree", line: 1 })).toBe(
        "L1 `x`: one\n  two\n\n  three",
      );
    });
  });

  describe("shortQuote", () => {
    it("keeps a short quote whole", () => {
      expect(shortQuote("participant API as Export API")).toBe("participant API as Export API");
    });

    it("cuts a long quote to its first and last words", () => {
      const quote =
        "participant API as Export API participant Q as Job queue participant W as Export worker participant S as Blob store";
      const short = shortQuote(quote);
      expect(short.startsWith("participant API as Export")).toBe(true);
      expect(short.endsWith("as Blob store")).toBe(true);
      expect(short).toContain(" … ");
      expect(short.length).toBeLessThanOrEqual(60);
    });
  });

  describe("plan comment delivery", () => {
    const comments: [PlanRegionComment, ...PlanRegionComment[]] = [
      { quote: "Workers", body: "move this under the queue", line: 276 },
      { quote: "", body: "tighten the rollout section" },
    ];

    it("lists a rejection's comments one per line, excerpt-less ones as additional feedback", () => {
      expect(formatPlanRejectedMessage({ kind: "comments", comments })).toBe(
        [
          "Plan rejected. Comments on the plan (line, quote, comment):",
          "L276 `Workers`: move this under the queue",
          "Additional feedback: tighten the rollout section",
        ].join("\n"),
      );
    });

    it("renders feedback-only rejection on one line", () => {
      expect(formatPlanRejectedMessage({ kind: "feedback", feedback: "Needs XLSX." })).toBe(
        "Plan rejected: Needs XLSX.",
      );
    });

    it("lists comments on a pending plan the same way, naming the exact plan revision", () => {
      expect(formatPlanCommentsMessage({ planRef: "unc://acme/plan/198-2", comments })).toBe(
        [
          "The user commented on your plan unc://acme/plan/198-2. The plan is NOT rejected — it is still the current plan and still pending approval. Comments (line, quote, comment):",
          "L276 `Workers`: move this under the queue",
          "Additional feedback: tighten the rollout section",
        ].join("\n"),
      );
    });
  });
});
