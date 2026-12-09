import { describe, expect, it, vi } from "vitest";
import { projectChatAttemptState } from "@/lib/chat-attempt-state";
import { type UiEventWire } from "@/lib/ui-event-wire";
import { checkEventPresentation, checkStatusIconClass } from "@/lib/chat-check-presentation";
import { readFileSync } from "node:fs";
import { chatDeliveryFailureCopy, chatRecipientFailureCopy } from "@/lib/chat-delivery-copy";
import { type ChatDeliveryFailureCause, type RouteFailure } from "@/server/db/json-types";
import { applyChatRetryOverlay, chatRetryKind } from "@/lib/chat-retry-overlay";
import { type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { entry } from "../helpers/client-commands";
import { TUI_ANSWER_ACK_TIMEOUT_MS, tuiAnswerAttemptLost } from "@/lib/tui-answer-attempt";
import {
  resolveResultCommandAttempt,
  resultCommandAttemptAfterFailure,
  isResultAcceptedAndClosedOutcome,
  isResultDocumentApplicationPendingOutcome,
} from "@/lib/result-command-attempt";

describe("chat-attempt-state", () => {
  const worker = { agentId: 2, roleId: "worker", wire: "worker" };
  const other = { agentId: 3, roleId: "other", wire: "other" };
  const command = { actorId: "user", requestHash: "hash" };
  function evidence(id: number, payload: UiEventWire["payload"]): UiEventWire {
    return {
      id: String(id).padStart(4, "0"),
      createdAt: `2026-10-12T10:00:${String(id).padStart(2, "0")}.000Z`,
      taskId: "task",
      agentId: 1,
      source: "system",
      eventType: payload.type,
      payload,
    };
  }
  describe("chat attempt fencing", () => {
    it("keeps a retry pending despite late original InputSent and failures", () => {
      const rows = [
        evidence(1, {
          type: "UserChatDeliveryFailed",
          triggeringEventId: "chat",
          reason: "dropped",
          cause: "stopped",
        }),
        evidence(2, {
          type: "UserChatDeliveryRetried",
          triggeringEventId: "chat",
          attemptId: "retry",
          command,
        }),
        evidence(3, {
          type: "InputSent",
          agentId: "1",
          text: "chat",
          timestamp: "now",
          triggeringEventId: "chat",
        }),
        evidence(4, {
          type: "UserChatDeliveryFailed",
          triggeringEventId: "chat",
          reason: "ttl",
          attemptId: "chat",
        }),
      ];
      expect(projectChatAttemptState("chat", rows)).toMatchObject({
        deliveryAttemptId: "retry",
        deliveryFailure: undefined,
        deliveredAt: undefined,
      });
      rows.push(
        evidence(5, {
          type: "UserChatAttemptDelivered",
          triggeringEventId: "chat",
          attemptId: "retry",
          recipient: null,
        }),
      );
      expect(projectChatAttemptState("chat", rows).deliveredAt).toBe(rows.at(-1)?.createdAt);
    });
    it("retries failed recipients without changing successful recipients", () => {
      const rows = [
        evidence(1, {
          type: "UserChatRouted",
          pendingRecipients: [],
          triggeringEventId: "chat",
          attemptId: "chat",
          recipients: [worker, other],
          failures: [{ recipient: worker, cause: "ttl" }],
        }),
        evidence(2, {
          type: "UserChatRouteRetried",
          triggeringEventId: "chat",
          attemptId: "retry",
          recipients: [worker],
          command,
        }),
        evidence(3, {
          type: "UserChatRouteFailed",
          triggeringEventId: "chat",
          attemptId: "chat",
          recipient: worker,
          cause: "stopped",
        }),
      ];
      expect(projectChatAttemptState("chat", rows)).toMatchObject({
        routingPending: true,
        recipientFailures: [],
      });
      rows.push(
        evidence(4, {
          type: "UserChatRouted",
          pendingRecipients: [],
          triggeringEventId: "chat",
          attemptId: "retry",
          recipients: [worker],
          failures: [],
        }),
      );
      expect(projectChatAttemptState("chat", rows)).toMatchObject({
        routingPending: false,
        recipientFailures: [],
      });
      rows.push(
        evidence(5, {
          type: "UserChatRouteFailed",
          triggeringEventId: "chat",
          attemptId: "retry",
          recipient: worker,
          cause: "refused",
        }),
      );
      expect(projectChatAttemptState("chat", rows).recipientFailures).toEqual([
        { recipient: worker, cause: "refused" },
      ]);
    });
    it("preserves a terminal input failure that arrives before its summary", () => {
      const rows = [
        evidence(1, {
          type: "UserChatRouteFailed",
          triggeringEventId: "chat",
          attemptId: "chat",
          recipient: worker,
          cause: "ttl",
        }),
        evidence(2, {
          type: "UserChatRouted",
          pendingRecipients: [],
          triggeringEventId: "chat",
          attemptId: "chat",
          recipients: [worker],
          failures: [],
        }),
      ];
      expect(projectChatAttemptState("chat", rows).recipientFailures).toEqual([
        { recipient: worker, cause: "ttl" },
      ]);
    });
  });
});

describe("chat-check-presentation", () => {
  describe("CI check transcript presentation", () => {
    it("summarizes mixed outcomes and keeps every full check name", () => {
      const longName = "test / browser compatibility / an intentionally very long check name";
      const presentation = checkEventPresentation(["lint", longName], ["typecheck", "unit tests"]);

      expect(presentation).toEqual({
        failed: true,
        summary: "2 passed · 2 failed",
        checks: [
          { name: "typecheck", status: "failed" },
          { name: "unit tests", status: "failed" },
          { name: "lint", status: "passed" },
          { name: longName, status: "passed" },
        ],
      });
    });

    it("summarizes successful and empty check reports", () => {
      expect(checkEventPresentation(["lint", "test"], [])).toMatchObject({
        failed: false,
        summary: "2 passed",
      });
      expect(checkEventPresentation([], [])).toEqual({
        failed: false,
        summary: "No checks reported",
        checks: [],
      });
    });

    it("uses icon-only status colors for failed and passed checks", () => {
      expect(checkStatusIconClass("failed")).toBe("text-[var(--tone-error)]");
      expect(checkStatusIconClass("passed")).toBe("text-[var(--tone-active)]");
    });
  });
});

describe("chat-delivery-copy", () => {
  const deliveryCases: [ChatDeliveryFailureCause, string][] = [
    ["retired", "the coordinator was retired"],
    ["needs_manual_start", "the coordinator was stopped"],
    ["stopped", "the coordinator was stopped"],
    ["deliberate_stop", "the coordinator was stopped"],
    ["loop_breaker", "the coordinator was stopped after repeated errors"],
    ["suppressed", "the input was suppressed"],
    ["refused", "the coordinator refused the input"],
    ["ttl", "expired in the queue"],
  ];
  const recipientCases: [RouteFailure["cause"], string][] = [
    ["retired", "the agent was retired"],
    ["needs_manual_start", "the agent was stopped"],
    ["stopped", "the agent was stopped"],
    ["loop_breaker", "the agent was stopped after repeated errors"],
    ["suppressed", "the input was suppressed"],
    ["refused", "the agent refused the input"],
    ["ttl", "expired in the queue"],
    ["plan_replaced", "the plan was replaced before the review started"],
    ["result_superseded", "the Result was replaced before the review started"],
    ["not_joinable", "the agent could not be joined"],
    ["validation_refused", "the review could not start"],
    ["witness_missing", "the message was sent before an update, retry to start the review"],
  ];
  const recipient = { agentId: 4, roleId: "role-validator", wire: "validator" };

  describe("chat delivery failure copy", () => {
    it.each(deliveryCases)("names coordinator cause %s", (cause, reason) => {
      expect(chatDeliveryFailureCopy(cause)).toBe(`Not delivered · ${reason}`);
    });
    it.each(recipientCases)("names recipient cause %s", (cause, reason) => {
      expect(chatRecipientFailureCopy({ recipient, cause })).toBe(
        `Not delivered to @validator · ${reason}`,
      );
    });
    it("keeps a precise validation admission refusal", () => {
      expect(
        chatRecipientFailureCopy({
          recipient,
          cause: "validation_refused",
          message: "Nothing to validate",
        }),
      ).toBe("Not delivered to @validator · Nothing to validate");
    });
    it("keeps error text above 4.5:1 on both transcript backgrounds", () => {
      const css = readFileSync(new URL("../../src/app/globals.css", import.meta.url), "utf8");
      const tokens = [...css.matchAll(/--tone-error-text:\s*(#[a-f\d]{6})/gi)].map(
        (match) => match[1],
      );
      expect(tokens).toEqual(["#b91c1c", "#f87171"]);
      const luminance = (color: string) => {
        const rgb = [1, 3, 5].map((offset) => {
          const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return (rgb[0] ?? 0) * 0.2126 + (rgb[1] ?? 0) * 0.7152 + (rgb[2] ?? 0) * 0.0722;
      };
      for (const [text, background] of [
        [tokens[0], "#ffffff"],
        [tokens[1], "#201e1a"],
      ]) {
        expect(text).toBeDefined();
        const first = luminance(text ?? "#000000");
        const second = luminance(background ?? "#000000");
        expect(
          (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05),
        ).toBeGreaterThanOrEqual(4.5);
      }
    });
  });
});

describe("chat-retry-overlay", () => {
  const ev: Extract<ChatTranscriptEvent, { kind: "user" }> = {
    id: "chat-1",
    kind: "user",
    text: "hello",
    createdAt: "2026-10-12T11:00:00.000Z",
    agentId: null,
    userId: "user-1",
    pending: false,
    deliveryFailure: { cause: "stopped", attemptId: "chat-1" },
    recipientFailures: [
      { recipient: { agentId: 4, roleId: "worker", wire: "worker" }, cause: "ttl" },
    ],
  };

  describe("chat retry overlay", () => {
    it("retries coordinator delivery before failed mention routing", () => {
      expect(chatRetryKind(ev)).toBe("retryChatDelivery");
      expect(chatRetryKind({ ...ev, deliveryFailure: undefined })).toBe("retryChatRouting");
    });
    it("preserves the row until persistence installs its matching retry", () => {
      expect(applyChatRetryOverlay(ev, undefined)).toBe(ev);
      expect(
        applyChatRetryOverlay(
          ev,
          entry({ kind: "retryChatDelivery", payload: { eventId: "other" } }),
        ),
      ).toBe(ev);
    });
    it("clears coordinator failure and retains recipient failures for the next Retry", () => {
      const row = applyChatRetryOverlay(
        ev,
        entry({ kind: "retryChatDelivery", payload: { eventId: ev.id } }),
      );
      expect(row.deliveryFailure).toBeUndefined();
      expect(row.recipientFailures).toBe(ev.recipientFailures);
      expect(row.pending).toBe(false);
    });
    it.each(["retryChatDelivery", "retryChatRouting"] as const)(
      "pulses the existing row for %s without another bubble",
      (kind) => {
        const row = applyChatRetryOverlay(
          {
            ...ev,
            ...(kind === "retryChatDelivery"
              ? { recipientFailures: [] }
              : { deliveryFailure: undefined }),
          },
          entry({ kind, payload: { eventId: ev.id } }),
        );
        expect(row.id).toBe(ev.id);
        expect(row.pending).toBe(true);
        expect(row.deliveryFailure).toBeUndefined();
        expect(row.recipientFailures).toEqual([]);
      },
    );
  });
});

describe("tui-answer-attempt", () => {
  describe("TUI answer submission recovery", () => {
    it("releases a pending answer after authority closes or the socket drops", () => {
      expect(tuiAnswerAttemptLost("req-1", null, "idle")).toBe(true);
      expect(tuiAnswerAttemptLost("req-1", null, "reconnecting")).toBe(true);
      expect(tuiAnswerAttemptLost("req-1", null, "open")).toBe(false);
      expect(tuiAnswerAttemptLost(null, null, "idle")).toBe(false);
    });

    it("keeps a matching acknowledgement authoritative even if the socket closes", () => {
      expect(
        tuiAnswerAttemptLost(
          "req-1",
          { type: "ProvideAnswersAck", requestId: "req-1", ok: true },
          "idle",
        ),
      ).toBe(false);
      expect(
        tuiAnswerAttemptLost(
          "req-1",
          { type: "ProvideAnswersAck", requestId: "req-1", ok: false },
          "reconnecting",
        ),
      ).toBe(false);
      expect(
        tuiAnswerAttemptLost(
          "req-1",
          { type: "ProvideAnswersAck", requestId: "old", ok: true },
          "idle",
        ),
      ).toBe(true);
      expect(TUI_ANSWER_ACK_TIMEOUT_MS).toBe(15_000);
    });
  });
});

describe("result-command-attempt", () => {
  describe("Result command attempts", () => {
    it("keeps one command for an unchanged payload and rotates it when the payload changes", () => {
      const create = vi.fn().mockReturnValueOnce("command-1").mockReturnValueOnce("command-2");
      const first = resolveResultCommandAttempt(null, { decision: "accept" }, create);
      expect(resolveResultCommandAttempt(first, { decision: "accept" }, create)).toBe(first);
      expect(resolveResultCommandAttempt(first, { decision: "accept_and_merge" }, create)).toEqual({
        payloadKey: JSON.stringify({ decision: "accept_and_merge" }),
        commandId: "command-2",
      });
    });

    it("retains identity only for ambiguous transport failures", () => {
      const attempt = {
        payloadKey: JSON.stringify({ feedback: "Fix it" }),
        commandId: "feedback-command",
      };
      expect(resultCommandAttemptAfterFailure(attempt, undefined, undefined)).toBe(attempt);
      expect(resultCommandAttemptAfterFailure(attempt, { code: "CONFLICT" }, undefined)).toBeNull();
      expect(resultCommandAttemptAfterFailure(attempt, { code: "CONFLICT" }, undefined, true)).toBe(
        attempt,
      );
    });

    it("names an Accept and close only once its closure committed", () => {
      const close = {
        kind: "reviewResult" as const,
        payload: { decision: "accept", closeTask: true },
      };
      expect(isResultAcceptedAndClosedOutcome(close, { state: "accepted" })).toBe(true);
      expect(isResultAcceptedAndClosedOutcome(close, { state: "accepted_pending" })).toBe(false);
      expect(
        isResultAcceptedAndClosedOutcome(
          { kind: "reviewResult", payload: { decision: "accept" } },
          { state: "accepted" },
        ),
      ).toBe(false);
    });

    it("names only a non-merge accept admitted as accepted_pending", () => {
      const accept = { kind: "reviewResult" as const, payload: { decision: "accept" } };
      const pending = { state: "accepted_pending" as const };
      expect(isResultDocumentApplicationPendingOutcome(accept, pending)).toBe(true);
      expect(isResultDocumentApplicationPendingOutcome(accept, { state: "accepted" })).toBe(false);
      expect(
        isResultDocumentApplicationPendingOutcome(
          { kind: "reviewResult", payload: { decision: "accept_and_merge" } },
          pending,
        ),
      ).toBe(false);
      expect(
        isResultDocumentApplicationPendingOutcome(
          { kind: "submitReviewComments", payload: {} },
          pending,
        ),
      ).toBe(false);
    });
  });
});
