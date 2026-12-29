import { describe, expect, it, vi } from "vitest";
import {
  agentPreviewControls,
  chatSendGate,
  isLiveAgentProcess,
  selectTaskStatusAgent,
  type ChatGateAgent,
} from "@/lib/task-status-agent";
import { isArchivedSidebarTask, needsAttention } from "@/lib/task-status";
import type { taskStateCardProjectionSchema } from "@/lib/task-state/dto";
import type { z } from "zod";
import {
  canEditDeliverable,
  hasRepositoryCapability,
  shouldCheckGoalBaseBranch,
  baseBranchValidation,
  showGitControls,
} from "@/lib/task-ui-capabilities";
import {
  buildTaskSetupFieldUpdate,
  nextSetupFieldsShown,
  SetupTextWriter,
  type TaskSetupFieldUpdate,
} from "@/lib/task-setup-edits";
import {
  overrideWriteStored,
  sendAfterOverrideWrite,
  storedOverridesForEditor,
} from "@/lib/worker-override-writes";
import { goalOverridesAfterFailure } from "@/components/app-sidebar-right";

describe("task-status-agent", () => {
  interface TestAgent {
    id: number;
    wireName: string;
    roleId: string;
    state: "working" | "errored";
  }

  describe("isLiveAgentProcess", () => {
    const connected = new Set(["rt-1"]);
    const live = { state: "idle", hasProcess: true, runtimeId: "rt-1" };

    it("counts an idle process on a connected runtime as live", () => {
      expect(isLiveAgentProcess(live, connected)).toBe(true);
      expect(isLiveAgentProcess({ ...live, state: "working" }, connected)).toBe(true);
    });

    it("rejects unknown, errored, process-less and unconnected agents", () => {
      expect(isLiveAgentProcess({ ...live, state: "unknown" }, connected)).toBe(false);
      expect(isLiveAgentProcess({ ...live, state: "errored" }, connected)).toBe(false);
      expect(isLiveAgentProcess({ ...live, hasProcess: false }, connected)).toBe(false);
      expect(isLiveAgentProcess({ ...live, runtimeId: "rt-2" }, connected)).toBe(false);
      expect(isLiveAgentProcess({ ...live, runtimeId: null }, connected)).toBe(false);
    });
  });

  describe("agentPreviewControls", () => {
    const connected = new Set(["rt-1"]);
    const agent = {
      state: "idle",
      hasProcess: true,
      runtimeId: "rt-1",
      devServerUrl: "http://127.0.0.1:4100",
      playwrightSessions: [{ name: "main" }],
    };

    it("shows both controls for an idle live agent", () => {
      expect(agentPreviewControls(agent, connected)).toEqual({ devServer: true, playwright: true });
    });

    it("hides stale service columns once the process is not live", () => {
      const hidden = { devServer: false, playwright: false };
      expect(agentPreviewControls({ ...agent, state: "unknown" }, connected)).toEqual(hidden);
      expect(agentPreviewControls({ ...agent, state: "errored" }, connected)).toEqual(hidden);
      expect(agentPreviewControls({ ...agent, hasProcess: false }, connected)).toEqual(hidden);
      expect(agentPreviewControls(agent, new Set())).toEqual(hidden);
    });

    it("hides a control whose service is absent", () => {
      expect(
        agentPreviewControls({ ...agent, devServerUrl: null, playwrightSessions: [] }, connected),
      ).toEqual({ devServer: false, playwright: false });
    });
  });

  describe("selectTaskStatusAgent", () => {
    it("keeps a single errored coordinator selected when there is no live agent", () => {
      const coordinator: TestAgent = {
        id: 293,
        wireName: "coordinator",
        roleId: "coordinator-role",
        state: "errored",
      };

      expect(selectTaskStatusAgent([coordinator], null, null)).toBe(coordinator);
    });

    it("prefers an explicitly filtered agent", () => {
      const coordinator: TestAgent = {
        id: 293,
        wireName: "coordinator",
        roleId: "coordinator-role",
        state: "errored",
      };
      const worker: TestAgent = {
        id: 294,
        wireName: "worker",
        roleId: "worker-role",
        state: "working",
      };

      expect(selectTaskStatusAgent([coordinator, worker], worker.id, worker)).toBe(worker);
    });

    it("finds the coordinator by wire name whatever its role id", () => {
      const worker: TestAgent = {
        id: 294,
        wireName: "worker",
        roleId: "coordinator-role",
        state: "working",
      };
      const coordinator: TestAgent = {
        id: 293,
        wireName: "coordinator",
        roleId: "role-before-workflow-repoint",
        state: "errored",
      };

      expect(selectTaskStatusAgent([worker, coordinator], null, null)).toBe(coordinator);
    });

    it("falls back to the live agent when the task has no coordinator row", () => {
      const liveAgent: TestAgent = {
        id: 293,
        wireName: "standalone",
        roleId: "standalone-role",
        state: "working",
      };

      expect(selectTaskStatusAgent([liveAgent], null, liveAgent)).toBe(liveAgent);
    });

    it("keeps the sole errored agent selected", () => {
      const erroredAgent: TestAgent = {
        id: 293,
        wireName: "worker",
        roleId: "worker-role",
        state: "errored",
      };

      expect(selectTaskStatusAgent([erroredAgent], null, null)).toBe(erroredAgent);
    });
  });

  describe("chatSendGate", () => {
    const visible = { id: "rt-mine", name: "laptop", socketConnected: true };
    const offline = { id: "rt-offline", name: "desk", socketConnected: false };
    const assessState = {
      phase: "assess",
      planGate: null,
      assessMode: "deliverable",
      availableActions: [{ kind: "abandon" as const, ownerKind: "task" as const, ownerId: null }],
    };
    function coordinator(over: Partial<ChatGateAgent> = {}): ChatGateAgent {
      return {
        id: 41,
        wireName: "coordinator",
        roleId: "coord-role",
        state: "idle",
        hasProcess: true,
        hasSession: false,
        runtimeId: "rt-other-user",
        ...over,
      };
    }

    it("refuses an assess-phase send when the coordinator runs on a runtime the viewer can't see", () => {
      const gate = chatSendGate({
        taskState: assessState,
        agents: [coordinator()],
        runtimes: [visible, offline],
      });

      expect(gate).toEqual({
        kind: "refused",
        reason: "The coordinator runs on a runtime you can't see",
        detail:
          "phase=assess planGate=none assessMode=deliverable · coordinator #41 (wireName=coordinator, roleId=coord-role) state=idle hasProcess=true hasSession=false runtime=rt-other-user (in your connected runtimes: no) · connected runtimes: rt-mine · actions: abandon",
      });
    });

    it("names an offline coordinator runtime", () => {
      const gate = chatSendGate({
        taskState: assessState,
        agents: [coordinator({ runtimeId: offline.id })],
        runtimes: [visible, offline],
      });

      expect(gate.kind === "refused" && gate.reason).toBe(
        "The coordinator's runtime desk is offline",
      );
    });

    it("names a missing coordinator outside setup", () => {
      const gate = chatSendGate({
        taskState: { ...assessState, phase: "execute", assessMode: null },
        agents: [],
        runtimes: [visible],
      });

      expect(gate.kind === "refused" && gate.reason).toBe(
        "This task has no coordinator, and it can only be started during setup (task is in execute)",
      );
      expect(gate.kind === "refused" && gate.detail).toContain("coordinator: none");
    });

    it("names an errored coordinator", () => {
      const gate = chatSendGate({
        taskState: assessState,
        agents: [coordinator({ state: "errored", runtimeId: visible.id })],
        runtimes: [visible],
      });

      expect(gate.kind === "refused" && gate.reason).toBe("The coordinator is errored");
    });

    it("starts the task in setup", () => {
      const start = { kind: "start_task" as const, ownerKind: "task" as const, ownerId: null };
      const gate = chatSendGate({
        taskState: { phase: "setup", planGate: null, assessMode: null, availableActions: [start] },
        agents: [],
        runtimes: [visible],
      });

      expect(gate).toEqual({ kind: "start", action: start });
    });

    it("sends to a coordinator session even when its runtime is hidden", () => {
      const gate = chatSendGate({
        taskState: assessState,
        agents: [coordinator({ hasSession: true })],
        runtimes: [visible],
      });

      expect(gate).toEqual({ kind: "send" });
    });

    it("sends to a live coordinator whose role id no longer matches the workflow", () => {
      const gate = chatSendGate({
        taskState: assessState,
        agents: [coordinator({ roleId: "role-before-workflow-repoint", runtimeId: visible.id })],
        runtimes: [visible],
      });

      expect(gate).toEqual({ kind: "send" });
    });
  });
});

