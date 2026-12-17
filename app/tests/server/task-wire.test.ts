import { isSlackOriginChannelKey } from "@/lib/task-client-projection";
import {
  serializeTaskEntityChangeFrame,
  taskEntityChangeFrameSchema,
} from "@/lib/task-entity-frame";
import { projectTaskStateToCard } from "@/lib/task-state/dto";
import { type TaskEntity } from "@/lib/task-state/entity";
import { isVisibleAtVerbosity } from "@/lib/transcript-verbosity";
import {
  formatWorkingActivityLabel,
  latestWorkingActivityFromUiEvents,
  pendingFeedbackRequests,
} from "@/lib/working-activity-from-ui-events";
import { uiEventWireSchema } from "@/lib/ui-event-wire";
import {
  type EventPayloadJson,
  type InternalBrowserCommandEventPayload,
  type InternalDocumentEventPayload,
} from "@/server/db/json-types";
import { type events } from "@/server/db/schema";
import { eventToUserSignals } from "@/server/engine/events";
import {
  historicalRuntimeSignalSchema,
  RUNTIME_PROTOCOL_VERSION,
  signalEnvelopeSchema,
} from "@/server/runtime/protocol";
import { taskCardWireFromProjection } from "@/server/task-state/card-projection";
import { type TaskEntityMutationFrame } from "@/server/task-state/entity-mutation";
import {
  taskEntityChangeFrameFromMutation,
  type TaskEntityDeletionFrame,
} from "@/server/task-state/entity-publication";
import {
  INTERNAL_DOCUMENT_EVENT_TYPES,
  isUiHiddenJournalEvent,
  uiEventWireFromRow,
  uiEventWireFromRowOrNull,
} from "@/server/ui/event-wire";
import { describe, expect, it, vi } from "vitest";
import { baseState } from "../lib/task-state/fixtures/state";

describe("task-entity-frame", () => {
  describe("task entity change frame", () => {
    it("moves ordering into the envelope and carries only changed fields", () => {
      const mutation: TaskEntityMutationFrame = {
        taskId: "task-fat",
        projectId: "project-1",
        fromVersion: 5,
        toVersion: 9,
        entity: { title: "renamed", version: 9 },
        lazySlices: ["results"],
        actions: ["task.actions"],
      };

      const frame = taskEntityChangeFrameFromMutation(mutation);
      expect(frame).toEqual({
        type: "TaskEntityChanged",
        taskId: "task-fat",
        projectId: "project-1",
        fromVersion: 5,
        toVersion: 9,
        entity: { title: "renamed" },
        lazySlices: ["results"],
        actions: ["task.actions"],
      });
      expect(Buffer.byteLength(serializeTaskEntityChangeFrame(frame), "utf8")).toBeLessThan(256);
    });

    it("keeps an action-only mutation as an empty patch", () => {
      const frame = taskEntityChangeFrameFromMutation({
        taskId: "task-1",
        projectId: "project-1",
        fromVersion: 3,
        toVersion: 4,
        entity: {},
        lazySlices: [],
        actions: ["task.actions"],
      });
      expect(frame.entity).toEqual({});
      expect(frame.actions).toEqual(["task.actions"]);
    });

    it("serializes deletion as an explicit tombstone", () => {
      const deletion: TaskEntityDeletionFrame = {
        taskId: "task-1",
        projectId: "project-1",
        fromVersion: 8,
        toVersion: 10,
        entity: null,
      };
      expect(taskEntityChangeFrameFromMutation(deletion)).toMatchObject({
        fromVersion: 8,
        toVersion: 10,
        entity: null,
      });
    });

    it("rejects a frame with no changed entity, slice, action, or tombstone", () => {
      expect(
        taskEntityChangeFrameSchema.safeParse({
          type: "TaskEntityChanged",
          taskId: "task-1",
          projectId: "project-1",
          fromVersion: 8,
          toVersion: 9,
          entity: {},
          lazySlices: [],
          actions: [],
        }).success,
      ).toBe(false);
    });
  });
});

