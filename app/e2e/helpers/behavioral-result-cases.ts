import { expect, type Page } from "@playwright/test";
import { readAgentSession, readAgentTurns } from "./agent-script";
import { approvePlan } from "./behavioral-review";
import { behavioralState, worktreeHead } from "./behavioral-state";
import type { BehavioralRuntime } from "./behavioral-runtime";

/** Retry across a real publication boundary and hold the new validator until the effect defers. */
export function validationDuringPublication(
  fixture: BehavioralRuntime,
  state: ReturnType<typeof behavioralState>,
  landing:
    | "push"
    | "linkedRead"
    | "beforeSend"
    | { report: () => string | null; release: () => void },
) {
  const { client } = fixture.seeded;
  const reviewer = fixture.gate(
    `validation-during-${typeof landing === "string" ? landing : "receipt"}`,
  );
  const hold = async (value: boolean, chainRefund = false) => {
    if (typeof landing !== "string") {
      if (!value) landing.release();
      return landing.report();
    }
    const result = await client.e2e.setResultPublishHold.mutate({
      ...state.owner,
      landing,
      chainRefund,
      hold: value,
    });
    return "pushId" in result ? (result.pushId ?? null) : null;
  };
  const publications = () =>
    client.e2e.dispatchTaskEffects.mutate({
      ...state.owner,
      kinds: ["result_publish"],
      observe: true,
    });
  return {
    reviewer,
    hold,
    async retry(
      check?: (id: string, phase: "held" | "deferred") => Promise<void>,
      order?: "releaseFirst" | "refundLast" | "cancel" | "expired",
    ) {
      const result = await state.waitForAttempts(1);
      const attemptId = required(result?.currentAttemptId, "Submitted attempt");
      await expect.poll(() => hold(true), { timeout: 40_000 }).not.toBeNull();
      const heldId = required(await hold(true), "Held publication push");
      await check?.(heldId, "held");
      const original = required((await publications())[0], "Publication effect");
      expect(original.target).toBe(attemptId);
      // A start ACK can already have parked the effect before the push report arrives.
      if (typeof landing === "string") expect(original.state).toBe("leased");
      else expect(["leased", "pending"]).toContain(original.state);
      const retry = await client.task.retryResultValidation.mutate({
        ...state.owner,
        resultId: required(result, "Result").id,
        attemptId,
        commandId: crypto.randomUUID(),
      });
      expect(retry.status).toBe("started");
      // Finish reviewer startup before releasing the socket fence: a busy
      // task during spawn proves contention, not validation refusal.
      if (order === "refundLast") {
        await client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["agent_spawn_request"],
        });
        await client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["runtime_spawn", "runtime_wake"],
        });
        await fixture.waitForGate(reviewer);
      }
      const window = order
        ? await client.e2e.setValidationPushWindow.mutate({
            ...state.owner,
            pushId: heldId,
            expired: order === "expired",
          })
        : null;
      const refund = (value: boolean) =>
        client.e2e.setResultPublishHold.mutate({
          ...state.owner,
          landing: "beforeRefund",
          hold: value,
        });
      if (order) await client.e2e.setResultPublishHold.mutate({ ...state.owner, hold: true });
      const pushId = required(
        await hold(false, order === "refundLast"),
        "Held publication landing",
      );
      expect(pushId).toBe(heldId);
      if (order === "refundLast") {
        await expect
          .poll(
            async () => {
              const gate = await refund(true);
              return "pushId" in gate ? gate.pushId : null;
            },
            { timeout: 40000 },
          )
          .toBe(pushId);
        await fixture.release(reviewer);
        await state.waitForValidation({
          kind: "result",
          status: "completed",
          roundStatus: "settled",
          attemptId,
        });
        try {
          expect(
            await client.e2e.runPublicationPushDeadline.mutate({
              ...state.owner,
              pushId,
              heldRefund: required(window, "Captured deadline claim"),
            }),
          ).toEqual({ id: pushId, rearmed: true });
          await check?.(pushId, "held");
        } finally {
          await refund(false);
        }
      }
      await expect.poll(publications, { timeout: 40_000 }).toMatchObject([
        {
          id: original.id,
          state: "pending",
          lastError: null,
          retryAttempts: original.retryAttempts,
        },
      ]);
      if (order !== "refundLast") {
        await fixture.waitForGate(reviewer);
        await state.waitForValidation({ kind: "result", status: "running", attemptId });
        expect((await state.results()).currentResult?.attempts.at(-1)?.publication).toMatchObject({
          state: "pending",
          retryable: false,
          failure: null,
          designation: null,
        });
        expect(
          (await client.e2e.inspectForge.query({ projectId: state.owner.projectId })).events.filter(
            (event) =>
              event.taskId === state.owner.taskId && event.eventType === "ResultPublicationFailed",
          ),
        ).toEqual([]);
        await check?.(pushId, "deferred");
        if (order === "cancel" && window) {
          await client.task.cancelValidation.mutate({
            ...state.owner,
            roundId: window.roundId,
            target: { targetKind: "result", resultId: required(result, "Result").id, attemptId },
            commandId: crypto.randomUUID(),
          });
          await fixture.release(reviewer);
        } else {
          await fixture.release(reviewer);
          await state.waitForValidation({
            kind: "result",
            status: "completed",
            roundStatus: "settled",
            attemptId,
          });
        }
      }
      if (window) {
        if (order === "expired") {
          expect(
            await client.e2e.runPublicationPushDeadline.mutate({ ...state.owner, pushId }),
          ).toEqual({ id: pushId, rearmed: false });
        } else
          for (const probeAt of [window.oldDeadline + 1, Date.now() + 6000]) {
            expect(
              await client.e2e.runPublicationPushDeadline.mutate({
                ...state.owner,
                pushId,
                probeAt,
              }),
            ).toEqual({ id: pushId, rearmed: true });
          }
      }
      return { pushId, effectId: original.id };
    },
  };
}