describe("task-status-archival", () => {
  /**
   * `isArchivedSidebarTask` and `needsAttention` are the two predicates that read
   * `errorArchived`. A failure stays out in the open until the user archives it,
   * and archiving is what folds it into Done and stops it asking for attention.
   */

  function state(
    over: Partial<z.output<typeof taskStateCardProjectionSchema>> = {},
  ): z.output<typeof taskStateCardProjectionSchema> {
    return {
      revision: 1,
      cycle: 1,
      phase: "execute",
      outcome: null,
      closure: null,
      planGate: "none",
      assessMode: "none",
      attention: [],
      activity: [],
      mode: [],
      health: "healthy",
      paused: false,
      pausedBy: null,
      ...over,
    };
  }

  const failed = state({
    phase: "closed",
    outcome: "error",
    closure: { outcome: "error", cause: "runtime" },
  });

  function taskFromState(
    value: z.output<typeof taskStateCardProjectionSchema>,
    errorArchived: boolean,
  ) {
    return {
      phase: value.phase,
      outcome: value.outcome,
      planGate: value.planGate,
      openUserQuestion: value.attention.includes("user_question"),
      findingDecisionNeeded: value.attention.includes("finding_decision"),
      degraded: value.health === "degraded",
      codeTargetPushRefused: false,
      hasAmbiguousRuntimeInputEffect:
        value.attention.includes("recovery") && value.health !== "degraded",
      errorArchived,
    };
  }

  describe("archival predicates", () => {
    it("keeps an unarchived failure visible and asking", () => {
      const task = taskFromState(failed, false);
      expect(isArchivedSidebarTask(task)).toBe(false);
      expect(needsAttention(task)).toBe(true);
    });

    it("folds an archived failure into Done and stops the attention badge", () => {
      const task = taskFromState(failed, true);
      expect(isArchivedSidebarTask(task)).toBe(true);
      expect(needsAttention(task)).toBe(false);
    });

    it("leaves success and abandonment alone", () => {
      for (const outcome of ["success", "abandoned"] as const) {
        const task = taskFromState(
          state({ phase: "closed", outcome, closure: { outcome, cause: "user" } }),
          false,
        );
        expect(isArchivedSidebarTask(task)).toBe(true);
        expect(needsAttention(task)).toBe(false);
      }
    });
  });
});

