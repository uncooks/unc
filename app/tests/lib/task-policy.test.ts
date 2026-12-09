import { buildTaskAssignment } from "@/server/engine/messages/assignments";
import { describe, expect, it } from "vitest";
import {
  classifyTaskConsumer,
  deriveExecutionPolicy,
  executionPolicyFields,
  hasConversationRetention,
  isAutonomousTask,
  startsPlanless,
  taskCreationPolicy,
  taskPolicyForIdentity,
  taskPolicyForKindChange,
  withTaskExecutionPolicy,
  type LegacyTaskPolicyIdentity,
} from "@/lib/task-policy";

describe("execution policy", () => {
  it("keeps parent-reviewed Other children behind Result acceptance", () => {
    expect(taskCreationPolicy({ product: "other", parentReviewed: true })).toEqual({
      deliveryCode: "not_required",
      resultRequirement: "required",
    });
    const task = withTaskExecutionPolicy({
      kind: "regular",
      origin: "ui",
      parentTaskId: "collab",
      goalTaskId: null,
      deliveryCode: "not_required",
      integrationOriginChannelKey: null,
    });
    expect(task.executionPolicy.resultRequirement).toBe("required");
    expect(task.executionPolicy.autonomous).toBe(false);
    const edited = taskPolicyForIdentity(
      { ...task, workflowId: "standard" },
      { planApproval: true },
    );
    expect(edited).toMatchObject({ resultRequirement: "required", userManaged: false });
  });
  it("reproduces every legacy identity, product, plan gate and goal-child combination", () => {
    const kinds = ["regular", "collab", "manager", "goal"] as const;
    const origins = ["ui", "channel"] as const;
    for (const kind of kinds)
      for (const origin of origins) {
        for (const integrationOriginChannelKey of [null, "integration"]) {
          for (const product of ["code", "other"] as const)
            for (const planApproval of [true, false]) {
              for (const directGoalChild of [true, false]) {
                const task: LegacyTaskPolicyIdentity = {
                  kind,
                  origin,
                  integrationOriginChannelKey,
                };
                const conversation =
                  kind !== "manager" && (kind === "collab" || integrationOriginChannelKey !== null);
                const policy = deriveExecutionPolicy({
                  mode: "legacy",
                  task,
                  product,
                  requirePlanApproval: planApproval,
                  directGoalChild,
                });
                expect(policy).toEqual({
                  version: 1,
                  startMode:
                    kind === "manager"
                      ? "direct"
                      : kind === "collab"
                        ? planApproval
                          ? "plan"
                          : "direct"
                        : conversation
                          ? "direct"
                          : "plan",
                  planApproval,
                  autonomous: false,
                  ...taskCreationPolicy({ product, directGoalChild, autonomous: false }),
                  retention: conversation ? "conversation" : "standard",
                  dormancy: "enabled",
                });
              }
            }
        }
      }
  });

  it.each(["code", "other"] as const)("preserves structural Manager %s invariants", (product) => {
    const task = withTaskExecutionPolicy({
      kind: "manager",
      workflowId: "manager-workflow",
      origin: "ui",
      goalTaskId: null,
      parentTaskId: null,
      deliveryCode: product === "code" ? "required" : "not_required",
      requirePlanApproval: true,
    });
    expect(task.executionPolicy).toEqual({
      version: 1,
      startMode: "direct",
      planApproval: false,
      autonomous: false,
      deliveryCode: product === "code" ? "required" : "not_required",
      resultRequirement: "optional",
      retention: "conversation",
      dormancy: "enabled",
    });
    expect(classifyTaskConsumer(task)).toBe("provider_conversation");
    const edited = taskPolicyForIdentity(task, { product: "code", planApproval: true });
    expect(edited.resultRequirement).toBe("optional");
    expect(edited.requirePlanApproval).toBe(false);
    expect(edited.deliveryCode).toBe("required");
    expect(edited.executionPolicy.retention).toBe("conversation");
  });

  it("gives retained manager conversations direct execution without a mandatory finish instruction", () => {
    const task = withTaskExecutionPolicy({
      kind: "manager",
      workflowId: "manager-workflow",
      origin: "ui",
      goalTaskId: null,
      parentTaskId: null,
    });
    const assignment = buildTaskAssignment({
      ...task,
      ref: "unc://unc/task/1",
      brief: "",
      content: "",
    });
    expect(assignment).toContain("This task has no plan step, so do not call `submit_plan`.");
    expect(assignment).not.toContain("When the work is done");
    expect(assignment).not.toContain("call `submit_result`");
  });

  it("starts a collab without explicit approval directly and an opted-in collab in plan", () => {
    const draft = { kind: "collab" as const, workflowId: "collab-workflow", origin: "ui" as const };
    expect(withTaskExecutionPolicy(draft).executionPolicy).toMatchObject({
      startMode: "direct",
      planApproval: false,
    });
    expect(
      withTaskExecutionPolicy({ ...draft, requirePlanApproval: true }).executionPolicy,
    ).toMatchObject({ startMode: "plan", planApproval: true });
    expect(
      withTaskExecutionPolicy({ kind: "regular", workflowId: "w", origin: "ui" }).executionPolicy,
    ).toMatchObject({ startMode: "plan", planApproval: true });
  });

  it("refuses manager goal-child policy", () => {
    expect(() =>
      withTaskExecutionPolicy({
        kind: "manager",
        workflowId: "manager-workflow",
        goalTaskId: "goal",
        parentTaskId: "goal",
      }),
    ).toThrow("Manager tasks cannot be direct goal children");
  });

  it.each([
    ["regular", true],
    ["regular", false],
    ["collab", true],
    ["collab", false],
  ] as const)(
    "derives independent loop axes for %s with approval %s",
    (workflowKind, planApproval) => {
      const policy = deriveExecutionPolicy({
        mode: "loop",
        workflowKind,
        product: "other",
        planApproval,
      });
      expect(policy).toEqual({
        version: 1,
        startMode: workflowKind === "collab" && !planApproval ? "direct" : "plan",
        planApproval,
        autonomous: false,
        deliveryCode: "not_required",
        resultRequirement: "optional",
        retention: workflowKind === "collab" ? "conversation" : "standard",
        dormancy: "enabled",
      });
      expect(executionPolicyFields(policy)).toEqual({
        executionPolicy: policy,
        requirePlanApproval: planApproval,
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
    },
  );

  it("preserves caller omission of default mirror values", () => {
    expect(Object.hasOwn(withTaskExecutionPolicy({}), "requirePlanApproval")).toBe(false);
    expect(withTaskExecutionPolicy({ requirePlanApproval: true }).requirePlanApproval).toBe(true);
    const policy = deriveExecutionPolicy({
      mode: "loop",
      workflowKind: "regular",
      product: "code",
      planApproval: false,
    });
    expect(withTaskExecutionPolicy({ executionPolicy: policy }).requirePlanApproval).toBe(false);
  });

  it("uses persisted axes rather than provenance or cadence for consumers", () => {
    const task = withTaskExecutionPolicy({
      kind: "regular",
      origin: "channel",
      executionPolicy: deriveExecutionPolicy({
        mode: "loop",
        workflowKind: "regular",
        product: "code",
        planApproval: false,
      }),
    });
    expect(classifyTaskConsumer(task)).toBe("ordinary");
    expect(startsPlanless(task)).toBe(false);
    expect(isAutonomousTask(task)).toBe(false);
    expect(hasConversationRetention(task)).toBe(false);
    const conversational = {
      ...task,
      executionPolicy: {
        ...task.executionPolicy,
        retention: "conversation" as const,
        startMode: "direct" as const,
      },
    };
    expect(classifyTaskConsumer(conversational)).toBe("provider_conversation");
    expect(startsPlanless(conversational)).toBe(true);
    expect(hasConversationRetention(conversational)).toBe(true);
  });

  it("keeps plan approval synchronized through later product recomputes", () => {
    const task = withTaskExecutionPolicy({
      kind: "regular",
      origin: "ui",
      goalTaskId: null,
      parentTaskId: null,
    });
    const toggled = { ...task, ...taskPolicyForIdentity(task, { planApproval: false }) };
    const product = { ...toggled, ...taskPolicyForIdentity(toggled, { product: "other" }) };
    expect(product.requirePlanApproval).toBe(false);
    expect(product.executionPolicy.planApproval).toBe(false);
    expect(product.executionPolicy.autonomous).toBe(false);
    expect(product.executionPolicy.dormancy).toBe("enabled");
  });

  it("derives start, retention and approval for setup identity changes", () => {
    const regular = withTaskExecutionPolicy({
      kind: "regular",
      origin: "ui",
      goalTaskId: null,
      parentTaskId: null,
      requirePlanApproval: true,
    });
    const collab = {
      ...regular,
      kind: "collab" as const,
      ...taskPolicyForKindChange(regular, { kind: "collab", product: "other" }),
    };
    expect(collab.executionPolicy).toMatchObject({
      startMode: "direct",
      retention: "conversation",
      planApproval: false,
      deliveryCode: "not_required",
    });
    expect(collab.requirePlanApproval).toBe(false);
    const goal = taskPolicyForKindChange(collab, { kind: "goal", product: "code" });
    expect(goal.executionPolicy).toMatchObject({
      startMode: "plan",
      retention: "standard",
      planApproval: true,
      deliveryCode: "required",
      resultRequirement: "required",
    });
    const optedIn = {
      ...collab,
      ...taskPolicyForIdentity(collab, { planApproval: true, startMode: "plan" }),
    };
    expect(optedIn.executionPolicy).toMatchObject({ startMode: "plan", planApproval: true });
    // A workflow-only change keeps the collab's opt-in; entering collab resets it.
    const otherWorkflow = taskPolicyForKindChange(optedIn, { kind: "collab", product: "other" });
    expect(otherWorkflow.executionPolicy).toMatchObject({
      startMode: "plan",
      planApproval: true,
      retention: "conversation",
    });
    expect(otherWorkflow.requirePlanApproval).toBe(true);
    const regularOn = { ...regular, ...taskPolicyForIdentity(regular, { planApproval: true }) };
    expect(
      taskPolicyForKindChange(regularOn, { kind: "collab", product: "other" }).executionPolicy,
    ).toMatchObject({ startMode: "direct", planApproval: false });
    const off = { ...regular, ...taskPolicyForIdentity(regular, { planApproval: false }) };
    expect(
      taskPolicyForKindChange(off, { kind: "goal", product: "code" }).requirePlanApproval,
    ).toBe(false);
  });
});
