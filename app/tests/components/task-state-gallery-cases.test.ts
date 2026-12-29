import { describe, expect, it } from "vitest";
import {
  GALLERY_LONG_PR_ARTIFACT_ID,
  TASK_STATE_GALLERY_CASES,
  type TaskStateGalleryCase,
} from "@/components/task-state/fixtures/gallery-cases";
import { taskStateSchema } from "@/lib/task-state/state";
import { taskStateSchema } from "@/lib/task-state/state";
import { activityOrder, attentionOrder, modeOrder } from "@/lib/task-state/sets";
import { taskStateMark } from "@/lib/task-state/presentation";
import { statusMarkEnum } from "@/lib/status-tone";

const REQUIRED_CASE_IDS = [
  "plan_approval",
  "user_question",
  "finding_decision",
  "deliverable_review_pr",
  "deliverable_review_validation",
  "review_dreaming_ci",
  "dreaming",
  "plan_validation_running",
  "code_validation_running",
  "dormant_conversation",
  "quota_paused",
  "followup",
  "closed_success",
  "closed_abandoned",
  "closed_error_recovery",
  "multi_badge",
  "long_labels",
] as const;

function caseById(id: string): TaskStateGalleryCase {
  const found = TASK_STATE_GALLERY_CASES.find((galleryCase) => galleryCase.id === id);
  if (found === undefined) throw new Error(`gallery case ${id} is missing`);
  return found;
}

describe("task-state gallery catalog", () => {
  it("keeps the required render order and unique identities", () => {
    expect(TASK_STATE_GALLERY_CASES.map((galleryCase) => galleryCase.id)).toEqual(
      REQUIRED_CASE_IDS,
    );
    expect(
      new Set(TASK_STATE_GALLERY_CASES.map((galleryCase) => galleryCase.state.transitionId)).size,
    ).toBe(TASK_STATE_GALLERY_CASES.length);
  });

  it.each(TASK_STATE_GALLERY_CASES)("$id is a valid entity", (galleryCase) => {
    expect(taskStateSchema.safeParse(galleryCase.state).success).toBe(true);
    expect(taskStateSchema.safeParse(galleryCase.state).success).toBe(true);
  });

  it("covers every visible vocabulary member and tone", () => {
    const attention = new Set(TASK_STATE_GALLERY_CASES.flatMap((item) => item.state.attention));
    const activity = new Set(TASK_STATE_GALLERY_CASES.flatMap((item) => item.state.activity));
    const mode = new Set(TASK_STATE_GALLERY_CASES.flatMap((item) => item.state.mode));
    const marks = new Set(TASK_STATE_GALLERY_CASES.map((item) => taskStateMark(item.state)));
    expect([...attentionOrder].every((member) => attention.has(member))).toBe(true);
    expect([...activityOrder].every((member) => activity.has(member))).toBe(true);
    expect([...modeOrder].every((member) => mode.has(member))).toBe(true);
    expect([...statusMarkEnum].every((mark) => marks.has(mark))).toBe(true);
  });

  it("keeps the high-density and long-label cases meaningful", () => {
    const multi = caseById("multi_badge").state;
    expect(multi.attention.length).toBeGreaterThanOrEqual(2);
    expect(multi.activity.length).toBeGreaterThanOrEqual(2);
    expect(multi.mode.length).toBeGreaterThanOrEqual(2);
    expect(GALLERY_LONG_PR_ARTIFACT_ID).toHaveLength(100);
    expect(caseById("long_labels").state.deliverableReviewOwner).toEqual({
      kind: "pr_artifact",
      id: GALLERY_LONG_PR_ARTIFACT_ID,
    });
  });

  it("rejects entity-local contradictions", () => {
    const closed = caseById("closed_success").state;
    expect(taskStateSchema.safeParse({ ...closed, activity: ["working"] }).error?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("closed_forbids_live_activity"),
        }),
      ]),
    );
  });
});