describe("task-ui-capabilities", () => {
  describe("repository capability", () => {
    it("omits repository-only settings and goal controls for repo-less projects", () => {
      expect(hasRepositoryCapability({ repoUrl: null })).toBe(false);
      expect(shouldCheckGoalBaseBranch({ hasRepo: false, branch: "feature" })).toBe(false);
    });

    it("checks a non-empty goal base only when a repository is available", () => {
      expect(hasRepositoryCapability({ repoUrl: "git@example.test:org/repo.git" })).toBe(true);
      expect(shouldCheckGoalBaseBranch({ hasRepo: true, branch: "feature" })).toBe(true);
      expect(shouldCheckGoalBaseBranch({ hasRepo: true, branch: "" })).toBe(false);
    });
  });

  describe("base branch validation in setup and goal editing", () => {
    const message = 'Branch "release" requires signed commits. unc cannot push to it.';
    it.each([false, true])("holds the action on a signed base, allowMissing=%s", (allowMissing) => {
      expect(
        baseBranchValidation({
          branch: "release",
          checkedBranch: "release",
          exists: true,
          error: { message, data: { code: "BAD_REQUEST" } },
          allowMissing,
        }),
      ).toEqual({ message, blocking: true });
    });
    it("ignores a response for a previous input and an empty override", () => {
      expect(
        baseBranchValidation({
          branch: "main",
          checkedBranch: "release",
          error: { message, data: { code: "BAD_REQUEST" } },
        }),
      ).toEqual({ message: null, blocking: false });
      expect(
        baseBranchValidation({
          branch: "",
          checkedBranch: "release",
          error: { message, data: { code: "BAD_REQUEST" } },
        }),
      ).toEqual({ message: null, blocking: false });
    });
    it("keeps missing-branch provisioning distinct from a signed-base refusal", () => {
      expect(
        baseBranchValidation({ branch: "release", checkedBranch: "release", exists: false }),
      ).toEqual({ message: 'Branch "release" does not exist on origin.', blocking: true });
      expect(
        baseBranchValidation({
          branch: "release",
          checkedBranch: "release",
          exists: false,
          allowMissing: true,
        }),
      ).toEqual({ message: null, blocking: false });
      expect(
        baseBranchValidation({ branch: "release", checkedBranch: "release", exists: true }),
      ).toEqual({ message: null, blocking: false });
    });
  });

  it.each(["TIMEOUT", "INTERNAL_SERVER_ERROR", undefined])(
    "leaves base actions enabled for advisory %s failures",
    (code) => {
      const message = "Repository temporarily unreachable";
      expect(
        baseBranchValidation({
          branch: "release",
          checkedBranch: "release",
          exists: false,
          error: { message, data: { code } },
        }),
      ).toEqual({ message, blocking: false });
    },
  );

  describe("showGitControls", () => {
    it("shows Git only for a code deliverable in a repository-backed project", () => {
      expect(
        showGitControls({ deliveryCode: "required", repoUrl: "git@example.test:org/repo.git" }),
      ).toBe(true);
    });

    it.each([
      { deliveryCode: "not_required" as const, repoUrl: "git@example.test:org/repo.git" },
      { deliveryCode: "required" as const, repoUrl: null },
      { deliveryCode: "not_required" as const, repoUrl: null },
    ])("suppresses Git for $deliveryCode with repoUrl=$repoUrl", (input) => {
      expect(showGitControls(input)).toBe(false);
    });
  });

  describe("canEditDeliverable", () => {
    it("allows only a created regular task", () => {
      expect(canEditDeliverable({ phase: "setup", kind: "regular" })).toBe(true);
    });

    it.each([
      { phase: "plan", kind: "regular" },
      { phase: "execute", kind: "regular" },
      { phase: "assess", kind: "regular" },
      { phase: "closed", kind: "regular" },
      { phase: "setup", kind: "collab" },
      { phase: "setup", kind: "goal" },
      { phase: "setup", kind: "manager" },
    ])("refuses phase=$phase kind=$kind", (input) => {
      expect(canEditDeliverable(input)).toBe(false);
    });
  });
});

