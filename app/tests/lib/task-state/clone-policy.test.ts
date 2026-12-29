import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import { describe, expect, it } from "vitest";

import {
  buildTaskCloneSpec,
  isExternallyBound,
  TASK_CLONE_ALLOWED_KINDS,
  TASK_CLONE_COLUMNS,
  TASK_CLONE_FIELD_POLICY,
  TASK_CLONE_IDENTITY_POLICY,
  taskCloneDispositionEnum,
  taskCloneInsertFields,
  taskClonePurposeEnum,
  taskCloneRejectionCodeEnum,
  type TaskCloneColumn,
  type TaskCloneDisposition,
  type TaskClonePurpose,
  type TaskCloneMarkdownField,
  type TaskCloneRejection,
  type TaskCloneRequest,
  type TaskCloneResult,
  type TaskCloneSource,
  type TaskCloneSpec,
} from "@/lib/task-state/clone-policy";
import {
  ACTING_USER_ID,
  boundCollabSource,
  channelBoundRegularSource,
  cloneSource,
  collabSource,
  goalSource,
  interactiveRequest,
  managerSource,
  notSetUpSource,
  quickBriefSource,
  regularUiSource,
  SOURCE_CREATOR_ID,
  uiConversationalSource,
} from "./fixtures/clone-sources";

function projectDispositions(
  purpose: TaskClonePurpose,
): Readonly<Record<TaskCloneColumn, TaskCloneDisposition>> {
  const out = {} as Record<TaskCloneColumn, TaskCloneDisposition>;
  for (const column of TASK_CLONE_COLUMNS) {
    out[column] = TASK_CLONE_FIELD_POLICY[column][purpose].disposition;
  }
  return Object.freeze(out);
}

const TASK_CLONE_DISPOSITIONS: Readonly<
  Record<TaskClonePurpose, Readonly<Record<TaskCloneColumn, TaskCloneDisposition>>>
> = Object.freeze({
  interactive_duplicate: projectDispositions("interactive_duplicate"),
});

function taskCloneColumnsWith(
  purpose: TaskClonePurpose,
  disposition: TaskCloneDisposition,
): readonly string[] {
  return Object.freeze(
    TASK_CLONE_COLUMNS.filter(
      (column) => TASK_CLONE_FIELD_POLICY[column][purpose].disposition === disposition,
    ),
  );
}

function taskCloneCopyColumns(purpose: TaskClonePurpose): readonly string[] {
  return taskCloneColumnsWith(purpose, "copy");
}

function asSpec(result: TaskCloneResult): TaskCloneSpec {
  if (!result.ok) {
    throw new Error(`expected a clone spec, got rejection '${result.code}': ${result.reason}`);
  }
  return result;
}

function asRejection(result: TaskCloneResult): TaskCloneRejection {
  if (result.ok) {
    throw new Error(`expected a rejection, got a spec for purpose '${result.purpose}'`);
  }
  return result;
}

/** A well-formed interactive duplication request. */
function requestFor(
  _purpose: (typeof taskClonePurposeEnum)[number],
  source: TaskCloneSource,
): TaskCloneRequest {
  return interactiveRequest(source);
}

/* ------------------------------------------------------------------------ */
/* The locked field matrix                                                   */
/* ------------------------------------------------------------------------ */

/**
 * Every `tasks` column × interactive duplication. This IS the frozen contract: a change
 * to any disposition has to change a literal here, and a new column added to
 * `tasks` fails the coverage test below until it gets one row.
 */
