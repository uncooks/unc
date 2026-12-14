import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  targetConfirmed: null as boolean | null,
  sliceConfirmed: false,
  freshness: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useContext: () => mocks.targetConfirmed,
}));
vi.mock("@/hooks/use-task-slice-freshness", () => ({
  useTaskSliceFreshness: mocks.freshness,
}));
import { useFindingReadiness, validationTargetConfirmed } from "@/contexts/finding-readiness";
beforeEach(() => {
  mocks.targetConfirmed = null;
  mocks.sliceConfirmed = false;
  mocks.freshness
    .mockReset()
    .mockImplementation(() => ({ wasConfirmed: () => mocks.sliceConfirmed }));
});
/** A react-query result shape; the readiness check ignores the fetch in flight. */
function query(isSuccess: boolean, isFetchedAfterMount: boolean, isFetching: boolean) {
  const result = { isSuccess, isFetchedAfterMount, isFetching };
  return result;
}
describe("finding readiness", () => {
  it("confirms a standalone cross-task drawer from its successful target read without a validation slice", () => {
    mocks.targetConfirmed = validationTargetConfirmed(query(true, false, true));
    expect(useFindingReadiness("other-project", "other-task")).toBe(false);
    mocks.targetConfirmed = validationTargetConfirmed(query(true, true, false));
    expect(useFindingReadiness("other-project", "other-task")).toBe(true);
    expect(mocks.freshness).toHaveBeenLastCalledWith({
      projectId: "",
      taskId: "",
      paths: ["task.validationSlice"],
    });
  });
  it("uses validationSlice for findings inside the task page", () => {
    expect(useFindingReadiness("project", "task")).toBe(false);
    mocks.sliceConfirmed = true;
    expect(useFindingReadiness("project", "task")).toBe(true);
    expect(mocks.freshness).toHaveBeenLastCalledWith({
      projectId: "project",
      taskId: "task",
      paths: ["task.validationSlice"],
    });
  });
  it("retains confirmation when a drawer remounts within the query staleTime", () => {
    expect(validationTargetConfirmed(query(true, false, false), true)).toBe(true);
  });
  it("keeps a target confirmed in this document enabled while it refetches", () => {
    expect(validationTargetConfirmed(query(true, true, true))).toBe(true);
    expect(validationTargetConfirmed(query(true, false, true), true)).toBe(true);
  });
  it.each([
    query(false, true, false),
    query(true, false, false),
    // Restored data whose first read in this document is still in flight.
    query(true, false, true),
  ])("keeps an unconfirmed target inert: %o", (result) => {
    expect(validationTargetConfirmed(result)).toBe(false);
  });
});