describe("task-card-wire-archived", () => {
  /**
   * `taskCardWireFromProjection` is what every live `taskCardChanged` frame goes
   * through. A field it forgets is not a type error — the wire schema defaults
   * `errorArchived` to false — so an archived failure would keep announcing
   * itself as unarchived on every frame and stay in the active sidebar until a
   * debounced full refetch happened to repair it.
   */

  function card(errorArchived: boolean): TaskEntity {
    const now = new Date("2026-09-07T12:00:00.000Z");
    return {
      id: "t-1",
      projectId: "p-1",
      number: 1,
      slug: "failed-thing",
      title: "failed thing",
      briefExcerpt: null,
      deliveryCode: "required" as const,
      kind: "regular" as const,
      source: "user" as const,
      loopId: null,
      relatedTaskId: null,
      labelId: null,
      textSeq: 0,
      goalTaskId: null,
      parentTaskId: null,
      userManaged: false,
      createdBy: "u-1",
      participantUserIds: ["u-1"],
      errorArchived,
      promotedToBacklogAt: null,
      progressPct: null,
      progressNote: null,
      cycle: 1,
      phase: "closed",
      outcome: "error",
      closure: { outcome: "error", cause: "runtime" },
      planGate: "none",
      assessMode: "none",
      phaseChangedAt: now,
      finishedAt: now,
      pausedAt: null,
      pausedBy: null,
      agentWorking: false,
      agentDreaming: false,
      agentSlotWaiting: false,
      degraded: false,
      codeTargetPushRefused: false,
      openUserQuestion: false,
      findingDecisionNeeded: false,
      ciRunning: false,
      hasAmbiguousRuntimeInputEffect: false,
      planValidationRunning: false,
      codeValidationRunning: false,
      quotaPausedUntil: null,
      followup: false,
      reviewTargetId: null,
      agentInputPending: false,
      resultValidationOwed: false,
      reviewChecksPending: false,
      ciReportDueBy: null,
      ciOutcomeHandoff: null,
      version: 7,
      updatedAt: now,
    };
  }

  describe("taskCardWireFromProjection", () => {
    it("carries the archived-failure bit in both directions", () => {
      expect(taskCardWireFromProjection(card(true)).errorArchived).toBe(true);
      expect(taskCardWireFromProjection(card(false)).errorArchived).toBe(false);
    });
  });
});