const FIELD_MATRIX = [
  ["quiescenceRetryAttempts", "interactive_duplicate", "exclude"],
  ["quiescenceRetryFirstFailedAt", "interactive_duplicate", "exclude"],
  ["quiescenceRetryNotBefore", "interactive_duplicate", "exclude"],
  ["quiescenceRetryGaveUpAt", "interactive_duplicate", "exclude"],
  ["quiescenceRetryLastError", "interactive_duplicate", "exclude"],
  ["quiescenceDueAt", "interactive_duplicate", "exclude"],
  ["quiescenceClaimToken", "interactive_duplicate", "exclude"],
  ["quiescenceClaimUntil", "interactive_duplicate", "exclude"],
  ["reviewNotifyRetryAttempts", "interactive_duplicate", "exclude"],
  ["reviewNotifyRetryFirstFailedAt", "interactive_duplicate", "exclude"],
  ["reviewNotifyRetryNotBefore", "interactive_duplicate", "exclude"],
  ["reviewNotifyRetryGaveUpAt", "interactive_duplicate", "exclude"],
  ["reviewNotifyRetryLastError", "interactive_duplicate", "exclude"],
  ["conditionCheckRetryAttempts", "interactive_duplicate", "exclude"],
  ["conditionCheckRetryFirstFailedAt", "interactive_duplicate", "exclude"],
  ["conditionCheckRetryNotBefore", "interactive_duplicate", "exclude"],
  ["conditionCheckRetryGaveUpAt", "interactive_duplicate", "exclude"],
  ["conditionCheckRetryLastError", "interactive_duplicate", "exclude"],
  ["taskDataRetentionRetryAttempts", "interactive_duplicate", "exclude"],
  ["taskDataRetentionRetryFirstFailedAt", "interactive_duplicate", "exclude"],
  ["taskDataRetentionRetryNotBefore", "interactive_duplicate", "exclude"],
  ["taskDataRetentionRetryGaveUpAt", "interactive_duplicate", "exclude"],
  ["taskDataRetentionRetryLastError", "interactive_duplicate", "exclude"],
  ["conversationRetentionRetryAttempts", "interactive_duplicate", "exclude"],
  ["conversationRetentionRetryFirstFailedAt", "interactive_duplicate", "exclude"],
  ["conversationRetentionRetryNotBefore", "interactive_duplicate", "exclude"],
  ["conversationRetentionRetryGaveUpAt", "interactive_duplicate", "exclude"],
  ["conversationRetentionRetryLastError", "interactive_duplicate", "exclude"],
  ["id", "interactive_duplicate", "derive"],
  ["creationCommandScope", "interactive_duplicate", "exclude"],
  ["creationCommandScopeId", "interactive_duplicate", "exclude"],
  ["creationCommandId", "interactive_duplicate", "exclude"],
  ["creationRequestHash", "interactive_duplicate", "exclude"],
  ["slug", "interactive_duplicate", "copy"],
  ["projectId", "interactive_duplicate", "copy"],
  ["number", "interactive_duplicate", "derive"],
  ["kind", "interactive_duplicate", "copy"],
  ["autoStartRequestedAt", "interactive_duplicate", "exclude"],
  ["source", "interactive_duplicate", "copy"],
  ["executionPolicy", "interactive_duplicate", "copy"],
  ["loopRevisionId", "interactive_duplicate", "exclude"],
  ["inboxDeliveryId", "interactive_duplicate", "exclude"],
  ["integrationOriginChannelKey", "interactive_duplicate", "exclude"],
  ["automaticResultChannelKey", "interactive_duplicate", "exclude"],
  ["integrationProvenance", "interactive_duplicate", "copy"],
  ["codeTargetRemoteHeadSha", "interactive_duplicate", "exclude"],
  ["codeTargetAdoptFromSha", "interactive_duplicate", "exclude"],
  ["codeTargetPushRefusedAt", "interactive_duplicate", "exclude"],
  ["codeTargetEpoch", "interactive_duplicate", "exclude"],
  ["entityRefWarnedAt", "interactive_duplicate", "exclude"],
  ["codeTarget", "interactive_duplicate", "exclude"],
  ["integrationDedupeKey", "interactive_duplicate", "exclude"],
  ["loopRepeatCount", "interactive_duplicate", "exclude"],
  ["origin", "interactive_duplicate", "copy"],
  ["deliveryCode", "interactive_duplicate", "copy"],
  ["resultRequirement", "interactive_duplicate", "copy"],
  ["workflowId", "interactive_duplicate", "copy"],
  ["runtimeId", "interactive_duplicate", "exclude"],
  ["relatedTaskId", "interactive_duplicate", "derive"],
  ["parentTaskId", "interactive_duplicate", "exclude"],
  ["userManaged", "interactive_duplicate", "exclude"],
  ["goalTaskId", "interactive_duplicate", "exclude"],
  ["startPointRequestSha", "interactive_duplicate", "exclude"],
  ["replacementSourceAttemptId", "interactive_duplicate", "exclude"],
  ["promotedToBacklogAt", "interactive_duplicate", "exclude"],
  ["errorArchivedAt", "interactive_duplicate", "exclude"],
  ["progressPct", "interactive_duplicate", "exclude"],
  ["progressNote", "interactive_duplicate", "exclude"],
  ["dormantReleasedAt", "interactive_duplicate", "exclude"],
  ["dormancyStartedAt", "interactive_duplicate", "exclude"],
  ["dormancyBlockedReason", "interactive_duplicate", "exclude"],
  ["redNotifiedAt", "interactive_duplicate", "exclude"],
  ["ciGreenNotifiedAt", "interactive_duplicate", "exclude"],
  ["goalMilestoneNotifiedAt", "interactive_duplicate", "exclude"],
  ["title", "interactive_duplicate", "copy"],
  ["content", "interactive_duplicate", "copy"],
  ["brief", "interactive_duplicate", "copy"],
  ["requirePlanApproval", "interactive_duplicate", "copy"],
  ["runDevServer", "interactive_duplicate", "copy"],
  ["validationEffort", "interactive_duplicate", "copy"],
  ["automaticReverificationCutoffValidationNumber", "interactive_duplicate", "exclude"],
  ["planValidationPassOffset", "interactive_duplicate", "exclude"],
  ["resultValidationPassOffset", "interactive_duplicate", "exclude"],
  ["goalChildValidationEffort", "interactive_duplicate", "copy"],
  ["remoteId", "interactive_duplicate", "copy"],
  ["baseBranch", "interactive_duplicate", "copy"],
  ["coordinatorAgentOverride", "interactive_duplicate", "copy"],
  ["workerAgentOverrides", "interactive_duplicate", "copy"],
  ["dirty", "interactive_duplicate", "exclude"],
  ["metadata", "interactive_duplicate", "exclude"],
  ["createdBy", "interactive_duplicate", "derive"],
  ["eventsVisibleAfterId", "interactive_duplicate", "exclude"],
  ["initialAssignmentHandedOffAt", "interactive_duplicate", "exclude"],
  ["createdAt", "interactive_duplicate", "derive"],
  ["updatedAt", "interactive_duplicate", "derive"],
  ["cardChangeSeq", "interactive_duplicate", "exclude"],
  ["textSeq", "interactive_duplicate", "exclude"],
  ["labelId", "interactive_duplicate", "exclude"],
  ["reviewNotifyDueAt", "interactive_duplicate", "exclude"],
  ["reviewNotifyClaimToken", "interactive_duplicate", "exclude"],
  ["reviewNotifyClaimUntil", "interactive_duplicate", "exclude"],
  ["conditionCheckDueAt", "interactive_duplicate", "exclude"],
  ["conditionCheckClaimToken", "interactive_duplicate", "exclude"],
  ["conditionCheckClaimUntil", "interactive_duplicate", "exclude"],
  ["taskDataRetentionDueAt", "interactive_duplicate", "exclude"],
  ["taskDataRetentionClaimToken", "interactive_duplicate", "exclude"],
  ["taskDataRetentionClaimUntil", "interactive_duplicate", "exclude"],
  ["conversationRetentionDueAt", "interactive_duplicate", "exclude"],
  ["conversationRetentionClaimToken", "interactive_duplicate", "exclude"],
  ["conversationRetentionClaimUntil", "interactive_duplicate", "exclude"],
  ["searchVec", "interactive_duplicate", "derive"],
] as const;