describe("task-setup-edits", () => {
  describe("buildTaskSetupFieldUpdate", () => {
    it("flushes selected document refs when the text value has not reached React state", () => {
      expect(
        buildTaskSetupFieldUpdate({
          projectId: "project-1",
          taskId: "task-1",
          field: "brief",
          value: "Brief before mention",
          currentValue: "Brief before mention",
          documentRefs: ["unc://source/document/1"],
        }),
      ).toEqual({
        projectId: "project-1",
        taskId: "task-1",
        brief: "Brief before mention",
        documentRefs: ["unc://source/document/1"],
      });
    });

    it("does not submit an unchanged field without selected documents", () => {
      expect(
        buildTaskSetupFieldUpdate({
          projectId: "project-1",
          taskId: "task-1",
          field: "content",
          value: "Unchanged",
          currentValue: "Unchanged",
          documentRefs: [],
        }),
      ).toBeNull();
    });

    it("saves an emptied brief or content as an empty string", () => {
      expect(
        buildTaskSetupFieldUpdate({
          projectId: "project-1",
          taskId: "task-1",
          field: "content",
          value: "",
          currentValue: "[file](upload://11111111-1111-4111-8111-111111111111)",
          documentRefs: [],
        }),
      ).toEqual({ projectId: "project-1", taskId: "task-1", content: "" });
    });

    it("saves unchanged text when an owned upload lost its pill", () => {
      expect(
        buildTaskSetupFieldUpdate({
          projectId: "project-1",
          taskId: "task-1",
          field: "brief",
          value: "Same brief",
          currentValue: "Same brief",
          documentRefs: [],
          uploadIds: ["11111111-1111-4111-8111-111111111111"],
          uploadsPending: true,
        }),
      ).toEqual({
        projectId: "project-1",
        taskId: "task-1",
        brief: "Same brief",
        uploadIds: ["11111111-1111-4111-8111-111111111111"],
      });
    });
  });

  describe("serialized field writes", () => {
    const PILL = "[Guide](unc://p/document/1)";

    const scope = { projectId: "project-1", taskId: "task-1" };
    type Field = "title" | "content";

    const start = (server: string) => {
      const writer = new SetupTextWriter(vi.fn());
      const saveRequests: { input: TaskSetupFieldUpdate; complete: (ok: boolean) => void }[] = [];
      const grants: (() => void)[] = [];
      const send = (input: TaskSetupFieldUpdate): Promise<void> =>
        new Promise((resolve, reject) => {
          saveRequests.push({
            input,
            complete: (ok) => {
              if (ok) resolve();
              else reject(new Error("Refused"));
            },
          });
          grants.shift()?.();
        });
      return { writer, server, send, saveRequests, grants, consumed: 0 };
    };

    function blur(
      state: ReturnType<typeof start>,
      value: string,
      documentRefs: string[] = [],
      uploadIds: string[] = [],
      field: Field = "content",
    ) {
      const input = buildTaskSetupFieldUpdate({
        ...scope,
        field,
        value,
        currentValue: state.writer.baseline(field, state.server),
        documentRefs,
        uploadIds,
      });
      if (!input) return;
      void state.writer.submitSetupFieldWrite(field, input, state.send);
    }

    async function settle(state: ReturnType<typeof start>, ok = true, next = false) {
      if (next) {
        const dispatched = new Promise<void>((resolve) => state.grants.push(resolve));
        state.saveRequests[state.consumed++]?.complete(ok);
        await dispatched;
      } else {
        state.saveRequests[state.consumed++]?.complete(ok);
        await state.writer.settled();
      }
    }

    it.each(["before", "after"] as const)(
      "a redo after overlapping saves is sent when the newest save acks %s the stale refetch",
      async (order) => {
        const state = start(PILL);
        blur(state, ""); // delete the pill: sent
        blur(state, PILL); // undo while the delete is in flight: queued
        expect(state.saveRequests.map(({ input }) => input.content)).toEqual([""]);
        await settle(state, true, true); // delete acks; the undo is sent next
        expect(state.saveRequests.map(({ input }) => input.content)).toEqual(["", PILL]);
        if (order === "before") await settle(state);
        state.server = ""; // the delete's refetch lands late
        if (order === "after") await settle(state);
        blur(state, ""); // redo
        expect(state.saveRequests.map(({ input }) => input.content)).toEqual(["", PILL, ""]);
        await settle(state);
      },
    );

    it("does not resend the newest save's own value whatever a refetch says", async () => {
      const state = start("A");
      blur(state, "B");
      await settle(state);
      state.server = "A"; // an older read
      blur(state, "B");
      expect(state.saveRequests.map(({ input }) => input.content)).toEqual(["B"]);
    });

    it("sends the queued save after the in-flight one fails and falls back to the last ack", async () => {
      const state = start("A");
      blur(state, "B");
      await settle(state);
      blur(state, "C");
      blur(state, "D");
      await settle(state, false, true); // C failed; D is sent
      expect(state.saveRequests.map(({ input }) => input.content)).toEqual(["B", "C", "D"]);
      expect(state.writer.baseline("content", "A")).toBe("D");
      await settle(state, false);
      expect(state.writer.baseline("content", "A")).toBe("B");
    });

    it("coalesces queued saves to the newest input and keeps superseded upload ids", async () => {
      const state = start("A");
      blur(state, "B");
      blur(state, "C", ["unc://p/document/1"], ["upload-1"]);
      blur(state, "D", [], ["upload-2"]);
      blur(state, "E", [], ["upload-3"]);
      await settle(state, true, true);
      expect(state.saveRequests.at(-1)?.input).toEqual({
        projectId: "project-1",
        taskId: "task-1",
        content: "E",
        uploadIds: ["upload-1", "upload-2", "upload-3"],
      });
      await settle(state);
    });

    it("drops a document whose pill was removed while a save was pending", async () => {
      const state = start("A");
      blur(state, "B");
      blur(state, `B ${PILL}`, ["unc://p/document/1"]);
      blur(state, "B"); // pill removed; the selection no longer names it
      await settle(state, true, true);
      expect(state.saveRequests.map((write) => write.input)).toEqual([
        { projectId: "project-1", taskId: "task-1", content: "B" },
        { projectId: "project-1", taskId: "task-1", content: "B" },
      ]);
      await settle(state);
    });

    it("never queues an emptied title, so Go still flushes and validates it", async () => {
      const titleBlur = (state: ReturnType<typeof start>, value: string) => {
        blur(state, value, [], [], "title");
      };
      const idle = start("A");
      titleBlur(idle, "");
      expect(idle.saveRequests).toEqual([]);
      // Go compares the editor's "" against this, finds it dirty and sends it.
      expect(idle.writer.baseline("title", idle.server)).toBe("A");

      const overlapping = start("A");
      titleBlur(overlapping, "B"); // sent
      titleBlur(overlapping, "C"); // queued
      titleBlur(overlapping, ""); // cleared while B is in flight: C stays queued
      await settle(overlapping, true, true); // B acks; C is sent
      await settle(overlapping); // C acks
      expect(overlapping.saveRequests.map((write) => write.input.title)).toEqual(["B", "C"]);
      expect(overlapping.writer.baseline("title", "B")).toBe("C");
      titleBlur(overlapping, "C"); // restoring C needs no write: the server holds C
      expect(overlapping.saveRequests).toHaveLength(2);
    });

    it("takes a Go flush that the server accepted as the field's baseline", async () => {
      const writer = new SetupTextWriter(vi.fn());
      await writer.submitSetupFieldWrite("flush", { ...scope, content: "B" }, () =>
        Promise.resolve(),
      );
      expect(writer.baseline("content", "A")).toBe("B");
    });
  });

  describe("nextSetupFieldsShown", () => {
    const empty = { taskId: "task-1", brief: false, content: false };

    it("keeps an emptied field shown so its editor survives the save", () => {
      const both = nextSetupFieldsShown(empty, { id: "task-1", brief: "Brief", content: "Pill" });
      expect(both).toEqual({ taskId: "task-1", brief: true, content: true });
      const cleared = nextSetupFieldsShown(both, { id: "task-1", brief: "Brief", content: "" });
      expect(cleared).toBe(both);
    });

    it("starts over for another task", () => {
      const shown = { taskId: "task-1", brief: true, content: true };
      expect(nextSetupFieldsShown(shown, { id: "task-2", brief: "Brief", content: "" })).toEqual({
        taskId: "task-2",
        brief: true,
        content: false,
      });
    });
  });
});

