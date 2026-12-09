import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EffectCallback } from "react";
const mocks = vi.hoisted(() => ({
  refetch: vi.fn(() => Promise.resolve()),
  query: vi.fn(),
  success: null as (() => void) | null,
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useEffect: (effect: EffectCallback) => {
    void effect();
  },
}));
vi.mock("@/components/providers", () => ({
  trpc: {
    task: {
      joinableRolesSlice: {
        useQuery: (input: object) => {
          mocks.query(input);
          return { data: { roles: [] }, refetch: mocks.refetch };
        },
      },
      addColleague: {
        useMutation: (options: { onSuccess: () => void }) => {
          mocks.success = options.onSuccess;
          return { mutate: vi.fn(), isPending: false };
        },
      },
    },
  },
}));
vi.mock("@/hooks/use-task-detail-readiness", () => ({
  useTaskDetailReadiness: () => ({ canControlAgents: true }),
}));
import { SidebarAddColleague } from "@/components/sidebar-add-colleague";
import { must } from "../helpers/assert";
beforeEach(() => {
  vi.clearAllMocks();
  mocks.success = null;
});
describe("SidebarAddColleague shared slice", () => {
  it("does not refetch on mount or when agent count and phase change", () => {
    for (const [agentCount, phase] of [
      [0, undefined],
      [1, "execute"],
      [2, "assess"],
    ] as const) {
      SidebarAddColleague({ projectId: "project", taskId: "task", agentCount, phase });
    }
    expect(mocks.query).toHaveBeenCalledWith({ projectId: "project", taskId: "task" });
    expect(mocks.refetch).not.toHaveBeenCalled();
  });
  it("refetches after a successful add-colleague mutation", () => {
    SidebarAddColleague({ projectId: "project", taskId: "task", agentCount: 1, phase: "execute" });
    must(mocks.success, "mutation handler missing")();
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });
});