describe("TASK_CLONE_FIELD_POLICY", () => {
  it.each(FIELD_MATRIX)("%s / %s -> %s", (column, purpose, disposition) => {
    const rule = TASK_CLONE_FIELD_POLICY[column][purpose];
    expect(rule.disposition).toBe(disposition);
    expect(rule.note.length).toBeGreaterThan(0);
    // The projected map is the same frozen documentation, read for interactive duplication.
    expect(TASK_CLONE_DISPOSITIONS[purpose][column]).toBe(disposition);
  });

  it("covers every tasks column once for the interactive purpose", () => {
    expect(TASK_CLONE_COLUMNS).toHaveLength(111);
    for (const column of TASK_CLONE_COLUMNS) {
      const rows = FIELD_MATRIX.filter(([c]) => c === column);
      expect(rows.map(([, p]) => p)).toEqual(["interactive_duplicate"]);
    }
    expect(FIELD_MATRIX).toHaveLength(TASK_CLONE_COLUMNS.length);
  });

  it("only uses dispositions from the frozen enum", () => {
    for (const column of TASK_CLONE_COLUMNS) {
      for (const purpose of taskClonePurposeEnum) {
        expect(taskCloneDispositionEnum).toContain(
          TASK_CLONE_FIELD_POLICY[column][purpose].disposition,
        );
      }
    }
  });

  it("never copies lifecycle execution state, results, or terminal timestamps", () => {
    const executionState = [
      "dirty",
      "progressPct",
      "progressNote",
      "dormancyStartedAt",
      "dormancyBlockedReason",
      "redNotifiedAt",
      "ciGreenNotifiedAt",
      "goalMilestoneNotifiedAt",
      "eventsVisibleAfterId",
      "goalTaskId",
      "replacementSourceAttemptId",
    ] as const;
    for (const column of executionState) {
      for (const purpose of taskClonePurposeEnum) {
        expect(TASK_CLONE_FIELD_POLICY[column][purpose].disposition).toBe("exclude");
      }
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Materialization — the spec carries VALUES, not instructions               */
/* ------------------------------------------------------------------------ */

describe("buildTaskCloneSpec field materialization", () => {
  it("resets goal-local bases only for pinned children and clears the repository for standalone Other", () => {
    const clone = (patch: Partial<typeof regularUiSource>) =>
      asSpec(buildTaskCloneSpec(interactiveRequest({ ...regularUiSource, ...patch }))).fields;
    expect(clone({ goalTaskId: "goal", remoteId: null, baseBranch: "local/only" })).toMatchObject({
      remoteId: null,
      baseBranch: "local/only",
    });
    expect(clone({ goalTaskId: "goal", baseBranch: "local/only" })).toMatchObject({
      remoteId: "repo-1",
      baseBranch: null,
    });
    expect(clone({ deliveryCode: "not_required" })).toMatchObject({
      remoteId: null,
      baseBranch: null,
    });
  });
  it.each(taskClonePurposeEnum)(
    "%s materializes exactly the columns the matrix marks copy",
    (purpose) => {
      const source = regularUiSource;
      const spec = asSpec(buildTaskCloneSpec(requestFor(purpose, source)));
      // THE invariant that keeps the matrix and the materializer from drifting.
      expect(Object.keys(spec.fields).sort()).toEqual([...taskCloneCopyColumns(purpose)].sort());
    },
  );

  it.each(taskClonePurposeEnum)("%s omits every derive and exclude column", (purpose) => {
    const source = regularUiSource;
    const spec = asSpec(buildTaskCloneSpec(requestFor(purpose, source)));
    for (const column of TASK_CLONE_COLUMNS) {
      if (TASK_CLONE_DISPOSITIONS[purpose][column] === "copy") continue;
      expect(Object.hasOwn(spec.fields, column)).toBe(false);
    }
  });

  it.each(taskClonePurposeEnum)("%s preserves source and explicit execution policy", (purpose) => {
    const source = cloneSource({
      source: "webhook",
      executionPolicy: {
        version: 1,
        startMode: "plan",
        planApproval: true,
        autonomous: false,
        deliveryCode: "required",
        resultRequirement: "required",
        retention: "standard",
        dormancy: "enabled",
      },
    });
    const spec = asSpec(buildTaskCloneSpec(requestFor(purpose, source)));
    expect(spec.fields.source).toBe("webhook");
    expect(spec.fields.executionPolicy).toEqual(source.executionPolicy);
    for (const column of ["loopRevisionId", "inboxDeliveryId", "integrationDedupeKey"]) {
      expect(Object.hasOwn(spec.fields, column)).toBe(false);
    }
  });

  it("copies the interactive copy set, blanking nothing for a set-up source", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    expect(spec.fields.title).toBe(regularUiSource.title);
    expect(spec.fields.content).toBe(regularUiSource.content);
    expect(spec.fields.brief).toBe("");
    expect(spec.fields.baseBranch).toBe(regularUiSource.baseBranch);
    expect(spec.fields.goalChildValidationEffort).toEqual(
      regularUiSource.goalChildValidationEffort,
    );
    expect(spec.fields.workerAgentOverrides).toEqual(regularUiSource.workerAgentOverrides);
    // Run-owned definition fields never reach an interactive duplicate.
    for (const column of ["metadata", "runtimeId"] as const) {
      expect(Object.hasOwn(spec.fields, column)).toBe(false);
    }
  });

  it("comes back as a quick task for a brief-only interactive duplicate", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest(quickBriefSource)));
    // Quick mode re-runs fill_task_details, so title/content start blank —
    // the same three columns are still materialized either way.
    expect(spec.fields.title).toBe("");
    expect(spec.fields.content).toBe("");
    expect(spec.fields.brief).toBe(quickBriefSource.brief);
    expect(Object.keys(spec.fields).sort()).toEqual(
      [...taskCloneColumnsWith("interactive_duplicate", "copy")].sort(),
    );
  });

  it("returns frozen fields that do not alias the source", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    expect(Object.isFrozen(spec.fields)).toBe(true);
    expect(() => {
      // @ts-expect-error - the spec is read-only by type as well as at runtime
      spec.fields.title = "mutated";
    }).toThrow();
    expect(spec.fields.title).toBe(regularUiSource.title);
  });
});

