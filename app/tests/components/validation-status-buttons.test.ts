import { QueryClient } from "@tanstack/react-query";
import type { ReactNode, SetStateAction } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { splitButtonMenuClass, type SplitButtonItem } from "@/components/ui/split-button";
import type { ResultReviewTarget } from "@/hooks/use-result-review";
import type { TaskAvailableAction } from "@/lib/task-state/presentation-dto";
import type { ResultTaskAttemptView, ResultTaskView } from "@/server/engine/results/task-view";
import { deferred } from "../helpers/client-commands";
import { must } from "../helpers/assert";

// eslint-disable-next-line typescript/no-restricted-types -- Hook slots hold values of every hook's type.
type HookSlot = unknown;
// eslint-disable-next-line typescript/no-restricted-types -- Mutation variables differ per procedure.
type Variables = unknown;
interface MutationOptions {
  onSuccess?: (response: { status: string }) => Promise<void>;
  onError?: (error: Error) => void;
}

interface SentVariables {
  commandId: string;
}

interface SplitProps {
  tone?: "attention";
  primaryLabel: ReactNode;
  primaryPending?: boolean;
  items: SplitButtonItem[];
}

const state = vi.hoisted(() => ({
  slots: new Map<number, HookSlot>(),
  cursor: 0,
  client: null as QueryClient | null,
  submit: vi.fn<(decision: string) => Promise<boolean>>(),
  mutationOptions: new Map<string, MutationOptions>(),
  invalidations: new Map<string, Promise<void>>(),
  invalidated: [] as string[],
  /** Held mutation responses per procedure; absent ones resolve at once. */
  network: new Map<string, Promise<{ status: string }>>(),
  sent: [] as { procedure: string; variables: SentVariables }[],
  /** One `task.validationSlice` network read. */
  sliceRead: vi.fn<() => Promise<object>>(),
}));