export async function startResultCase(
  fixture: BehavioralRuntime,
  page: Page,
  effort: "light" | "medium" | "full",
) {
  page.setDefaultTimeout(20_000);
  await fixture.boot();
  await fixture.go();
  await behavioralState(fixture).waitForPlan();
  await approvePlan(page);
  await fixture.seeded.client.task.setValidationEffort.mutate({
    ...behavioralState(fixture).owner,
    effort,
  });
}
export async function releaseObservedCommit(fixture: BehavioralRuntime, gate: string) {
  await fixture.waitForGate(gate);
  const state = behavioralState(fixture);
  const agent = (await state.agents()).agents.find(
    (row) => row.roleId === fixture.seeded.roleIds.Coordinator,
  );
  if (!agent?.worktreePath) throw new Error("Coordinator worktree missing");
  const sha = await worktreeHead(agent.worktreePath);
  await state.waitForCommit({
    agentId: agent.id,
    branch: fixture.branch("coordinator", fixture.task),
    sha,
  });
  await fixture.release(gate);
  return { agentId: agent.id, sha, worktree: agent.worktreePath };
}
export async function scriptBag(fixture: BehavioralRuntime, handle = "coordinator") {
  const session = await readAgentSession(fixture.fakeAgentDir, fixture.branch(handle));
  return session.bag;
}
export async function assertResultCaseTurns(
  fixture: BehavioralRuntime,
  validators: string[] = ["reviewer"],
) {
  for (const handle of ["coordinator", ...validators]) {
    const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
    expect(turns.length).toBeGreaterThan(0);
    for (const turn of turns) {
      expect(turn.matcher, turn.input).not.toBe("fallback");
      expect(turn.error, turn.input).toBeNull();
      for (const call of turn.toolCalls) {
        if (call.error) expect(call.error).toContain(call.expectedError);
        else expect(call.expectedError).toBeUndefined();
      }
    }
  }
}
export function required<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`${label} is missing`);
  return value;
}