/* ------------------------------------------------------------------------ */
/* Identity                                                                  */
/* ------------------------------------------------------------------------ */

describe("TASK_CLONE_IDENTITY_POLICY", () => {
  it.each([["interactive_duplicate", "uuid", "actor", "actor", true, false]] as const)(
    "%s -> id %s, createdBy %s, uploadedBy %s",
    (purpose, idKind, createdBy, uploadedBy, requiresActor, rejectsActor) => {
      const policy = TASK_CLONE_IDENTITY_POLICY[purpose];
      expect(policy.idKind).toBe(idKind);
      expect(policy.createdByAttribution).toBe(createdBy);
      expect(policy.uploadedByAttribution).toBe(uploadedBy);
      expect(policy.requiresActor).toBe(requiresActor);
      expect(policy.rejectsActor).toBe(rejectsActor);
      expect(policy.allocatesNewNumber).toBe(true);
      expect(policy.linksRelatedTaskToSource).toBe(true);
      expect(policy.initialPhase).toBe("setup");
      expect(policy.initialCycle).toBe(1);
    },
  );
});

describe("buildTaskCloneSpec identity", () => {
  it("attributes an interactive duplicate to the acting user, not the source creator", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    expect(spec.identity.createdBy).toBe(ACTING_USER_ID);
    expect(spec.uploadOwnership.uploadedBy).toBe(ACTING_USER_ID);
    expect(spec.identity.createdBy).not.toBe(SOURCE_CREATOR_ID);
    expect(spec.identity.idKind).toBe("uuid");
    expect(spec.identity.relatedTaskId).toBe(regularUiSource.id);
    expect(spec.identity.initialPhase).toBe("setup");
    expect(spec.identity.initialCycle).toBe(1);
    expect(spec.identity.idempotencyKey).toBeUndefined();
  });

  it("rejects an interactive duplicate with no actor", () => {
    const rejection = asRejection(
      buildTaskCloneSpec({
        purpose: "interactive_duplicate",
        source: regularUiSource,
        // A typed caller cannot omit the actor; an untyped one is still gated.
        actor: undefined,
      } as never),
    );
    expect(rejection.code).toBe("actor_required");
  });

  it("rejects an interactive duplicate of a task that was never set up", () => {
    const rejection = asRejection(buildTaskCloneSpec(interactiveRequest(notSetUpSource)));
    expect(rejection.code).toBe("source_not_set_up");
  });

  it("exposes exactly the frozen rejection codes", () => {
    expect([...taskCloneRejectionCodeEnum]).toEqual([
      "kind_not_cloneable",
      "externally_bound_source",
      "actor_required",
      "source_not_set_up",
    ]);
  });
});

