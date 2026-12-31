import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { entry, outcome } from "../helpers/client-commands";

vi.mock("@/components/providers", () => ({ trpc: {} }));
vi.mock("@/components/chat-verbose", () => ({ useChatVerbose: () => false }));

const { pendingAgentAttemptKey, observeTaskCommandQueries, commandEvidenceEventsUrl } =
  await import("@/hooks/use-task-command-reconciliation");

function agentCommand(commandId: string, attemptId: string, overrides = {}) {
  return entry({
    commandId,
    kind: "stopAgent",
    surface: "agent",
    taskId: "task-1",
    state: "accepted",
    outcome: outcome({ commandId, kind: "stopAgent", attemptId }),
    ...overrides,
  });
}

describe("pending agent attempt key", () => {
  it("names the sorted attempts of this task's accepted agent commands", () => {
    expect(
      pendingAgentAttemptKey(
        [
          agentCommand("c-2", "attempt-b"),
          agentCommand("c-1", "attempt-a"),
          agentCommand("c-3", "attempt-a"),
          agentCommand("c-4", "attempt-other-task", { taskId: "task-2" }),
          agentCommand("c-5", "attempt-sending", { state: "sending" }),
          agentCommand("c-6", "attempt-plan", { surface: "plan" }),
        ],
        "task-1",
      ),
    ).toBe("attempt-a attempt-b");
  });

  it("is empty without a task or a pending agent command", () => {
    expect(pendingAgentAttemptKey([agentCommand("c-1", "attempt-a")], undefined)).toBe("");
    expect(pendingAgentAttemptKey([], "task-1")).toBe("");
  });

  it("caps the key at the query's 50-id limit", () => {
    const entries = Array.from({ length: 60 }, (_, index) =>
      agentCommand(`c-${String(index)}`, `attempt-${String(index).padStart(2, "0")}`),
    );
    expect(pendingAgentAttemptKey(entries, "task-1").split(" ")).toHaveLength(50);
  });
});

describe("task command query observation", () => {
  const scope = { projectId: "project", taskId: "task" };
  const key = (path: string, input = scope) => [["task", path], { input, type: "query" }];

  it("observes initially and only for added/updated evidence queries in its exact scope", () => {
    const client = new QueryClient();
    const observe = vi.fn();
    const stop = observeTaskCommandQueries(client.getQueryCache(), scope, observe);
    expect(observe).toHaveBeenCalledOnce();
    observe.mockClear();
    client.setQueryData(key("agentSlice"), { viewVersion: 1 });
    client.setQueryData(key("planSlice", { ...scope, taskId: "other" }), { viewVersion: 1 });
    client.setQueryData(key("planSlice", { ...scope, projectId: "other" }), { viewVersion: 1 });
    client.setQueryData([["project", "list"]], []);
    expect(observe).not.toHaveBeenCalled();
    for (const path of ["planSlice", "todoSlice", "resultSlice", "taskMetaSlice"]) {
      client.setQueryData(key(path), { viewVersion: 1 });
      expect(observe).toHaveBeenCalledTimes(2); // added and updated
      observe.mockClear();
      client.setQueryData(key(path), { viewVersion: 2 });
      expect(observe).toHaveBeenCalledOnce();
      observe.mockClear();
    }
    stop();
    client.setQueryData(key("planSlice"), { viewVersion: 3 });
    expect(observe).not.toHaveBeenCalled();
    client.clear();
  });

  it("ignores observer churn and removal even on a relevant query", () => {
    const client = new QueryClient();
    const queryKey = key("planSlice");
    client.setQueryData(queryKey, { viewVersion: 1 });
    const observe = vi.fn();
    const stop = observeTaskCommandQueries(client.getQueryCache(), scope, observe);
    observe.mockClear();
    const observer = new QueryObserver(client, { queryKey, enabled: false });
    const unsubscribe = observer.subscribe(vi.fn());
    for (let i = 0; i < 1000; i++) observer.setOptions({ queryKey, enabled: false, staleTime: i });
    unsubscribe();
    client.removeQueries({ queryKey, exact: true });
    expect(observe).not.toHaveBeenCalled();
    stop();
    client.clear();
  });
});

describe("command evidence event read", () => {
  it("bounds the read to the command event and later rows with an explicit tail flag", () => {
    const eventId = "01KZ0000000000000000000009";
    const url = new URL(commandEvidenceEventsUrl("task 1", eventId, true), "http://unc.test");
    expect(url.pathname).toBe("/api/task-events/task%201");
    expect(url.searchParams.get("tail")).toBe("1");
    expect(url.searchParams.get("after")).toBe(eventId.slice(0, -1));
    expect(url.searchParams.get("resume")).toBeNull();
    expect(url.searchParams.get("verbose")).toBe("1");
    expect(url.searchParams.get("boundFeedback")).toBe("1");
    expect(url.searchParams.get("crossTaskKinds")).toBe("1");
    expect(url.searchParams.get("rowTargets")).toBe("1");
  });

  it("reads the whole visible transcript when the command has no event yet", () => {
    const url = new URL(commandEvidenceEventsUrl("task", null, false), "http://unc.test");
    expect(url.searchParams.get("tail")).toBeNull();
    expect(url.searchParams.get("after")).toBeNull();
    expect(url.searchParams.get("verbose")).toBe("0");
  });
});