interface SliceInput {
  projectId: string;
  taskId: string;
}
interface SliceFetchOptions {
  staleTime: number;
  retry: (failures: number, error: Error) => boolean;
}
function sliceKey(procedure: string, input: SliceInput) {
  return [["task", procedure], { input, type: "query" }];
}

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: <T>(initial: T): [T, (next: SetStateAction<T>) => void] => {
    const index = state.cursor++;
    if (!state.slots.has(index)) state.slots.set(index, initial);
    return [
      state.slots.get(index) as T,
      (next) => {
        state.slots.set(
          index,
          typeof next === "function"
            ? (next as (value: T) => T)(state.slots.get(index) as T)
            : next,
        );
      },
    ];
  },
  useRef: <T>(current: T) => ({ current }),
  useCallback: <T>(fn: T) => fn,
  useEffect: () => undefined,
}));
// TanStack is externalized, so its hooks bind to the unmocked React; the
// mutation-count hook reads the test's client through the same filter path.
vi.mock("@tanstack/react-query", async (original) => {
  const actual = await original<typeof import("@tanstack/react-query")>();
  return {
    ...actual,
    useIsMutating: (filters: Parameters<QueryClient["isMutating"]>[0]) =>
      must(state.client, "query client").isMutating(filters),
  };
});
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({
    actionsConfirmed: true,
    canRetryResult: true,
    canControlAgents: true,
    canDecidePlan: true,
    isSliceConfirmed: () => true,
  }),
}));
vi.mock("@/hooks/use-result-review", () => ({
  useResultReview: () => ({
    review: { isPending: false },
    submitDecision: state.submit,
    pendingCommand: undefined,
  }),
}));
vi.mock("@/hooks/use-task-command", () => ({
  useTaskCommand: () => ({ persisting: false, entries: [], pending: false }),
}));
vi.mock("@/components/command-draft-provider", () => ({ useCommandDraftStore: () => ({}) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
/**
 * tRPC with the network replaced: `mutate` runs a real mutation in the test's
 * QueryClient under the procedure's real mutation key, so pending state,
 * the awaited `onSuccess` and cross-surface observers behave as in the app.
 */
vi.mock("@/components/providers", () => {
  return {
    trpc: {
      useUtils: () => ({
        task: new Proxy(
          {},
          {
            get: (_target, procedure: string) => ({
              invalidate: () => {
                state.invalidated.push(`task.${procedure}`);
                return state.invalidations.get(`task.${procedure}`) ?? Promise.resolve();
              },
              // A real `fetchQuery` against the test's client, so staleness
              // and retry decide whether the slice is read again.
              fetch: (input: SliceInput, options: SliceFetchOptions) =>
                must(state.client, "query client").query({
                  ...options,
                  retryDelay: 0,
                  queryKey: sliceKey(procedure, input),
                  queryFn: () => state.sliceRead(),
                }),
            }),
          },
        ),
        project: {
          getResultView: {
            invalidate: (input: { resultId: string }) => {
              state.invalidated.push(`project.getResultView:${input.resultId}`);
              return Promise.resolve();
            },
          },
        },
      }),
      task: new Proxy(
        {},
        {
          get: (_target, procedure: string) => ({
            _def: () => ({ path: ["task", procedure] }),
            useMutation: (options: MutationOptions) => {
              state.mutationOptions.set(procedure, options);
              return {
                isPending: false,
                mutate: (variables: Variables) => {
                  state.sent.push({ procedure, variables: variables as SentVariables });
                  const client = must(state.client, "query client");
                  void client
                    .getMutationCache()
                    .build(client, {
                      mutationKey: [["task", procedure]],
                      mutationFn: () =>
                        state.network.get(procedure) ?? Promise.resolve({ status: "started" }),
                      onSuccess: options.onSuccess,
                      onError: options.onError,
                    })
                    .execute(variables)
                    .catch(() => undefined);
                },
              };
            },
          }),
        },
      ),
    },
  };
});

import { PlanReviewStatusButton } from "@/components/plan-review-status-button";
import { ResultReviewStatusButton } from "@/components/result-review-status-button";
import { usePlanValidationRequest } from "@/hooks/use-plan-validation-request";
import { useResultValidationRequest } from "@/hooks/use-result-validation-request";
import { useValidationRequestPending } from "@/hooks/use-validation-request-pending";
import { resetClientCacheGeneration } from "@/lib/client-cache/generation";

const network = state.network;

const attempt = {
  id: "attempt",
  documentApplicationPending: false,
  publication: { state: "designated" },
  validation: { status: "not_required", roundId: null },
} as ResultTaskAttemptView;
const result = {
  id: "result",
  currentAttemptId: "attempt",
  attempts: [attempt],
  mergePending: false,
  canMemberApprove: false,
  canMemberAccept: true,
  canMemberAcceptAndPublish: false,
  canMemberAcceptAndMerge: true,
} as ResultTaskView;
const acceptAction: TaskAvailableAction = {
  kind: "accept_deliverable",
  ownerKind: "result",
  ownerId: "result",
};
const reviewTarget: ResultReviewTarget = {
  resultId: "result",
  attemptId: "attempt",
  action: acceptAction,
  acceptAction,
};
const snapshot = {
  taskState: {},
  workflow: { coordinatorRoleId: "coordinator-role" },
  defaultValidatorRoleId: "validator-role",
  goalPlanValidatorRoleId: null,
  agents: [{ id: 1, roleId: "coordinator-role", wireName: "coordinator", executionGeneration: 2 }],
};

/** Lets the mutation's dispatches and awaited callbacks run. */
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function renderResult(
  options: { codeReviewing?: boolean; onValidate?: () => void; result?: ResultTaskView } = {},
): SplitProps {
  state.cursor = 0;
  const element = ResultReviewStatusButton({
    projectId: "project",
    taskId: "task",
    result: options.result ?? result,
    reviewTarget,
    codeValidateItem: {
      key: "validate-code",
      label: "Validate code",
      onSelect: options.onValidate ?? vi.fn(),
      testId: "status-validate-code",
    },
    codeReviewing: options.codeReviewing ?? false,
    onSettled: () => Promise.resolve(),
    onOpen: vi.fn(),
  });
  // The component returns the SplitButton element; its props are what it draws.
  return element.props as SplitProps;
}

function item(props: SplitProps, testId: string): SplitButtonItem {
  return must(
    props.items.find((candidate) => candidate.testId === testId),
    testId,
  );
}

beforeEach(() => {
  state.slots.clear();
  state.client = new QueryClient();
  state.mutationOptions.clear();
  state.invalidations.clear();
  state.invalidated = [];
  network.clear();
  state.sent = [];
  state.sliceRead.mockReset();
  state.sliceRead.mockResolvedValue({});
  vi.clearAllMocks();
});

describe("SplitButton menu colour", () => {
  it("matches the segments: filled → primary, attention → amber, neutral outline → plain", () => {
    expect(splitButtonMenuClass({})).toBe("menu-primary");
    expect(splitButtonMenuClass({ variant: "default" })).toBe("menu-primary");
    expect(splitButtonMenuClass({ variant: "outline", tone: "attention" })).toBe("menu-attention");
    expect(splitButtonMenuClass({ variant: "outline" })).toBeUndefined();
  });
});

describe("ResultReviewStatusButton", () => {
  it("asks for the decision in the attention tone, so its menu turns amber too", () => {
    expect(renderResult().tone).toBe("attention");
    expect(renderResult({ codeReviewing: true }).tone).toBeUndefined();
  });

  it.each([
    ["status-result-accept", "Accepting the Result"],
    ["status-result-accept-and-merge", "Merging the Result"],
  ])("spins from the %s click, before the outbox write resolves", async (testId, label) => {
    const write = deferred<boolean>();
    state.submit.mockReturnValueOnce(write.promise);
    const idle = renderResult();
    expect(idle.primaryPending).toBe(false);
    item(idle, testId).onSelect();

    const sending = renderResult();
    expect(sending.primaryPending).toBe(true);
    expect(JSON.stringify(sending.primaryLabel)).toContain(label);
    expect(sending.items).toEqual([]);

    // A refused write hands the button back.
    write.resolve(false);
    await flush();
    expect(renderResult().primaryPending).toBe(false);
  });

  it("spins from the Validate click through the post-success slice read", async () => {
    const response = deferred<{ status: string }>();
    network.set("requestValidation", response.promise);
    const settle = deferred<undefined>();
    const validation = useResultValidationRequest({
      projectId: "project",
      taskId: "task",
      snapshot,
      currentResult: { id: "result", currentAttemptId: "attempt" },
      noun: "Code",
      onSettled: () => settle.promise,
    });
    const idle = renderResult({ onValidate: validation.request });
    expect(idle.primaryPending).toBe(false);
    item(idle, "status-validate-code").onSelect();
    await flush();

    expect(renderResult().primaryPending).toBe(true);
    // The drawer's retry reads the same per-task pending state.
    expect(useValidationRequestPending("task", { kind: "result" })).toBe(true);
    expect(useValidationRequestPending("other-task", { kind: "result" })).toBe(false);

    // Success while the validation slice read is still out: still spinning.
    response.resolve({ status: "started" });
    await flush();
    expect(renderResult().primaryPending).toBe(true);

    // The slice is back with the queued pass: `codeReviewing` takes over.
    settle.resolve(undefined);
    await flush();
    expect(renderResult().primaryPending).toBe(false);
    expect(renderResult({ codeReviewing: true }).primaryPending).toBe(true);
  });

  it("cancels the running pass's round on the attempt under review", async () => {
    const running: ResultTaskAttemptView = {
      ...attempt,
      validation: { ...attempt.validation, status: "running", roundId: "round-1" },
    };
    const validating: ResultTaskView = { ...result, attempts: [running] };
    // No cancel without a live pass.
    expect(
      renderResult({ result: validating }).items.some(
        (candidate) => candidate.testId === "status-cancel-result-validation",
      ),
    ).toBe(false);
    item(
      renderResult({ result: validating, codeReviewing: true }),
      "status-cancel-result-validation",
    ).onSelect();
    await flush();
    expect(state.sent).toEqual([
      {
        procedure: "cancelValidation",
        variables: {
          projectId: "project",
          taskId: "task",
          roundId: "round-1",
          target: { targetKind: "result", resultId: "result", attemptId: "attempt" },
          commandId: expect.any(String) as string,
        },
      },
    ]);
  });

  describe("after admission", () => {
    const admittedAt = 2_000;
    const codeValidation = {
      projectId: "project",
      taskId: "task",
      snapshot,
      currentResult: { id: "result", currentAttemptId: "attempt" },
      noun: "Code",
      onSettled: () => Promise.resolve(),
    };
    async function admit(sliceUpdatedAt: number, validation: { request: () => void }) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(sliceUpdatedAt);
      must(state.client, "query client").setQueryData(
        sliceKey("validationSlice", { projectId: "project", taskId: "task" }),
        {},
      );
      vi.setSystemTime(admittedAt);
      item(renderResult({ onValidate: validation.request }), "status-validate-code").onSelect();
      await flush();
    }
    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps spinning through failed slice reads until one lands", async () => {
      // The host's refetch failed: the cached slice predates the admission.
      const outage = deferred<object>();
      const recovered = deferred<object>();
      const secondRead = deferred<undefined>();
      state.sliceRead.mockImplementationOnce(() => outage.promise);
      state.sliceRead.mockImplementationOnce(() => {
        secondRead.resolve(undefined);
        return recovered.promise;
      });
      await admit(1_000, useResultValidationRequest(codeValidation));
      expect(state.invalidated).toContain("project.getResultView:result");
      expect(state.sliceRead).toHaveBeenCalledOnce();
      expect(renderResult().primaryPending).toBe(true);

      outage.reject(new Error("fetch failed"));
      await secondRead.promise;
      expect(renderResult().primaryPending).toBe(true);

      recovered.resolve({});
      await flush();
      expect(renderResult().primaryPending).toBe(false);
    });

    it("hands over at once when the slice landed after admission", async () => {
      await admit(admittedAt + 1, useResultValidationRequest(codeValidation));
      expect(state.sliceRead).not.toHaveBeenCalled();
      expect(renderResult().primaryPending).toBe(false);
    });
  });
});