/* ------------------------------------------------------------------------ */
/* Kind gating                                                               */
/* ------------------------------------------------------------------------ */

describe("kind gating", () => {
  it("freezes the allowed kinds for interactive duplication", () => {
    expect([...TASK_CLONE_ALLOWED_KINDS.interactive_duplicate]).toEqual([
      "regular",
      "goal",
      "collab",
    ]);
  });

  it.each([["manager", managerSource]] as const)(
    "rejects a %s task for an interactive duplicate",
    (_kind, source) => {
      const rejection = asRejection(buildTaskCloneSpec(interactiveRequest(source)));
      expect(rejection.code).toBe("kind_not_cloneable");
    },
  );

  it.each([
    ["regular", regularUiSource],
    ["goal", goalSource],
    ["collab", collabSource],
  ] as const)("accepts a %s task for an interactive duplicate", (_kind, source) => {
    expect(asSpec(buildTaskCloneSpec(interactiveRequest(source))).ok).toBe(true);
  });

  it("copies a goal's baseBranch as the user-facing target while goal wiring is not cloned", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest(goalSource)));
    // `baseBranch` is what the user picked; the goalie's LOCAL goal branch and
    // the goal's own queue are provisioned by normal goal startup, so the
    // clone spec carries neither.
    expect(spec.fields.baseBranch).toBe(goalSource.baseBranch);
    for (const column of ["goalTaskId", "runtimeId"] as const) {
      expect(Object.hasOwn(spec.fields, column)).toBe(false);
      expect(TASK_CLONE_DISPOSITIONS.interactive_duplicate[column]).toBe("exclude");
    }
  });
});

