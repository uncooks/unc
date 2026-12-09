import { describe, expect, it, vi } from "vitest";
import * as dnd from "@/lib/task-pane-dnd";
import {
  IDLE_TASK_PANE_DRAG,
  taskPaneDragReduce,
  taskPaneHitTarget,
  taskPaneZone,
  type TaskPaneDragEvent,
  type TaskPaneDragSource,
  type TaskPaneDrop,
  type TaskPaneTarget,
} from "@/lib/task-pane-dnd";
import { normalizeMarkdown } from "@/lib/normalize-markdown";
import { flushMicrotasks } from "../helpers/upload-ownership";
import {
  beginTaskMove,
  endTaskMove,
  isTaskMoving,
  moveCreatePlan,
  moveRequirePlanApproval,
  moveSourceEligible,
  pickMoveWorkflow,
} from "@/lib/task-move";
import {
  captureSetupConfigQueues,
  registerSetupConfigQueue,
  registerSetupTextWriter,
  setupConfigWritesSettled,
  SetupTextWriter,
  setupTextWritesSettled,
} from "@/lib/task-setup-edits";
import { AsyncWriteQueue } from "@/lib/async-write-queue";
import {
  LONG_PRESS_MS,
  MOUSE_ACTIVATION_PX,
  moveWithinOrder,
  pressOwnedBySource,
  pressVerdict,
  type PressNode,
  TOUCH_SLOP_PX,
} from "@/lib/pointer-drag";