describe("PlanReviewStatusButton", () => {
  function renderPlan(
    onSettled: () => Promise<void>,
    planValidating = false,
    planId = "plan",
    planPassIds: readonly string[] = [],
    cancelRoundId: string | null = null,
  ): SplitProps {
    state.cursor = 0;
    const element = PlanReviewStatusButton({
      projectId: "project",
      taskId: "task",
      planId,
      isGoal: false,
      validationAllowed: true,
      snapshot,
      planPassIds,
      onSettled,
      awaitingApproval: true,
      hasValidator: true,
      planValidating,
      validationFailed: false,
      planAttempts: 0,
      validationEffort: "off",
      cancelRoundId,
      onOpen: vi.fn(),
    });
    return element.props as SplitProps;
  }
  // The approval view's own hook instance, as PlanApprovalView calls it.
  const useApprovalView = (planId: string, passIds: readonly string[] = []) =>
    usePlanValidationRequest({
      projectId: "project",
      taskId: "task",
      planId,
      isGoal: false,
      allowed: true,
      canDecide: true,
      snapshot,
      passIds,
      onSettled: () => Promise.resolve(),
    });

  it("spins from the Validate click and shares the pending state with the approval view", async () => {
    const response = deferred<{ status: string }>();
    network.set("requestValidation", response.promise);
    const settle = deferred<undefined>();
    const onSettled = () => settle.promise;
    const idle = renderPlan(onSettled);
    expect(idle.primaryPending).toBe(false);
    item(idle, "status-validate-plan").onSelect();
    await flush();

    const sending = renderPlan(onSettled);
    expect(sending.primaryPending).toBe(true);
    expect(item(sending, "status-validate-plan").disabled).toBe(true);
    // Opening the approval view mid-request: its Validate is pending too.
    expect(useApprovalView("plan").isPending).toBe(true);
    expect(useApprovalView("other-plan").isPending).toBe(false);

    response.resolve({ status: "started" });
    await flush();
    expect(renderPlan(onSettled).primaryPending).toBe(true);
    expect(useApprovalView("plan").isPending).toBe(true);

    settle.resolve(undefined);
    await flush();
    expect(renderPlan(onSettled).primaryPending).toBe(false);
    expect(renderPlan(onSettled, true).primaryPending).toBe(true);
  });

  it("cancels the running round on the Plan while a pass runs", async () => {
    const onSettled = () => Promise.resolve();
    const hasCancel = (props: SplitProps) =>
      props.items.some((candidate) => candidate.testId === "status-cancel-plan-validation");
    expect(hasCancel(renderPlan(onSettled, false, "plan", [], "round-1"))).toBe(false);
    expect(hasCancel(renderPlan(onSettled, true, "plan", [], null))).toBe(false);
    item(
      renderPlan(onSettled, true, "plan", [], "round-1"),
      "status-cancel-plan-validation",
    ).onSelect();
    await flush();
    expect(state.sent).toEqual([
      {
        procedure: "cancelValidation",
        variables: {
          projectId: "project",
          taskId: "task",
          roundId: "round-1",
          target: { targetKind: "plan", planId: "plan" },
          commandId: expect.any(String) as string,
        },
      },
    ]);
  });

  it("reuses the command id after a lost response across remounts and surfaces", async () => {
    // Every response is lost: the server may have admitted each send.
    const lost = Promise.reject(new Error("fetch failed"));
    lost.catch(() => undefined);
    network.set("requestValidation", lost);
    const onSettled = () => Promise.resolve();
    item(renderPlan(onSettled, false, "lost-plan"), "status-validate-plan").onSelect();
    await flush();
    expect(renderPlan(onSettled, false, "lost-plan").primaryPending).toBe(false);

    // Opening the approval view unmounts the status button: its retry is the
    // same command, and so is the one from a freshly mounted status button.
    useApprovalView("lost-plan").request();
    await flush();
    state.slots.clear();
    item(renderPlan(onSettled, false, "lost-plan"), "status-validate-plan").onSelect();
    await flush();
    const ids = state.sent.map((sent) => sent.variables.commandId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  it("mints a fresh command id once the slice shows a pass on the Plan", async () => {
    const lost = Promise.reject(new Error("fetch failed"));
    lost.catch(() => undefined);
    network.set("requestValidation", lost);
    const onSettled = () => Promise.resolve();
    item(renderPlan(onSettled, false, "seen-plan", ["older"]), "status-validate-plan").onSelect();
    await flush();
    // Realtime shows the admitted pass, finished: Re-validate is a new request,
    // from either surface; still-ambiguous retries of it keep its own id.
    useApprovalView("seen-plan", ["admitted", "older"]).request();
    await flush();
    item(
      renderPlan(onSettled, false, "seen-plan", ["admitted", "older"]),
      "status-validate-plan",
    ).onSelect();
    await flush();
    const [first, revalidate, retry] = state.sent.map((sent) => sent.variables.commandId);
    expect(revalidate).not.toBe(first);
    expect(retry).toBe(revalidate);
  });

  it("forgets open command ids when the client cache resets on sign-in or sign-out", async () => {
    const lost = Promise.reject(new Error("fetch failed"));
    lost.catch(() => undefined);
    network.set("requestValidation", lost);
    useApprovalView("principal-plan").request();
    await flush();
    resetClientCacheGeneration();
    useApprovalView("principal-plan").request();
    await flush();
    const [before, after] = state.sent.map((sent) => sent.variables.commandId);
    expect(after).not.toBe(before);
  });
});

describe("useResultReview validation retry", () => {
  it("stays pending after success until the validation slice and target are refetched", async () => {
    const { useResultReview } = await vi.importActual<typeof import("@/hooks/use-result-review")>(
      "@/hooks/use-result-review",
    );
    useResultReview({
      projectId: "project",
      taskId: "task",
      result,
      attempt,
      reviewTarget,
      context: null,
    });
    for (const procedure of ["requestValidation", "retryResultValidation"]) {
      state.invalidated = [];
      const slice = deferred<undefined>();
      state.invalidations.set("task.validationSlice", slice.promise);
      let settled = false;
      const success = must(
        state.mutationOptions.get(procedure)?.onSuccess,
        procedure,
      )({ status: "started" }).then(() => {
        settled = true;
      });
      await flush();
      expect(state.invalidated).toEqual(
        expect.arrayContaining(["task.validationSlice", "task.getValidationTarget"]),
      );
      expect(settled).toBe(false);
      slice.resolve(undefined);
      await success;
      expect(settled).toBe(true);
    }
  });
});