/* ------------------------------------------------------------------------ */
/* External-binding gating                                                   */
/* ------------------------------------------------------------------------ */

describe("external-binding gating", () => {
  it.each([
    [
      "channel label without core provenance",
      { origin: "channel", integrationOriginChannelKey: null },
      false,
    ],
    [
      "integrationOriginChannelKey set with origin=ui",
      { origin: "ui", integrationOriginChannelKey: "pi_1" },
      true,
    ],
    ["plain ui task", { origin: "ui", integrationOriginChannelKey: null }, false],
  ] as const)("isExternallyBound(%s) === %s", (_label, patch, expected) => {
    const source: TaskCloneSource = cloneSource(patch);
    expect(isExternallyBound(source)).toBe(expected);
  });

  it("rejects an interactive duplicate of a channel-bound regular task", () => {
    const rejection = asRejection(
      buildTaskCloneSpec(interactiveRequest(channelBoundRegularSource)),
    );
    // INTENTIONAL behavior change: `task.duplicate` today silently drops
    // `integrationOriginChannelKey` while copying `origin='channel'`, minting a clone no
    // channel can reach. The frozen contract refuses instead.
    expect(rejection.code).toBe("externally_bound_source");
  });

  it.each([["interactive_duplicate", "externally_bound_source"]] as const)(
    "rejects a collab task with integrationOriginChannelKey for %s -> %s",
    (purpose, code) => {
      const rejection = asRejection(buildTaskCloneSpec(requestFor(purpose, boundCollabSource)));
      expect(rejection.code).toBe(code);
    },
  );

  it("accepts an origin='ui' conversational task for an interactive duplicate", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest(uiConversationalSource)));
    expect(spec.purpose).toBe("interactive_duplicate");
    expect(spec.fields.origin).toBe("ui");
    expect(spec.fields.kind).toBe("collab");
  });

  it.each([
    [false, "plan", "direct"],
    [true, "direct", "plan"],
  ] as const)(
    "starts a collab duplicate with approval %s from that approval, not the source's %s start",
    (planApproval, sourceStart, cloneStart) => {
      const spec = asSpec(
        buildTaskCloneSpec(
          interactiveRequest({
            ...uiConversationalSource,
            requirePlanApproval: planApproval,
            executionPolicy: {
              ...uiConversationalSource.executionPolicy,
              startMode: sourceStart,
              planApproval,
            },
          }),
        ),
      );
      expect(spec.fields.executionPolicy).toEqual({
        ...uiConversationalSource.executionPolicy,
        startMode: cloneStart,
        planApproval,
      });
    },
  );

  it("excludes integrationOriginChannelKey in the matrix", () => {
    for (const purpose of taskClonePurposeEnum) {
      expect(TASK_CLONE_FIELD_POLICY.integrationOriginChannelKey[purpose].disposition).toBe(
        "exclude",
      );
    }
  });

  it("runs the binding gate before the kind gate so the reason is not masked", () => {
    // The external-binding gate precedes kind validation; the
    // binding code is what surfaces, so schedule creation reports the real
    // blocker.
    const rejection = asRejection(buildTaskCloneSpec(interactiveRequest(boundCollabSource)));
    expect(rejection.code).not.toBe("kind_not_cloneable");
  });
});