describe("ui-event-wire-routing", () => {
  // Regression for the `isRuntimeSignal` routing drift: `UserChatCancelled` and
  // `SystemPushFailed` were added to `ControlEvent` but never listed in the
  // runtime-signal denylist, so they were misrouted to `wireSignalShortFromPayload`
  // and threw "Invalid discriminator value" in `uiEventWireSchema.parse`, aborting
  // UI catch-up (connection.ts) and closing the socket 1011. Both are emitted and
  // persisted in real usage (task-orchestration.ts / push.ts).
  function row(payload: EventPayloadJson): typeof events.$inferSelect {
    return {
      id: "evt-1",
      taskId: "task-1",
      agentId: 7,
      channelId: null,
      dedupeKey: null,
      followupInputEnqueuedAt: null,
      followupRepairAt: null,
      followupRepairClaimToken: null,
      followupRepairClaimUntil: null,
      followupRetryAttempts: 0,
      followupRetryFirstFailedAt: null,
      followupRetryNotBefore: null,
      followupRetryGaveUpAt: null,
      followupRetryLastError: null,
      lifecycleSubjectKind: null,
      lifecycleTaskId: null,
      lifecycleAgentId: null,
      previousLifecycleEventId: null,
      eventType: payload.type,
      source: "system",
      payload,
      createdAt: new Date("2026-07-30T00:00:00.000Z"),
    };
  }

  describe("uiEventWireFromRow control-event routing", () => {
    it("keeps lifecycle journal facts out of the transcript wire", () => {
      const lifecycle = row({ type: "TaskCreated", cycle: 1 });
      lifecycle.lifecycleSubjectKind = "task";
      lifecycle.lifecycleTaskId = lifecycle.taskId;
      expect(uiEventWireFromRowOrNull(lifecycle)).toBeNull();
      expect(() => uiEventWireFromRow(lifecycle)).toThrow(/internal lifecycle journal event/);
    });

    it("keeps every internal document and browser command fact out of UI replay and user signals", () => {
      const payloads = [
        {
          type: "TaskDocumentAttachmentChanged",
          operation: "advance",
          attachmentId: "attachment-1",
          documentId: "document-1",
          previousRevisionRef: "unc://p/document/1-1",
          nextRevisionRef: "unc://p/document/1-2",
          actor: { kind: "agent", id: 7 },
          source: "bare_read",
        },
        {
          type: "DocumentMutationOutcome",
          commandId: "hidden-command",
          requestHash: "a".repeat(64),
          operation: "update",
          resultRef: "unc://p/document/1-2",
        },
        {
          type: "ResultAcceptanceRefusalRecorded",
          attemptId: "attempt-1",
          refusal: { cause: "workers_unstopped", disposition: "nudged" },
        },
        {
          type: "ResultDocumentApplicationStarted",
          resultId: "result-1",
          attemptId: "attempt-1",
        },
        {
          type: "ResultDocumentProposalApplied",
          resultId: "result-1",
          attemptId: "attempt-1",
          proposalRef: "unc://p/document/1-1/proposal/1",
          revisionRef: "unc://p/document/1-2",
        },
        {
          type: "ResultDocumentProposalConflict",
          resultId: "result-1",
          attemptId: "attempt-1",
          proposalRef: "unc://p/document/1-1/proposal/1",
          currentRevisionRef: "unc://p/document/1-2",
        },
        {
          type: "ResultDocumentRepairOpened",
          resultId: "result-1",
          attemptId: "attempt-1",
          proposalRef: "unc://p/document/1-1/proposal/1",
          reason: "provider confirmation needs repair",
        },
        {
          type: "GoalBaseProvisionIntent",
          actorId: "user-1",
          intent: {
            kind: "grant",
            remoteId: "origin",
            repoUrl: "https://github.com/o/r",
            repositoryOwner: {
              provider: "github",
              forgeOrigin: "https://github.com",
              repositoryId: "1",
            },
            branch: "goal",
            sourceRef: "main",
          },
        },
        {
          type: "GoalDocumentProposalStaged",
          documentId: "document-1",
          proposalId: "proposal-1",
          headId: "head-1",
          generation: 1,
        },
        {
          type: "GoalDocumentPublicationRepairOpened",
          goalTaskId: "goal-1",
          headId: "head-1",
          documentId: "document-1",
          headProposalId: "proposal-1",
          headGeneration: 1,
          currentRevisionId: "revision-2",
          resultId: "result-1",
          attemptId: "attempt-1",
          currentRevisionRef: "unc://p/document/1-2",
          headProposalRef: "unc://p/document/1-1/proposal/1",
        },
        {
          type: "GoalDocumentPublicationRepairSettled",
          repairEventId: "repair-event-1",
          headId: "head-1",
          generation: 1,
        },
        {
          type: "UserQuestionDecisionAdmitted",
          todoId: "question-1",
          todoSeq: 1,
          command: { actorId: "user-1", requestHash: "a".repeat(64) },
          decision: "answer",
        },
        {
          type: "TaskExecutionCommandAccepted",
          paused: true,
          userId: "user-1",
          command: { actorId: "user-1", requestHash: "a".repeat(64) },
        },
        {
          type: "UserSpawnCoordinator",
          agentId: 7,
          attemptId: "spawn-1",
          executionGeneration: 1,
          spawnIncarnationId: null,
          command: { actorId: "user-1", requestHash: "a".repeat(64) },
        },
      ] satisfies (InternalDocumentEventPayload | InternalBrowserCommandEventPayload)[];

      const errors = vi.spyOn(console, "error");
      try {
        for (const payload of payloads) {
          const event = row(payload);
          expect(uiEventWireFromRowOrNull(event)).toBeNull();
          expect(() => uiEventWireFromRow(event)).toThrow(/internal document journal event/);
          expect(eventToUserSignals(payload)).toEqual([]);
        }
        // Skipped as a known hidden journal type, not caught as unrenderable.
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
      expect([...INTERNAL_DOCUMENT_EVENT_TYPES].sort()).toEqual(
        payloads.map((payload) => payload.type).sort(),
      );
    });

    it("round-trips TaskStateTransition through live and replay routing", () => {
      const transition = row({
        type: "TaskStateTransition",
        transitionId: "01JBQ8T2H3K4M5N6P7Q8R9S0TV",
        commandId: "create-1",
        previousRevision: null,
        revision: 1,
        changedAxes: ["phase"],
        state: projectTaskStateToCard(baseState()),
        guardId: null,
      });
      const live = uiEventWireFromRow(transition);
      const replay = uiEventWireFromRowOrNull(transition);
      expect(live.eventType).toBe("TaskStateTransition");
      expect(live.payload).toEqual(transition.payload);
      expect(replay).toEqual(live);
    });

    it("replays pre-refactor validation lifecycle payloads without dropping them", () => {
      const started = row({
        type: "ValidationStarted",
        validationId: "validation-1",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      });
      started.payload = {
        type: "ValidationStarted",
        validationId: "validation-1",
        kind: "plan",
        validatorWire: "validator",
      } as typeof started.payload;
      const completed = row({
        type: "ValidationCompleted",
        validationId: "validation-1",
        kind: "plan",
        validatorWire: "validator",
        attempt: 1,
      });
      completed.payload = {
        type: "ValidationCompleted",
        validationId: "validation-1",
        kind: "plan",
        validatorWire: "validator",
      } as typeof completed.payload;

      expect(uiEventWireFromRowOrNull(started)?.payload).toMatchObject({
        type: "ValidationStarted",
        validationId: "validation-1",
      });
      expect(uiEventWireFromRowOrNull(completed)?.payload).toMatchObject({
        type: "ValidationCompleted",
        validationId: "validation-1",
      });
    });

    it("carries the validation report on ValidationCompleted and rejects unknown finding keys", () => {
      const report = {
        summary: "One blocker.",
        findings: [
          {
            ref: "unc://proj/validation/4/1",
            severity: "BLOCKER" as const,
            title: "Writes are lost on retry",
            detail: "The retry path drops the buffered rows.",
            path: null,
          },
        ],
      };
      const completed = row({
        type: "ValidationCompleted",
        validationId: "validation-1",
        kind: "result",
        validatorWire: "validator",
        attempt: 2,
        ...report,
      });
      expect(uiEventWireFromRow(completed).payload).toMatchObject(report);
      const wire = uiEventWireFromRow(completed);
      expect(uiEventWireSchema.safeParse(wire).success).toBe(true);
      const unknownKey = {
        ...wire,
        payload: {
          ...wire.payload,
          findings: [{ ...report.findings[0], decisionStatus: "pending" }],
        },
      };
      expect(uiEventWireSchema.safeParse(unknownKey).success).toBe(false);
    });

    it("silently skips unknown persisted SystemInput kinds", () => {
      const historical = row({ type: "SystemInput", kind: "review_notice", text: "validate" });
      historical.payload = {
        type: "SystemInput",
        kind: "unknown_retired_kind",
        text: "validate",
        gateReject: true,
      } as never;
      expect(uiEventWireFromRowOrNull(historical)).toBeNull();
    });

    it("projects channel presentation without exposing invocation receipts", () => {
      const payload = {
        type: "McpToolCall" as const,
        tool: "post_to_channel",
        args: '{"channel":"channel-1","fileCount":1}',
        channelPost: {
          channelId: "channel-1",
          provider: "github",
          kind: "pr_comment",
          text: "Changes are ready.",
          fileCount: 1,
          opIds: ["post-1", "upload-1"],
        },
      };
      const wire = uiEventWireFromRow(
        row({ ...payload, invocation: { canonicalInput: "private", response: null } }),
      );
      expect(wire.payload).toEqual(payload);
      expect(
        uiEventWireSchema.safeParse({
          ...wire,
          payload: { ...payload, channelPost: { ...payload.channelPost, extra: true } },
        }).success,
      ).toBe(false);

      const inbound = {
        type: "SystemInput" as const,
        kind: "integration_delivery" as const,
        text: "Framed input",
        body: "Checks failed.",
        integration: {
          provider: "github",
          eventType: "github.ci",
          author: { kind: "machine" as const },
        },
      };
      expect(uiEventWireFromRow(row(inbound)).payload).toEqual(inbound);
      expect(
        uiEventWireSchema.safeParse({
          ...uiEventWireFromRow(row(inbound)),
          payload: {
            ...inbound,
            integration: { ...inbound.integration, url: "https://example.com/message" },
          },
        }).success,
      ).toBe(false);
    });

    it("routes UserChatCancelled through the control-event branch", () => {
      const wire = uiEventWireFromRow(
        row({ type: "UserChatCancelled", userId: "u1", triggeringEventId: "evt-0" }),
      );
      expect(wire.payload.type).toBe("UserChatCancelled");
    });

    it.each(["HeartbeatTimeout", "AgentInactivityObserved"] as const)(
      "replays stored %s with its original discriminator and verbosity",
      (type) => {
        const payload = {
          type,
          agentId: "7",
          executionGeneration: 1,
          spawnIncarnationId: "11111111-1111-4111-8111-111111111111",
          lastActivity: "2026-07-30T00:00:00.000Z",
        };
        expect(historicalRuntimeSignalSchema.parse(payload)).toEqual(payload);
        const event = row(payload);
        const wire = uiEventWireFromRowOrNull(event);
        expect(wire).toMatchObject({
          eventType: type,
          payload: { type, agentId: "7", lastActivity: payload.lastActivity },
        });
        expect(isVisibleAtVerbosity(event, "verbose")).toBe(true);
        expect(isVisibleAtVerbosity(event, "concise")).toBe(false);
        expect(
          signalEnvelopeSchema.safeParse({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "signal",
            signalId: "11111111-1111-4111-8111-111111111112",
            signal: payload,
          }).success,
        ).toBe(type === "AgentInactivityObserved");
      },
    );

    it.each(["AgentLifecycleHeartbeatTimedOut", "AgentLifecycleInactivityObserved"] as const)(
      "retains %s as an internal lifecycle journal fact",
      (type) => {
        const event = row({
          type,
          agentId: 7,
          runtimeId: "runtime-1",
          executionGeneration: 1,
          spawnIncarnationId: "11111111-1111-4111-8111-111111111111",
          lastActivityAt: "2026-07-30T00:00:00.000Z",
        });
        expect(isUiHiddenJournalEvent(event.payload)).toBe(true);
        expect(uiEventWireFromRowOrNull(event)).toBeNull();
        expect(() => uiEventWireFromRow(event)).toThrow(/internal lifecycle journal event/);
        expect(event.eventType).toBe(type);
        expect(event.payload.type).toBe(type);
      },
    );

    it("routes SystemPushFailed through the control-event branch", () => {
      const wire = uiEventWireFromRow(row({ type: "SystemPushFailed", reason: "remote rejected" }));
      expect(wire.payload.type).toBe("SystemPushFailed");
    });

    it("replays historical and causally enriched task status events", () => {
      const historical = uiEventWireFromRow(
        row({
          type: "UserUpdateTaskStatus",
          userId: "",
          from: "running",
          to: "failed",
        }),
      );
      const enriched = uiEventWireFromRow(
        row({
          type: "UserUpdateTaskStatus",
          userId: "",
          from: "running",
          to: "failed",
          reason: "goal_child_failed",
          originTaskId: "child-task-225",
        }),
      );

      expect(historical.payload).toEqual({
        type: "UserUpdateTaskStatus",
        userId: "",
        from: "running",
        to: "failed",
      });
      expect(enriched.payload).toMatchObject({
        reason: "goal_child_failed",
        originTaskId: "child-task-225",
      });
    });

    it("routes DocumentUpdated through the control-event branch, carrying its prose", () => {
      const wire = uiEventWireFromRow(
        row({
          type: "DocumentUpdated",
          documentId: "01J-doc",
          documentProjectId: "project-owner",
          documentSeq: 3,
          title: "Product spec",
          kind: "product-spec",
          version: 7,
          action: "patched",
          text: "Product spec",
        }),
      );
      expect(wire.payload.type).toBe("DocumentUpdated");
      // `text` is the field the chat-text index reads; losing it in the wire
      // schema would drop document work out of the Messages group silently.
      expect(wire.payload).toMatchObject({
        text: "Product spec",
        version: 7,
        documentProjectId: "project-owner",
      });
    });

    it("keeps document ownership and move routing fields while old document rows still parse", () => {
      const historical = uiEventWireFromRow(
        row({
          type: "DocumentUpdated",
          documentId: "01J-old-doc",
          documentSeq: 2,
          title: "Old spec",
          kind: "product-spec",
          version: 1,
          action: "created",
          text: "Old spec",
        }),
      );
      expect(historical.payload).not.toHaveProperty("moveDirection");
      expect(historical.payload).not.toHaveProperty("documentProjectId");

      const moved = uiEventWireFromRow(
        row({
          type: "DocumentUpdated",
          documentId: "01J-doc",
          documentProjectId: "destination-project",
          documentSeq: 3,
          title: "Feature draft",
          kind: "feature",
          version: 8,
          action: "moved",
          moveDirection: "out",
          moveTaskDbId: "destination-task-db-id",
          moveTaskNumber: 42,
          text: "Feature draft",
        }),
      );
      expect(moved.payload).toMatchObject({
        action: "moved",
        moveDirection: "out",
        moveTaskDbId: "destination-task-db-id",
        moveTaskNumber: 42,
        documentProjectId: "destination-project",
      });
    });

    it("hides lifecycle rows persisted with an older shape, by type name", () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        // Pre-round rows carry `validationId` instead of `roundId`; pre-findings
        // completions also carry `verdict`. Neither parses against today's schema.
        const legacy = [
          { type: "PlanValidationStarted", cycle: 1, planId: "plan-1", validationId: "v-1" },
          {
            type: "PlanValidationCompleted",
            cycle: 1,
            planId: "plan-1",
            validationId: "v-1",
            verdict: "PASS",
          },
          {
            type: "ResultValidationCompleted",
            cycle: 1,
            roundId: "round-1",
            owner: { kind: "result", resultId: "result-1", attemptId: "attempt-1" },
            verdict: "FAIL",
          },
        ];
        for (const payload of legacy) {
          const legacyRow = row({ type: "ConversationReset" });
          legacyRow.eventType = payload.type;
          legacyRow.payload = payload as never;
          expect(isUiHiddenJournalEvent(legacyRow.payload)).toBe(true);
          expect(uiEventWireFromRowOrNull(legacyRow)).toBeNull();
          expect(() => uiEventWireFromRow(legacyRow)).toThrow(/internal lifecycle journal event/);
        }
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
    });

    it("keeps rendering the runtime signals that share a lifecycle type name", () => {
      const worktree = row({
        type: "WorktreeChanged",
        uncommittedOnly: true,
        agentId: "agent-1",
        dirty: false,
        changedFiles: [],
      });
      expect(isUiHiddenJournalEvent(worktree.payload)).toBe(false);
      expect(uiEventWireFromRow(worktree).payload.type).toBe("WorktreeChanged");
      const journal = row({
        type: "WorktreeChanged",
        agentId: 7,
        executionGeneration: 1,
        runtimeId: "runtime-1",
        spawnIncarnationId: crypto.randomUUID(),
        dirty: true,
        changedFileCount: 1,
        uncommittedOnly: true,
      });
      expect(isUiHiddenJournalEvent(journal.payload)).toBe(true);
      expect(uiEventWireFromRowOrNull(journal)).toBeNull();
    });

    it("drops the server-only follow-up intent from UserChat", () => {
      const wire = uiEventWireFromRow(
        row({
          type: "UserChat",
          userId: "u1",
          text: "one more thing",
          followupIntent: { kind: "closed_success_followup", cycle: 2 },
        }),
      );
      expect(wire.payload).toEqual({ type: "UserChat", userId: "u1", text: "one more thing" });
    });

    it("replays ValidationCompleted rows that carry removed verdict and round fields", () => {
      const completed = row({ type: "ConversationReset" });
      completed.eventType = "ValidationCompleted";
      completed.payload = {
        type: "ValidationCompleted",
        validationId: "validation-1",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
        verdict: "PASS",
        roundStatus: "settled",
        openFindingCount: 0,
        highestOpenSeverity: null,
      } as never;
      expect(uiEventWireFromRow(completed).payload).toEqual({
        type: "ValidationCompleted",
        validationId: "validation-1",
        kind: "result",
        validatorWire: "validator",
        attempt: 1,
      });
    });

    it("still routes a runtime signal through the wire-signal branch", () => {
      const wire = uiEventWireFromRow(
        row({ type: "SessionStarted", agentId: "agent-1", sessionId: "sess-1" }),
      );
      expect(wire.payload.type).toBe("SessionStarted");
    });

    it("binds replayed feedback to the requesting execution and ignores unbound history", () => {
      const survey = {
        type: "FeedbackRequested",
        agentId: "7",
        request: { question: "Rate?", options: [{ key: "3", label: "Good" }] },
      };
      const identity = { executionGeneration: 0, spawnIncarnationId: crypto.randomUUID() };
      const replay = (payload: object) =>
        uiEventWireFromRow({
          ...row(historicalRuntimeSignalSchema.parse(payload)),
          source: "runtime",
        });
      expect(pendingFeedbackRequests([replay({ ...survey, ...identity })])).toEqual([
        { id: "evt-1", agentId: "7", ...identity, request: survey.request },
      ]);
      expect(pendingFeedbackRequests([replay(survey)])).toEqual([]);
    });

    it("projects FeedbackResolved for every verbosity and folds the named step closed", () => {
      const resolved = {
        ...row({ type: "FeedbackResolved", agentId: "7", requestEventId: "evt-1" }),
        id: "evt-2",
        source: "user" as const,
      };
      const wire = uiEventWireFromRow(resolved);
      expect(uiEventWireSchema.parse(wire).payload).toEqual(resolved.payload);
      expect(isVisibleAtVerbosity({ eventType: wire.eventType }, "concise")).toBe(true);
      expect(eventToUserSignals(resolved.payload)).toEqual([]);
      const survey = uiEventWireFromRow({
        ...row(
          historicalRuntimeSignalSchema.parse({
            type: "FeedbackRequested",
            agentId: "7",
            executionGeneration: 0,
            spawnIncarnationId: crypto.randomUUID(),
            request: { question: "Rate?", options: [{ key: "0", label: "Dismiss" }] },
          }),
        ),
        source: "runtime",
      });
      expect(pendingFeedbackRequests([survey])).toHaveLength(1);
      expect(pendingFeedbackRequests([survey, wire])).toEqual([]);
    });

    it("carries a responding preview from the runtime signal to the status label", () => {
      const preview = "Still exploring: the inbound path";
      const signal = historicalRuntimeSignalSchema.parse({
        type: "AgentStateChanged",
        agentId: "7",
        state: { newState: "working", activity: { type: "responding", detail: preview } },
      });
      const wire = uiEventWireFromRow({ ...row(signal), source: "runtime" });
      const activity = latestWorkingActivityFromUiEvents([wire])?.activity;
      expect(activity).toEqual({ type: "responding", detail: preview });
      expect(activity && formatWorkingActivityLabel(activity)).toBe(preview);
    });
  });
});

describe("core origin conversation chip", () => {
  it("recognizes the canonical Slack tuple, not a provider-prefix token", () => {
    expect(
      isSlackOriginChannelKey(
        JSON.stringify([
          "slack",
          "thread",
          { installationId: "installation", channel: "C1", thread_ts: "1.0" },
        ]),
      ),
    ).toBe(true);
  });

  it.each([
    null,
    "slack:thread",
    "{}",
    "not json",
    JSON.stringify(["github", "issue", { issue: 1 }]),
  ])("does not advertise a Slack link for native, other-provider or malformed origin %s", (key) => {
    expect(isSlackOriginChannelKey(key)).toBe(false);
  });
});