describe("task-pane-dnd", () => {
  const backlog: TaskPaneDragSource = { id: "t1", inUpNext: false, labelId: null, movable: true };
  const labeled: TaskPaneDragSource = {
    id: "t2",
    inUpNext: false,
    labelId: "infra",
    movable: true,
  };
  const upNext: TaskPaneDragSource = { id: "t3", inUpNext: true, labelId: "infra", movable: true };
  const chat: TaskPaneDragSource = { id: "t4", inUpNext: false, labelId: null, movable: false };

  /** Run a whole gesture and collect every write it asked for. */
  function gesture(source: TaskPaneDragSource, ...events: TaskPaneDragEvent[]) {
    let state = IDLE_TASK_PANE_DRAG;
    const drops: TaskPaneDrop[] = [];
    for (const event of [{ type: "start", source } as const, ...events]) {
      const reduction = taskPaneDragReduce(state, event);
      state = reduction.state;
      if (reduction.drop) drops.push(reduction.drop);
    }
    return { state, drops };
  }

  const over = (target: TaskPaneTarget | null): TaskPaneDragEvent => ({ type: "over", target });
  const drop: TaskPaneDragEvent = { type: "drop" };

  describe("task pane drag", () => {
    it("adds a backlog draft to Up next", () => {
      expect(gesture(backlog, over({ kind: "upnext" }), drop).drops).toEqual([
        { kind: "add_up_next", taskId: "t1" },
      ]);
    });

    it("labels a draft, clears its label, and moves it between labels", () => {
      expect(gesture(backlog, over({ kind: "label", labelId: "infra" }), drop).drops).toEqual([
        { kind: "set_label", taskId: "t1", labelId: "infra", leaveUpNext: false },
      ]);
      expect(gesture(labeled, over({ kind: "unlabeled" }), drop).drops).toEqual([
        { kind: "set_label", taskId: "t2", labelId: null, leaveUpNext: false },
      ]);
      expect(gesture(labeled, over({ kind: "label", labelId: "ui" }), drop).drops).toEqual([
        { kind: "set_label", taskId: "t2", labelId: "ui", leaveUpNext: false },
      ]);
    });

    it("leaves Up next in the same write when a manual row lands in a backlog group", () => {
      expect(gesture(upNext, over({ kind: "label", labelId: "infra" }), drop).drops).toEqual([
        { kind: "set_label", taskId: "t3", labelId: "infra", leaveUpNext: true },
      ]);
      expect(gesture(upNext, over({ kind: "unlabeled" }), drop).drops).toEqual([
        { kind: "set_label", taskId: "t3", labelId: null, leaveUpNext: true },
      ]);
    });

    it("archives on the archive button, leaving Up next when the row was in it", () => {
      expect(gesture(backlog, over({ kind: "archive" }), drop).drops).toEqual([
        { kind: "archive", taskId: "t1", leaveUpNext: false },
      ]);
      expect(gesture(upNext, over({ kind: "archive" }), drop).drops).toEqual([
        { kind: "archive", taskId: "t3", leaveUpNext: true },
      ]);
    });

    it("writes nothing for a drop back on the row's own group", () => {
      expect(gesture(backlog, over({ kind: "unlabeled" }), drop).drops).toEqual([]);
      expect(gesture(labeled, over({ kind: "label", labelId: "infra" }), drop).drops).toEqual([]);
      expect(gesture(upNext, over({ kind: "upnext" }), drop).drops).toEqual([]);
    });

    it("uses the last group the pointer entered", () => {
      const result = gesture(
        backlog,
        over({ kind: "upnext" }),
        over({ kind: "label", labelId: "infra" }),
        over({ kind: "archive" }),
        over({ kind: "label", labelId: "ui" }),
        drop,
      );
      expect(result.drops).toEqual([
        { kind: "set_label", taskId: "t1", labelId: "ui", leaveUpNext: false },
      ]);
      expect(result.state).toEqual(IDLE_TASK_PANE_DRAG);
    });

    it("writes nothing on a cancel or a release outside every group", () => {
      expect(gesture(backlog, over({ kind: "upnext" }), { type: "end" }).drops).toEqual([]);
      expect(gesture(backlog, over({ kind: "upnext" }), over(null), drop).drops).toEqual([]);
      expect(gesture(backlog, drop).drops).toEqual([]);
    });

    it("ignores events with no drag in flight, and writes once per gesture", () => {
      expect(taskPaneDragReduce(IDLE_TASK_PANE_DRAG, over({ kind: "upnext" }))).toEqual({
        state: IDLE_TASK_PANE_DRAG,
        drop: null,
      });
      expect(gesture(backlog, over({ kind: "upnext" }), drop, drop).drops).toHaveLength(1);
    });

    it("keeps the state object while the pointer stays in one group", () => {
      const started = taskPaneDragReduce(IDLE_TASK_PANE_DRAG, { type: "start", source: backlog });
      const first = taskPaneDragReduce(started.state, over({ kind: "label", labelId: "x" }));
      const again = taskPaneDragReduce(first.state, over({ kind: "label", labelId: "x" }));
      expect(again.state).toBe(first.state);
    });

    it("round-trips group zones and rejects unknown ones", () => {
      const targets: dnd.TaskPaneZone[] = [
        { kind: "upnext" },
        { kind: "unlabeled" },
        { kind: "archive" },
        { kind: "label", labelId: "01ABC" },
      ];
      for (const target of targets) {
        expect(taskPaneHitTarget(taskPaneZone("p1", target), "p1")).toEqual(target);
      }
      expect(taskPaneHitTarget("p1/label:", "p1")).toBeNull();
      expect(taskPaneHitTarget("p1/manual_row", "p1")).toBeNull();
      expect(taskPaneHitTarget("upnext", "p1")).toBeNull();
    });

    it("has no reorder path", () => {
      expect(Object.keys(dnd)).not.toContain("upNextMovedBy");
      // Hovering another row of the same group is the group itself: no row-level target.
      expect(taskPaneHitTarget("p1/manual_row", "p1")).toBeNull();
    });

    it("reads anything inside another project's block as that project", () => {
      const zones: dnd.TaskPaneZone[] = [
        { kind: "block" },
        { kind: "upnext" },
        { kind: "label", labelId: "01ABC" },
        { kind: "archive" },
      ];
      for (const zone of zones) {
        expect(taskPaneHitTarget(taskPaneZone("p2", zone), "p1")).toEqual({
          kind: "project",
          projectId: "p2",
        });
      }
      // The own block outside its groups (header, gaps) is no target.
      expect(taskPaneHitTarget(taskPaneZone("p1", { kind: "block" }), "p1")).toBeNull();
    });

    it("never offers another project to a conversation, keeping its own groups", () => {
      const project: TaskPaneTarget = { kind: "project", projectId: "p2" };
      const carried = gesture(chat, over(project), drop);
      expect(carried.drops).toEqual([]);
      expect(gesture(chat, over(project)).state.target).toBeNull();
      expect(gesture(chat, over({ kind: "archive" }), drop).drops).toEqual([
        { kind: "archive", taskId: "t4", leaveUpNext: false },
      ]);
    });

    it("moves a draft or a manual Up next row to the project it lands on", () => {
      const project: TaskPaneTarget = { kind: "project", projectId: "p2" };
      expect(gesture(labeled, over(project), drop).drops).toEqual([
        { kind: "move_project", taskId: "t2", projectId: "p2", leaveUpNext: false },
      ]);
      expect(gesture(upNext, over(project), drop).drops).toEqual([
        { kind: "move_project", taskId: "t3", projectId: "p2", leaveUpNext: true },
      ]);
      expect(dnd.sameTaskPaneTarget(project, { kind: "project", projectId: "p3" })).toBe(false);
      expect(dnd.sameTaskPaneTarget(project, { kind: "project", projectId: "p2" })).toBe(true);
    });
  });

  describe("moveSourceEligible", () => {
    it("admits regular, goal and collab tasks still in setup", () => {
      expect(moveSourceEligible({ kind: "regular", state: { phase: "setup" } })).toBe(true);
      expect(moveSourceEligible({ kind: "goal", state: { phase: "setup" } })).toBe(true);
      expect(moveSourceEligible({ kind: "collab", state: { phase: "setup" } })).toBe(true);
      expect(moveSourceEligible({ kind: "regular", state: { phase: "plan" } })).toBe(false);
      expect(moveSourceEligible({ kind: "manager", state: { phase: "setup" } })).toBe(false);
      expect(moveSourceEligible(null)).toBe(false);
    });
  });

  describe("moveCreatePlan", () => {
    it("seeds a brief-only quick draft with its brief and nothing else", () => {
      expect(moveCreatePlan({ brief: "Fix login", title: "", content: "" })).toEqual({
        seedBrief: "Fix login",
        update: null,
      });
    });

    it("puts back the title and details of an edited quick draft", () => {
      expect(moveCreatePlan({ brief: "Fix login", title: "Login", content: "Steps" })).toEqual({
        seedBrief: "Fix login",
        update: { title: "Login", content: "Steps" },
      });
    });

    it("seeds a draft without a brief from a stand-in and clears the brief again", () => {
      expect(moveCreatePlan({ brief: "", title: "Goal", content: "Ship it" })).toEqual({
        seedBrief: "Ship it",
        update: { title: "Goal", content: "Ship it", brief: "" },
      });
      expect(moveCreatePlan({ brief: "", title: "", content: "Ship it" })).toEqual({
        seedBrief: "Ship it",
        update: { content: "Ship it", brief: "" },
      });
    });

    it("seeds from details, not a title that reads like a document ref", () => {
      const title = "Review unc://project-a/document/12";
      expect(moveCreatePlan({ brief: "", title, content: "Confirm the rollout" })).toEqual({
        seedBrief: "Confirm the rollout",
        update: { title, content: "Confirm the rollout", brief: "" },
      });
    });

    it("keeps a title with a non-breaking space: titles are not normalized", () => {
      expect(moveCreatePlan({ brief: "", title: "Bonjour\u00a0!", content: "" })).toEqual({
        seedBrief: "Bonjour\u00a0!",
        update: { title: "Bonjour\u00a0!", brief: "" },
      });
    });

    it("sends near-limit text that already survives normalization unchanged", () => {
      const brief = `> ${"q".repeat(62)}\n`.repeat(1008);
      expect(brief.length).toBe(65_520);
      expect(moveCreatePlan({ brief, title: "", content: "" })).toEqual({
        seedBrief: brief,
        update: null,
      });
    });

    it("keeps cleared details cleared", () => {
      expect(moveCreatePlan({ brief: "Fix login", title: "Login", content: "" })).toEqual({
        seedBrief: "Fix login",
        update: { title: "Login" },
      });
    });

    it("is empty for a draft with no text", () => {
      expect(moveCreatePlan({ brief: " ", title: "", content: "" })).toBe("empty");
    });

    it("sends text the server's normalization stores back exactly", () => {
      const source = {
        brief: "Match `a\\.b` &amp; `\\\\` here",
        title: "Escapes",
        content: "Keep <br/> and &#x20; and &nbsp; and 5 \\> 3;",
      };
      const plan = moveCreatePlan(source);
      if (typeof plan === "string" || plan.update === null) throw new Error("expected a plan");
      expect(normalizeMarkdown(plan.seedBrief)).toBe(source.brief);
      expect(normalizeMarkdown(plan.update.content ?? "")).toBe(source.content);
      // Plain text goes out as it is.
      expect(moveCreatePlan({ brief: "Fix login", title: "", content: "" })).toEqual({
        seedBrief: "Fix login",
        update: null,
      });
    });

    it("escapes only what normalization rewrites", () => {
      const plan = moveCreatePlan({ brief: "5 > 3; a\\.b <br>", title: "", content: "" });
      expect(plan).toEqual({ seedBrief: "5 > 3; a\\\\.b <br\\>", update: null });
    });

    it("refuses a brief or details with a non-breaking space, which normalization cannot keep", () => {
      expect(moveCreatePlan({ brief: "a\u00a0b", title: "", content: "" })).toBe("inexact");
      expect(moveCreatePlan({ brief: "x", title: "", content: "a\u00a0b" })).toBe("inexact");
    });
  });

  describe("beginTaskMove", () => {
    it("claims a draft for one move until it ends, across sidebar remounts", () => {
      expect(beginTaskMove("t-move")).toBe(true);
      expect(isTaskMoving("t-move")).toBe(true);
      // A remounted sidebar reads the same module state.
      expect(beginTaskMove("t-move")).toBe(false);
      endTaskMove("t-move");
      expect(isTaskMoving("t-move")).toBe(false);
      expect(beginTaskMove("t-move")).toBe(true);
      endTaskMove("t-move");
    });
  });

  describe("setupTextWritesSettled", () => {
    it("waits for a blur save queued behind a held save of the same task", async () => {
      const writer = new SetupTextWriter(vi.fn());
      const release = registerSetupTextWriter("t-queued", writer);
      const held = {
        title: Promise.withResolvers<undefined>(),
        content: Promise.withResolvers<undefined>(),
      };
      const contentSent = Promise.withResolvers<undefined>();
      const order: string[] = [];
      const update = { projectId: "p1", taskId: "t-queued" };
      void writer.submitSetupFieldWrite("title", { ...update, title: "T" }, () => {
        order.push("title sent");
        return held.title.promise;
      });
      void writer.submitSetupFieldWrite("content", { ...update, content: "C" }, () => {
        order.push("content sent");
        contentSent.resolve(undefined);
        return held.content.promise;
      });
      const settled = setupTextWritesSettled("t-queued").then(() => order.push("settled"));

      held.title.resolve(undefined);
      await contentSent.promise;
      expect(order).not.toContain("settled");
      held.content.resolve(undefined);
      await settled;
      expect(order).toEqual(["title sent", "content sent", "settled"]);
      release();
      await expect(setupTextWritesSettled("unregistered")).resolves.toBe(true);
    });

    it("keeps a registration made again after a release, as Strict Mode does", async () => {
      const writer = new SetupTextWriter(vi.fn());
      registerSetupTextWriter("t-strict", writer)();
      registerSetupTextWriter("t-strict", writer);
      // The first release's idle check runs.
      await flushMicrotasks();
      const held = Promise.withResolvers<undefined>();
      void writer.submitSetupFieldWrite(
        "content",
        { projectId: "p1", taskId: "t-strict", content: "C" },
        () => held.promise,
      );
      let settled = false;
      const waiting = setupTextWritesSettled("t-strict").then(() => {
        settled = true;
      });
      await flushMicrotasks();
      expect(settled).toBe(false);
      held.resolve(undefined);
      await waiting;
      expect(settled).toBe(true);
    });

    it("reports a refused text save", async () => {
      const writer = new SetupTextWriter(vi.fn());
      registerSetupTextWriter("t-refused", writer);
      await writer.submitSetupFieldWrite(
        "content",
        { projectId: "p1", taskId: "t-refused", content: "bad" },
        () => Promise.reject(new Error("invalid diagram")),
      );
      await expect(setupTextWritesSettled("t-refused")).resolves.toBe(false);
    });
  });

  describe("pickMoveWorkflow", () => {
    const standard = { id: "std", isGoalWorkflow: false, isCollabWorkflow: false };
    const second = { id: "std2", isGoalWorkflow: false, isCollabWorkflow: false };
    const goal = { id: "goal", isGoalWorkflow: true, isCollabWorkflow: false };
    const collab = { id: "chat", isGoalWorkflow: false, isCollabWorkflow: true };
    const ready = { destinationHasRepo: true, destinationCodeReady: true } as const;
    const unready = { destinationHasRepo: true, destinationCodeReady: false } as const;
    const repoless = { destinationHasRepo: false, destinationCodeReady: false } as const;
    const choice = (workflowId: string, kind: string, deliverable: string) => ({
      choice: { workflowId, kind, deliverable },
    });

    it("gives a regular draft the first standard workflow and keeps its product", () => {
      const workflows = [collab, goal, standard, second];
      const regular = { sourceKind: "regular", ...ready, workflows } as const;
      expect(pickMoveWorkflow({ ...regular, sourceDeliveryCode: "required" })).toEqual(
        choice("std", "regular", "code"),
      );
      expect(pickMoveWorkflow({ ...regular, sourceDeliveryCode: "not_required" })).toEqual(
        choice("std", "regular", "answer"),
      );
    });

    it("keeps a goal on a ready repository, else falls back to a regular Code task", () => {
      const input = { sourceKind: "goal", sourceDeliveryCode: "required" } as const;
      expect(pickMoveWorkflow({ ...input, ...ready, workflows: [standard, goal] })).toEqual(
        choice("goal", "goal", "code"),
      );
      expect(pickMoveWorkflow({ ...input, ...ready, workflows: [standard] })).toEqual(
        choice("std", "regular", "code"),
      );
      expect(pickMoveWorkflow({ ...input, ...unready, workflows: [standard, goal] })).toEqual(
        choice("std", "regular", "code"),
      );
      expect(pickMoveWorkflow({ ...input, ...repoless, workflows: [goal, standard] })).toEqual(
        choice("std", "regular", "answer"),
      );
    });

    it("keeps a collab as collab and falls back to a regular Other task", () => {
      const input = { sourceKind: "collab", sourceDeliveryCode: "not_required" } as const;
      expect(pickMoveWorkflow({ ...input, ...ready, workflows: [standard, collab] })).toEqual(
        choice("chat", "collab", "answer"),
      );
      expect(pickMoveWorkflow({ ...input, ...ready, workflows: [goal, standard] })).toEqual(
        choice("std", "regular", "answer"),
      );
      // Only a goal workflow left: Chat becomes Code on a ready repository.
      expect(pickMoveWorkflow({ ...input, ...ready, workflows: [goal] })).toEqual(
        choice("goal", "goal", "code"),
      );
      expect(pickMoveWorkflow({ ...input, ...unready, workflows: [goal] })).toEqual({
        refused: "no_compatible_workflow",
      });
    });

    it("turns a regular draft into a collab where only collab workflows exist", () => {
      expect(
        pickMoveWorkflow({
          sourceKind: "regular",
          sourceDeliveryCode: "required",
          ...unready,
          workflows: [collab],
        }),
      ).toEqual(choice("chat", "collab", "answer"));
    });

    it("refuses a destination without workflows", () => {
      expect(
        pickMoveWorkflow({
          sourceKind: "regular",
          sourceDeliveryCode: "required",
          ...ready,
          workflows: [],
        }),
      ).toEqual({ refused: "no_workflow" });
    });

    it("sets plan approval: entering collab off, collab to collab copied, leaving collab on, else copied", () => {
      expect(moveRequirePlanApproval("regular", "collab", true)).toBe(false);
      expect(moveRequirePlanApproval("collab", "collab", true)).toBe(true);
      expect(moveRequirePlanApproval("collab", "collab", false)).toBe(false);
      expect(moveRequirePlanApproval("collab", "regular", false)).toBe(true);
      expect(moveRequirePlanApproval("collab", "goal", false)).toBe(true);
      expect(moveRequirePlanApproval("regular", "goal", false)).toBe(false);
      expect(moveRequirePlanApproval("goal", "regular", true)).toBe(true);
    });
  });

  describe("setupConfigWritesSettled", () => {
    it("waits for queued identity writes and fails only on a failure during the wait", async () => {
      const queue = new AsyncWriteQueue();
      const release = registerSetupConfigQueue("t-config", queue);
      // An earlier refusal, already shown and reverted, does not hold a later move.
      await queue.enqueue("identity", () => Promise.reject(new Error("Code refused")));
      for (let drop = 0; drop < 2; drop += 1) {
        await expect(setupConfigWritesSettled(captureSetupConfigQueues("t-config"))).resolves.toBe(
          true,
        );
      }

      const held = Promise.withResolvers<undefined>();
      void queue.enqueue("identity", () => held.promise);
      const witness = captureSetupConfigQueues("t-config");
      let settled: boolean | undefined;
      const waiting = setupConfigWritesSettled(witness).then((ok) => {
        settled = ok;
      });
      await flushMicrotasks();
      expect(settled).toBeUndefined();
      held.reject(new Error("Workflow refused"));
      await waiting;
      expect(settled).toBe(false);
      release();
      await expect(
        setupConfigWritesSettled(captureSetupConfigQueues("unregistered")),
      ).resolves.toBe(true);
    });

    it("keeps a failure of a setup view that unmounted during the wait", async () => {
      const queue = new AsyncWriteQueue();
      const release = registerSetupConfigQueue("t-unmount", queue);
      const held = Promise.withResolvers<undefined>();
      void queue.enqueue("identity", () => held.promise);
      const waiting = setupConfigWritesSettled(captureSetupConfigQueues("t-unmount"));
      // Leaving the page releases the queue; its registration ends once it drains.
      release();
      held.reject(new Error("Chat refused"));
      await expect(waiting).resolves.toBe(false);
      await flushMicrotasks();
      expect(captureSetupConfigQueues("t-unmount").queues).toEqual([]);
    });
  });
});

