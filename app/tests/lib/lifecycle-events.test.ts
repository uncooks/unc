import { describe, expect, it } from "vitest";
import {
  agentLifecycleEventPayloadSchema,
  isMemberValidationCancellation,
  lifecycleEventPayloadSchema,
  MEMBER_VALIDATION_CANCEL_REASONS,
  taskLifecycleEventPayloadSchema,
} from "@/lib/lifecycle-events";
import type { EventPayloadJson } from "@/server/db/json-types";
import { eventToUserSignals } from "@/server/engine/events";

describe("lifecycle event payload contract", () => {
  it("accepts task, exact-owner validation, Result, and agent facts", () => {
    expect(
      taskLifecycleEventPayloadSchema.parse({
        type: "ValidationUnavailable",
        cycle: 2,
        roundId: null,
        owner: { kind: "result", resultId: "result-1", attemptId: "attempt-2" },
        reason: "no validator is configured",
      }),
    ).toMatchObject({ type: "ValidationUnavailable" });
    expect(
      taskLifecycleEventPayloadSchema.parse({
        type: "ResultValidationStarted",
        cycle: 2,
        roundId: "validation-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "attempt-2" },
      }),
    ).toMatchObject({ owner: { kind: "result", attemptId: "attempt-2" } });
    expect(
      taskLifecycleEventPayloadSchema.parse({
        type: "ResultValidationCompleted",
        cycle: 2,
        roundId: "validation-2",
        owner: { kind: "repository_head", headSha: "0123456" },
      }),
    ).toMatchObject({ owner: { kind: "repository_head", headSha: "0123456" } });
    expect(
      lifecycleEventPayloadSchema.parse({
        type: "ResultPublished",
        cycle: 2,
        resultId: "result-1",
        attemptId: "attempt-2",
        itemId: "item-1",
        publicationId: "publication-1",
      }),
    ).toMatchObject({ type: "ResultPublished" });
    expect(
      agentLifecycleEventPayloadSchema.parse({
        type: "AgentLifecycleStateChanged",
        agentId: 9,
        runtimeId: "runtime-1",
        executionGeneration: 3,
        spawnIncarnationId: "1fe21bf0-a3b6-4557-b719-5c04a19bd1f0",
        turnEpoch: 7,
        state: "working",
      }),
    ).toMatchObject({ type: "AgentLifecycleStateChanged", agentId: 9 });
    expect(
      agentLifecycleEventPayloadSchema.parse({
        type: "CommitDetected",
        agentId: 9,
        runtimeId: "runtime-1",
        executionGeneration: 3,
        spawnIncarnationId: "1fe21bf0-a3b6-4557-b719-5c04a19bd1f0",
        sha: "0123456",
        branch: "feature/runtime-events",
        message: "Record runtime lifecycle facts",
        changedFileCount: 0,
      }),
    ).toMatchObject({ type: "CommitDetected", sha: "0123456" });
  });

  it("accepts every repository-head validation outcome and rejects legacy Result owners", () => {
    const owner = { kind: "repository_head" as const, headSha: "abcdef0" };
    for (const payload of [
      { type: "ResultValidationStarted" as const, cycle: 1, roundId: "v-start", owner },
      {
        type: "ResultValidationCompleted" as const,
        cycle: 1,
        roundId: "v-pass",
        owner,
      },
      {
        type: "ResultValidationCompleted" as const,
        cycle: 1,
        roundId: "v-fail",
        owner,
      },
      { type: "ResultValidationErrored" as const, cycle: 1, roundId: "v-error", owner },
      { type: "ResultValidationCancelled" as const, cycle: 1, roundId: "v-cancel", owner },
      {
        type: "ValidationUnavailable" as const,
        cycle: 1,
        roundId: null,
        owner,
        reason: "offline",
      },
    ]) {
      expect(taskLifecycleEventPayloadSchema.safeParse(payload).success, payload.type).toBe(true);
    }

    expect(
      taskLifecycleEventPayloadSchema.safeParse({
        type: "ResultValidationErrored",
        cycle: 1,
        resultId: "legacy-result",
        attemptId: "legacy-attempt",
        roundId: "legacy-validation",
      }).success,
    ).toBe(false);
  });

  it("tells a member's round cancellation from a validator that could not run", () => {
    const fact = (reason: string, cause?: "member") =>
      taskLifecycleEventPayloadSchema.parse({
        type: "ValidationUnavailable",
        cycle: 1,
        roundId: "round-1",
        owner: { kind: "result", resultId: "result-1", attemptId: "attempt-1" },
        reason,
        ...(cause ? { cause } : {}),
      });
    const member = fact(MEMBER_VALIDATION_CANCEL_REASONS.cancelled, "member");
    if (member.type !== "ValidationUnavailable") throw new Error("unexpected fact");
    expect(isMemberValidationCancellation(member)).toBe(true);
    // Facts written before `cause` existed carry only the member reason.
    for (const reason of Object.values(MEMBER_VALIDATION_CANCEL_REASONS))
      expect(isMemberValidationCancellation({ reason })).toBe(true);
    expect(isMemberValidationCancellation({ reason: "no validation pass completed" })).toBe(false);
    expect(isMemberValidationCancellation({ reason: "No eligible validator is available." })).toBe(
      false,
    );
    expect(() => taskLifecycleEventPayloadSchema.parse({ ...member, cause: "system" })).toThrow();
  });

  it("does not admit full task-state snapshots", () => {
    expect(
      taskLifecycleEventPayloadSchema.safeParse({
        type: "TaskExecutionStarted",
        cycle: 1,
        planId: null,
        state: { phase: "execute" },
      }).success,
    ).toBe(false);
  });

  it("requires adjacent cycles for explicit reopen", () => {
    expect(
      taskLifecycleEventPayloadSchema.safeParse({
        type: "TaskReopened",
        previousCycle: 1,
        cycle: 3,
      }).success,
    ).toBe(false);
  });

  it("rejects incomplete agent process identity", () => {
    expect(
      agentLifecycleEventPayloadSchema.safeParse({
        type: "AgentLifecycleSpawned",
        agentId: 9,
        runtimeId: "runtime-1",
        executionGeneration: 3,
        pid: 42,
      }).success,
    ).toBe(false);
    expect(
      agentLifecycleEventPayloadSchema.safeParse({
        type: "AgentLifecycleSpawned",
        agentId: 9,
        runtimeId: "runtime-1",
        executionGeneration: 3,
        spawnIncarnationId: null,
        pid: 42,
        turnEpoch: 0,
      }).success,
    ).toBe(false);
    expect(
      agentLifecycleEventPayloadSchema.safeParse({
        type: "AgentLifecycleSpawned",
        agentId: 9,
        runtimeId: "runtime-1",
        executionGeneration: 0,
        spawnIncarnationId: null,
        pid: 42,
        turnEpoch: 0,
      }).success,
    ).toBe(true);
  });

  it("TaskCompleted names a closing Result only as an exact, strict pointer", () => {
    const base = { type: "TaskCompleted", cycle: 2, cause: "user" } as const;
    const closingResult = {
      cycle: 1,
      resultId: "result-1",
      attemptId: "attempt-1",
      reviewId: "review-1",
    };
    expect(taskLifecycleEventPayloadSchema.parse(base)).not.toHaveProperty("closingResult");
    expect(taskLifecycleEventPayloadSchema.parse({ ...base, closingResult })).toMatchObject({
      closingResult,
    });
    const withoutReview = { cycle: 1, resultId: "result-1", attemptId: "attempt-1" };
    expect(
      taskLifecycleEventPayloadSchema.safeParse({ ...base, closingResult: withoutReview }).success,
    ).toBe(false);
    expect(
      taskLifecycleEventPayloadSchema.safeParse({
        ...base,
        closingResult: { ...closingResult, summary: "extra" },
      }).success,
    ).toBe(false);
  });

  it("participates in stored event signal mapping", () => {
    const payload = taskLifecycleEventPayloadSchema.parse({
      type: "TaskCompleted",
      cycle: 1,
      cause: "user",
    }) satisfies EventPayloadJson;
    expect(eventToUserSignals(payload)).toEqual([
      { tag: "taskStateChanged" },
      { tag: "taskListChanged" },
      { tag: "taskChanged" },
    ]);
  });
});
