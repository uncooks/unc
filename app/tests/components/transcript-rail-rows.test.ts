import { ArtifactChipBubble } from "@/components/chat/artifact-chip-bubble";
const artifactDialog = vi.hoisted(() => ({ openArtifact: vi.fn() }));
vi.mock("@/contexts/artifact-dialog", () => ({ useArtifactDialogContext: () => artifactDialog }));
import { describe, expect, it, vi } from "vitest";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { uiEventWireSchema, type UiEventWire } from "@/lib/ui-event-wire";
import { prRefLabel } from "@/lib/pr-ref";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TranscriptScrollArea } from "@/components/chat/transcript-scroll-area";

describe("transcript-rail-rows", () => {
  function wire(payload: Record<string, string | number>): UiEventWire {
    return uiEventWireSchema.parse({
      id: "ev-1",
      taskId: "task-1",
      agentId: null,
      source: "system",
      createdAt: "2026-08-17T10:00:00.000Z",
      eventType: payload.type,
      payload,
    });
  }

  describe("right-rail transcript rows", () => {
    // A plan verdict splits on WHO made it: a person's is their turn, the control
    // plane's is an outcome. The two used to be indistinguishable, which is how a
    // validator-released plan came to read as if somebody had approved it.
    it("routes a person's plan verdict to `user-act`, carrying what they wrote", () => {
      expect(
        mapUiEventWireToTranscriptEvent(
          wire({ type: "UserApprovePlan", userId: "u1", planId: "plan-1" }),
        ),
      ).toMatchObject({
        kind: "user-act",
        variant: "plan-approved",
        planId: "plan-1",
        userId: "u1",
      });

      expect(
        mapUiEventWireToTranscriptEvent(
          wire({
            type: "UserRejectPlan",
            userId: "u1",
            planId: "plan-1",
            feedbackPreview: "needs a rollback story",
            feedback: "needs a rollback story, and the migration is not reversible",
            commentCount: 2,
          }),
        ),
      ).toMatchObject({
        kind: "user-act",
        variant: "plan-rejected",
        planId: "plan-1",
        userId: "u1",
        feedback: "needs a rollback story, and the migration is not reversible",
        commentCount: 2,
      });
    });

    it("keeps a legacy rejection on the compact row by leaving `feedback` unset", () => {
      // Pre-`feedback` rows have only the 200-char preview, with comment bodies
      // flattened into it. A bubble is the wrong place for a summary that ends in
      // an ellipsis, so these must not acquire one.
      const ev = mapUiEventWireToTranscriptEvent(
        wire({
          type: "UserRejectPlan",
          userId: "u1",
          planId: "plan-1",
          feedbackPreview: "[1] tighten the rollback…",
        }),
      );
      expect(ev).toMatchObject({
        kind: "user-act",
        variant: "plan-rejected",
        feedbackPreview: "[1] tighten the rollback…",
      });
      expect(ev).not.toHaveProperty("feedback");
    });

    it("routes a control-plane plan verdict to `rail`, flagged `bySystem`", () => {
      // `engine/validation.ts` and `engine/auto-validation.ts` both write these
      // with an empty `userId`.
      expect(
        mapUiEventWireToTranscriptEvent(
          wire({ type: "UserApprovePlan", userId: "", planId: "plan-1" }),
        ),
      ).toMatchObject({
        kind: "rail",
        variant: "plan-approved",
        planId: "plan-1",
        bySystem: true,
      });

      // `RailRow` never renders a plan verdict's detail, so the mapper sets none.
      const rejected = mapUiEventWireToTranscriptEvent(
        wire({
          type: "UserRejectPlan",
          userId: "",
          planId: "plan-1",
          feedbackPreview: "gate failed",
        }),
      );
      expect(rejected).toMatchObject({
        kind: "rail",
        variant: "plan-rejected",
        planId: "plan-1",
        bySystem: true,
      });
      expect(rejected).not.toHaveProperty("detail");
    });

    it("maps PR merged and closed with the number and the forge link", () => {
      expect(
        mapUiEventWireToTranscriptEvent(
          wire({ type: "WebhookPrMerged", prNumber: 42, prUrl: "https://example.test/pr/42" }),
        ),
      ).toMatchObject({
        kind: "rail",
        variant: "pr-merged",
        prNumber: 42,
        prUrl: "https://example.test/pr/42",
      });

      expect(
        mapUiEventWireToTranscriptEvent(
          wire({ type: "WebhookPrClosed", prNumber: 42, prUrl: "https://example.test/pr/42" }),
        ),
      ).toMatchObject({ kind: "rail", variant: "pr-closed", prNumber: 42 });
    });

    it("maps a merge conflict with the branch it conflicted against", () => {
      expect(
        mapUiEventWireToTranscriptEvent(
          wire({ type: "WebhookMergeConflict", prNumber: 42, targetBranch: "main" }),
        ),
      ).toMatchObject({
        kind: "rail",
        variant: "merge-conflict",
        prNumber: 42,
        detail: "main",
      });
    });

    // The mapper deliberately carries the raw number: the label depends on the
    // project's forge, which only the renderer knows.
    it("labels the same number per git provider", () => {
      expect(prRefLabel("github", 42)).toBe("PR #42");
      expect(prRefLabel("gitlab", 42)).toBe("MR !42");
      expect(prRefLabel(null, 42)).toBe("PR #42");
    });
  });
});