/* ------------------------------------------------------------------------ */
/* Upload rewriting and derived projection                                   */
/* ------------------------------------------------------------------------ */

describe("markdownNeedingUploadRewrite", () => {
  it("covers title + content for a set-up interactive duplicate", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    expect(Object.keys(spec.markdownNeedingUploadRewrite)).toEqual(["title", "content"]);
  });

  it("covers only the brief for a brief-only (quick) interactive duplicate", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest(quickBriefSource)));
    expect(Object.keys(spec.markdownNeedingUploadRewrite)).toEqual(["brief"]);
    // Quick mode blanks title/content, so they are not work the caller owes.
    expect(spec.markdownNeedingUploadRewrite.brief).toBe(quickBriefSource.brief);
  });

  it("hands back the still-unrewritten source text, matching spec.fields", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    // The whole hazard: these values still name the SOURCE's uploads.
    expect(spec.markdownNeedingUploadRewrite.content).toBe(regularUiSource.content);
    expect(spec.markdownNeedingUploadRewrite.content).toContain("upload://");
    expect(spec.fields.content).toBe(spec.markdownNeedingUploadRewrite.content);
  });

  it("only ever names fields the spec actually materialized", () => {
    const cases = [
      asSpec(buildTaskCloneSpec(interactiveRequest())),
      asSpec(buildTaskCloneSpec(interactiveRequest(quickBriefSource))),
      asSpec(buildTaskCloneSpec(interactiveRequest())),
    ];
    for (const spec of cases) {
      for (const field of Object.keys(spec.markdownNeedingUploadRewrite)) {
        const column = field as TaskCloneMarkdownField;
        expect(TASK_CLONE_FIELD_POLICY[column][spec.purpose].disposition).toBe("copy");
        expect(Object.hasOwn(spec.fields, column)).toBe(true);
      }
    }
  });
});