describe("pointer-drag", () => {
  /**
   * The pointer-drag primitive's decisions, as opposed to its DOM plumbing.
   *
   * `pressVerdict` is the whole reason a finger can still scroll a list whose
   * rows are draggable, so the cases that matter are the ones where a touch and
   * a mouse must be told apart.
   */

  describe("pressVerdict", () => {
    it("lifts a mouse row as soon as it has travelled, with no delay", () => {
      expect(
        pressVerdict({ pointerType: "mouse", elapsedMs: 0, distance: MOUSE_ACTIVATION_PX }),
      ).toBe("activate");
      expect(pressVerdict({ pointerType: "mouse", elapsedMs: 5000, distance: 1 })).toBe("wait");
    });

    it("never cancels a mouse press, however far it travels", () => {
      // A mouse has no competing gesture to hand back to: it cannot scroll by
      // dragging, so distance can only ever mean "drag".
      expect(pressVerdict({ pointerType: "mouse", elapsedMs: 0, distance: 400 })).toBe("activate");
    });

    it("hands a moving finger back to the scroller instead of postponing it", () => {
      // The case the whole design turns on: a swipe must scroll the list, not
      // lift a row 400ms into the swipe.
      expect(
        pressVerdict({ pointerType: "touch", elapsedMs: 20, distance: TOUCH_SLOP_PX + 1 }),
      ).toBe("cancel");
      expect(
        pressVerdict({ pointerType: "touch", elapsedMs: LONG_PRESS_MS + 100, distance: 40 }),
      ).toBe("cancel");
    });

    it("lifts a finger that has held still long enough", () => {
      expect(pressVerdict({ pointerType: "touch", elapsedMs: LONG_PRESS_MS, distance: 0 })).toBe(
        "activate",
      );
      // Jitter inside the slop is a still finger.
      expect(
        pressVerdict({ pointerType: "touch", elapsedMs: LONG_PRESS_MS, distance: TOUCH_SLOP_PX }),
      ).toBe("activate");
      expect(
        pressVerdict({ pointerType: "touch", elapsedMs: LONG_PRESS_MS - 1, distance: 0 }),
      ).toBe("wait");
    });

    it("treats a pen like a finger", () => {
      expect(pressVerdict({ pointerType: "pen", elapsedMs: 10, distance: 0 })).toBe("wait");
      expect(pressVerdict({ pointerType: "pen", elapsedMs: LONG_PRESS_MS, distance: 0 })).toBe(
        "activate",
      );
    });
  });

  describe("moveWithinOrder", () => {
    it("lands the dragged id at the hovered id's index", () => {
      expect(moveWithinOrder(["a", "b", "c"], "c", "a")).toEqual(["c", "a", "b"]);
      expect(moveWithinOrder(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    });

    it("settles once the dragged row is the one under the pointer", () => {
      // Pointer moves arrive continuously, unlike `dragenter`, so this is the
      // steady state a held finger reaches: the swap puts the dragged row under
      // the pointer, and every further move over it changes nothing. The hook
      // only calls this when the hit CHANGES, which is what keeps a stationary
      // finger from swapping the pair back and forth.
      const once = moveWithinOrder(["a", "b", "c"], "a", "b");
      expect(once).toEqual(["b", "a", "c"]);
      expect(moveWithinOrder(once, "a", "a")).toEqual(once);
    });

    it("leaves the order alone when either id is absent or they are the same", () => {
      expect(moveWithinOrder(["a", "b"], "a", "a")).toEqual(["a", "b"]);
      expect(moveWithinOrder(["a", "b"], "z", "a")).toEqual(["a", "b"]);
      expect(moveWithinOrder(["a", "b"], "a", "z")).toEqual(["a", "b"]);
    });
  });

  /** A stand-in DOM node: a parent chain for `contains`, and a `closest` that
   *  treats the flagged nodes as the ones matching the interactive selector. */
  interface FakeNode extends PressNode<FakeNode> {
    parent: FakeNode | null;
    interactive: boolean;
  }

  function node(parent: FakeNode | null = null, interactive = false): FakeNode {
    const self: FakeNode = {
      parent,
      interactive,
      contains(other) {
        for (let n = other; n; n = n.parent) if (n === self) return true;
        return false;
      },
      closest() {
        for (let n: FakeNode | null = self; n; n = n.parent) if (n.interactive) return n;
        return null;
      },
    };
    return self;
  }

  describe("pressOwnedBySource", () => {
    it("lets a press on plain row content pick the row up", () => {
      const row = node();
      const label = node(row);
      expect(pressOwnedBySource(row, label)).toBe(true);
      expect(pressOwnedBySource(row, row)).toBe(true);
    });

    it("leaves a press on a control inside the row to that control", () => {
      const row = node();
      const gear = node(row, true);
      const icon = node(gear);
      expect(pressOwnedBySource(row, gear)).toBe(false);
      expect(pressOwnedBySource(row, icon)).toBe(false);
    });

    it("still lifts a row that is itself interactive", () => {
      // A task row is an `<a>`, which the selector matches.
      const row = node(null, true);
      const title = node(row);
      expect(pressOwnedBySource(row, title)).toBe(true);
    });

    it("ignores a press that bubbled in from a portal the row opened", () => {
      // The quick-create popover renders inside the project row in React but
      // under <body> in the DOM. Its editor text must stay selectable.
      const body = node();
      const row = node(body);
      const popup = node(body);
      const editor = node(popup, true);
      const text = node(editor);
      const plain = node(popup);
      expect(pressOwnedBySource(row, text)).toBe(false);
      expect(pressOwnedBySource(row, plain)).toBe(false);
      expect(pressOwnedBySource(row, null)).toBe(false);
    });
  });
});