describe("transcript-scroll-area", () => {
  function renderViewport(native?: boolean): string {
    return renderToStaticMarkup(
      createElement(TranscriptScrollArea, { native }, createElement("p", null, "Transcript")),
    );
  }

  describe("TranscriptScrollArea", () => {
    it("renders the task-chat native viewport as a focusable browser scroller", () => {
      const html = renderViewport(true);

      expect(html).toContain('data-slot="scroll-area-viewport"');
      expect(html).toContain('tabindex="0"');
      expect(html).toContain("overflow-y-auto");
      expect(html).toContain("focus-visible:[outline:var(--focus-ring)]");
      expect(html).not.toContain('data-slot="scroll-area-scrollbar"');
    });

    it("keeps the Base UI viewport in the manager-chat mode", () => {
      const html = renderViewport();

      expect(html).toContain('data-slot="scroll-area-viewport"');
      expect(html).toContain("base-ui-disable-scrollbar");
      expect(html).toContain('style="overflow:scroll"');
      expect(html).not.toContain("overflow-y-auto");
    });
  });
});

it("artifact chips render without per-row dialog/query providers", () => {
  const html = renderToStaticMarkup(
    createElement(ArtifactChipBubble, {
      ev: {
        id: "event",
        kind: "artifact",
        artifactId: "artifact",
        artifactType: "screenshot",
        title: "Screen",
        seq: 1,
        createdAt: "2026-01-01",
        agentId: null,
      },
    }),
  );
  expect(html).toContain("Screen");
  expect(html).toContain("/api/artifact-file/artifact");
  expect(html).not.toContain('role="dialog"');
});

it("artifact chip and thumbnail activate the same shared viewer", () => {
  artifactDialog.openArtifact.mockClear();
  const node = ArtifactChipBubble({
    ev: {
      id: "event",
      kind: "artifact",
      artifactId: "artifact",
      artifactType: "screenshot",
      title: "Screen",
      seq: 1,
      createdAt: "2026-01-01",
      agentId: null,
    },
  });
  function activate(node: ReactNode): void {
    if (Array.isArray(node)) {
      node.forEach(activate);
      return;
    }
    if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return;
    node.props.onClick?.();
    activate(node.props.children);
  }
  activate(node);
  expect(artifactDialog.openArtifact).toHaveBeenCalledTimes(2);
  expect(artifactDialog.openArtifact).toHaveBeenLastCalledWith({
    id: "artifact",
    type: "screenshot",
    title: "Screen",
    seq: 1,
  });
});