describe("worker-override-writes", () => {
  function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  describe("chained worker override writes", () => {
    it("sends an edit only after the write it builds on is stored", async () => {
      const first = deferred();
      const second = vi.fn(() => Promise.resolve());
      const a = sendAfterOverrideWrite(undefined, () => first.promise);
      const b = sendAfterOverrideWrite(overrideWriteStored(a), second);
      await Promise.resolve();
      expect(second).not.toHaveBeenCalled();
      first.resolve();
      await b;
      expect(second).toHaveBeenCalledTimes(1);
    });

    it("drops an edit without a request when the write it builds on failed", async () => {
      const second = vi.fn(() => Promise.resolve());
      const a = sendAfterOverrideWrite(undefined, () => Promise.reject(new Error("CONFLICT")));
      const b = sendAfterOverrideWrite(overrideWriteStored(a), second);
      await expect(a).rejects.toThrow("CONFLICT");
      await expect(b).rejects.toThrow("The previous settings edit failed");
      expect(second).not.toHaveBeenCalled();
    });
  });

  describe("goal override rollback", () => {
    const A = { taskId: "t", overrides: { role: { type: "claude", model: "a" } } };
    const B = { taskId: "t", overrides: { role: { type: "claude", model: "b" } } };
    const C = { taskId: "t", overrides: { role: { type: "claude", model: "c" } } };

    it("shows the stored map, not a settled predecessor, after a chained edit conflicts", () => {
      // A was stored and read back, then B (expected A) hit another view's write.
      expect(goalOverridesAfterFailure(B, B.overrides)).toBeNull();
      expect(goalOverridesAfterFailure<typeof A>(null, B.overrides)).toBeNull();
    });

    it("keeps a later edit's optimistic map", () => {
      expect(goalOverridesAfterFailure(C, B.overrides)).toBe(C);
    });
  });

  describe("setup editor initial map", () => {
    const saved = { dev: { type: "claude", model: "opus" } };

    it("waits on a cold load until taskMetaSlice delivers the saved map", () => {
      // The snapshot alone renders the task with a null placeholder column.
      expect(storedOverridesForEditor(undefined, false)).toBeUndefined();
      // Restored taskMeta data not yet confirmed in this document.
      expect(
        storedOverridesForEditor({ task: { workerAgentOverrides: saved } }, false),
      ).toBeUndefined();
      // The confirmed slice gives the map the first edit sends as `expected`.
      expect(storedOverridesForEditor({ task: { workerAgentOverrides: saved } }, true)).toBe(saved);
    });

    it("reads a confirmed null column as the empty map", () => {
      expect(storedOverridesForEditor({ task: { workerAgentOverrides: null } }, true)).toEqual({});
    });
  });
});