describe("taskCloneInsertFields", () => {
  it("folds the rewritten markdown into the insert projection", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    const rewritten = {
      title: "Ship the thing",
      content: "Ship the thing. See upload://cccccccc-1111-2222-3333-444444444444",
    };
    const insert = taskCloneInsertFields(spec, rewritten);
    expect(insert.content).toBe(rewritten.content);
    expect(insert.content).not.toBe(regularUiSource.content);
    // Everything else is the materialized copy set, unchanged.
    expect(Object.keys(insert).sort()).toEqual(Object.keys(spec.fields).sort());
    expect(insert.baseBranch).toBe(regularUiSource.baseBranch);
  });

  it("refuses a partial rewrite instead of inserting the source's upload refs", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest()));
    expect(() => taskCloneInsertFields(spec, { title: "t" })).toThrow(/content/);
    expect(() => taskCloneInsertFields(spec, {})).toThrow(/title, content/);
  });

  it("refuses a field this clone does not copy", () => {
    const spec = asSpec(buildTaskCloneSpec(interactiveRequest(quickBriefSource)));
    expect(() => taskCloneInsertFields(spec, { brief: "b", title: "t" })).toThrow(/title/);
  });
});

describe("derived projection", () => {
  it.each(taskClonePurposeEnum)("%s derived list matches the matrix", (purpose) => {
    const source = regularUiSource;
    const spec = asSpec(buildTaskCloneSpec(requestFor(purpose, source)));
    expect([...spec.derived]).toEqual([...taskCloneColumnsWith(purpose, "derive")]);
    for (const column of spec.derived) {
      // A derived column is the caller's to compute — never materialized here.
      expect(Object.hasOwn(spec.fields, column)).toBe(false);
    }
  });

  it("freezes the interactive derived set", () => {
    expect([...taskCloneColumnsWith("interactive_duplicate", "derive")]).toEqual([
      "id",
      "number",
      "relatedTaskId",
      "createdBy",
      "createdAt",
      "updatedAt",
      "searchVec",
    ]);
  });
});

describe("buildTaskCloneSpec purity", () => {
  it("returns the same spec for the same inputs and does not mutate the source", () => {
    const source = cloneSource();
    const before = JSON.stringify(source);
    const first = asSpec(buildTaskCloneSpec(interactiveRequest(source)));
    const second = asSpec(buildTaskCloneSpec(interactiveRequest(source)));
    expect(JSON.stringify(source)).toBe(before);
    expect(first.identity).toEqual(second.identity);
    expect(first.fields).toEqual(second.fields);
    expect([...first.derived]).toEqual([...second.derived]);
  });
});

describe("integration clone trust provenance", () => {
  it.each([false, true])(
    "preserves framing through clone and upload rewrite, legacy=%s",
    (legacy) => {
      const source = cloneSource({
        title: "Alert external",
        content: "External upload://old",
        loopRevisionId: "revision",
        integrationProvenance: legacy
          ? null
          : {
              title: [
                { text: "Alert ", trusted: true },
                { text: "external", trusted: false },
              ],
              brief: [],
              content: [{ text: "External upload://old", trusted: false }],
            },
      });
      const spec = asSpec(buildTaskCloneSpec(interactiveRequest(source)));
      const fields = taskCloneInsertFields(spec, {
        title: source.title,
        content: "External upload://new",
      });
      expect(fields.integrationProvenance).not.toBeNull();
      const clone = {
        title: fields.title ?? "",
        content: fields.content ?? "",
        brief: fields.brief ?? "",
        integrationProvenance: fields.integrationProvenance ?? null,
        loopRevisionId: null,
      };
      expect(composeTaskFieldForAgent(clone, "title")).toContain("UNTRUSTED external data");
      expect(composeTaskFieldForAgent(clone, "content")).toContain("upload://new");
      expect(composeTaskFieldForAgent(clone, "content")).not.toContain("upload://old");
    },
  );
});
