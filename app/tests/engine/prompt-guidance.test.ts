import { renderChannelSection, type ChannelDescription } from "@/server/engine/messages/channels";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { describe, expect, it } from "vitest";
import { subagentToolGuidance } from "@/server/engine/subagent-guidance";
import { readFileSync } from "node:fs";
import { buildTaskAssignment } from "@/server/engine/messages/assignments";
import { formatPlanValidationAssignment } from "@/server/engine/messages";

/** Derives the persisted policy the way task creation does, then renders the assignment. */
function assignmentFor(
  task: Parameters<typeof withTaskExecutionPolicy>[0] &
    Omit<Parameters<typeof buildTaskAssignment>[0], "executionPolicy">,
) {
  return buildTaskAssignment(withTaskExecutionPolicy(task));
}

describe("subagent-guidance", () => {
  describe("subagentToolGuidance", () => {
    it("uses adapter-native tool names", () => {
      expect(subagentToolGuidance("claude")).toContain("`Agent`");
      expect(subagentToolGuidance("codex")).toContain("`spawn_agent`");
      expect(subagentToolGuidance("codex")).toContain("`wait_agent`");
      expect(subagentToolGuidance("codex")).not.toContain("`Agent`");
      expect(subagentToolGuidance("opencode")).toContain("`task`");
      expect(subagentToolGuidance("opencode")).not.toContain("`Agent`");
    });
  });
});

describe("document-prompt-literals", () => {
  const scratchGuidance =
    "Use `doc list` to find documents: `--scope task|project` lists this task's or all project documents (task by default, project for a manager) and `--kind` filters by kind. Run `doc get <ref>` before editing.";
  const resultGuidance = `${scratchGuidance} Include document proposal refs you want reviewed in \`submit_result\`.`;

  function prompt(name: string): string {
    return readFileSync(`src/server/engine/prompts/${name}.md`, "utf8");
  }

  describe("document prompt literals", () => {
    it.each(["coordinator", "goalie", "collab"])(
      "gives Result-submitting %s roles the exact proposal guidance",
      (name) => {
        expect(prompt(name)).toContain(`## Documents\n\n${resultGuidance}`);
      },
    );

    it.each(["worker", "validator"])("keeps %s on its registered document tools", (name) => {
      const text = prompt(name);
      expect(text).toContain(`## Documents\n\n${scratchGuidance}`);
      expect(text).not.toContain(
        "Include document proposal refs you want reviewed in `submit_result`.",
      );
    });

    it("keeps manager direct-update guidance without removed public arguments", () => {
      const text = prompt("manager");
      expect(text).toContain(
        "`update_document` requires the exact current revision ref returned by `read`.",
      );
      expect(text).not.toContain("`create_document` requires `placement`");
      expect(text).not.toContain("pass its canonical `task_id`");
    });
  });
});

describe("task-state solo reference guidance", () => {
  const rolesWorkflows = readFileSync("src/server/engine/prompts/unc/roles-workflows.md", "utf8");
  const validator = readFileSync("src/server/engine/prompts/validator.md", "utf8");

  it("defines solo by task colleagues rather than workflow capabilities", () => {
    expect(rolesWorkflows).toContain("no non-validator colleague other than the coordinator");
    expect(rolesWorkflows).toContain("every state, including stopped and errored");
    expect(rolesWorkflows).toContain(
      "validators and workflow role declarations alone do not count",
    );
    // The validator reviews whatever memory changes its assignment lists; the
    // solo decision is the server's, so its prompt carries no solo definition.
    expect(validator).not.toContain("solo");
    expect(validator).toContain(
      'When an assignment lists "Review memory changes since the last review:"',
    );
    expect(rolesWorkflows).not.toContain("In a solo workflow");
  });

  it.each(["worker", "validator"])("only teaches todos ask to the %s", (role) => {
    const prompt = readFileSync(`src/server/engine/prompts/${role}.md`, "utf8");
    expect(prompt).toContain("`todos ask AGENT --content TEXT`");
    expect(prompt).toContain("`todos raise --content TEXT`");
    expect(prompt).not.toMatch(/`(?:ask_agent|raise_blocker|workers |todos (?:assign|resolve)\b)/);
  });

  it("keeps memory review out of plan validation", () => {
    expect(validator).toContain(
      "- Read relevant memories to help you orient. Do not audit existing memories during plan validation.",
    );
    expect(validator).toContain("- Flag memories the change made stale.");
    const brief = formatPlanValidationAssignment("unc://unc/plan/3-2");
    expect(brief).toContain("  - Logical issues against current code\n");
    expect(brief).not.toContain("memories");
  });

  it("tells a Result reviewer its working directory is the reviewed commit", () => {
    expect(validator).toContain("detached checkout of the exact Result commit");
    expect(validator).toContain("`git diff <base>...HEAD`");
    expect(validator).toContain("Never add another worktree");
  });

  it("keeps workflow names without restricting delegation or selecting a solo prompt", () => {
    expect(rolesWorkflows).toContain("named `solo` with a `coordinator-solo` role");
    expect(rolesWorkflows).toContain("not which roles can join later");
    expect(rolesWorkflows).toContain(
      "The `workers` CLI is available whether or not colleagues have joined",
    );
    expect(rolesWorkflows).toContain("refresh `workers list` before deciding to work alone");
    expect(rolesWorkflows).toContain("Once a non-validator colleague joins");
    expect(rolesWorkflows).toContain(
      "delegates suitable work with `todos assign` and questions with `todos ask`",
    );
    expect(rolesWorkflows).not.toContain("constrained to the worker roles listed in it");
    expect(rolesWorkflows).not.toContain("gives the coordinator a different default prompt");
  });
});

describe("task-assignment-origin", () => {
  const base = {
    ref: "unc://test-project/task/1",
    brief: "",
    title: "T",
    content: "Do the thing",
    kind: "regular" as const,
    goalTaskId: null,
    integrationId: null,
    origin: "ui" as const,
  };

  describe("buildTaskAssignment authority mapping", () => {
    it("routes ordinary work and direct goal children through submit_result", () => {
      const ordinary = assignmentFor({
        ...base,
        resultContract: "Result submission: required.",
      });
      const goalChild = assignmentFor({
        ...base,
        goalTaskId: "goal-task-id",
        parentTaskId: "goal-task-id",
        resultContract: "Result submission: required.",
      });
      const instruction =
        "When the work is done, call `submit_result` with the summary and every document proposal you want reviewed.";
      expect(ordinary).toContain(instruction);
      expect(goalChild).toContain(instruction);
      expect(ordinary).not.toContain("finish_task");
      expect(ordinary).not.toContain("collected automatically");
      expect(ordinary).not.toContain("no plan step");
    });

    it("gives autonomous work the same assignment as interactive work", () => {
      const ordinary = withTaskExecutionPolicy(base);
      const prompt = buildTaskAssignment({
        ...ordinary,
        executionPolicy: { ...ordinary.executionPolicy, autonomous: true },
      });
      expect(prompt).toBe(assignmentFor(base));
      expect(prompt).not.toContain("interactive user");
      expect(prompt).not.toContain("`ask_user` is unavailable");
    });

    it("keeps provider conversations free of transport-specific reply instructions", () => {
      const prompt = assignmentFor({
        ...base,
        origin: "channel",
        kind: "collab",
        integrationOriginChannelKey: "slack:origin",
      });
      expect(prompt).not.toContain("`post_message`");
      expect(prompt).not.toContain("`read_thread`");
      expect(prompt).not.toContain("finish_task");
      expect(prompt).not.toContain("`submit_result`");
    });

    it("derives UI collaboration behavior from task identity", () => {
      const prompt = assignmentFor({ ...base, kind: "collab" });
      const briefPrompt = assignmentFor({
        ...base,
        brief: "Draft the thing",
        content: "",
        kind: "collab",
      });
      const noPlanStep = "This task has no plan step, so do not call `submit_plan`.";
      expect(prompt).toContain(noPlanStep);
      expect(prompt).not.toContain("request directly");
      expect(briefPrompt).toContain("Before starting:");
      expect(briefPrompt).not.toContain("Before planning:");
      expect(briefPrompt).toContain(`3. ${noPlanStep}`);
      expect(briefPrompt).not.toContain("request directly");
      expect(prompt).not.toContain("Documents you create or edit belong");
      expect(prompt).not.toContain("finish_task");
      expect(prompt).not.toContain("`submit_result`");
    });

    it("keeps a finite channel-origin dev handoff on Result completion", () => {
      const prompt = assignmentFor({ ...base, origin: "channel" });
      expect(prompt).not.toContain("`post_message`");
      expect(prompt).toContain("`submit_result`");
    });
  });
});

describe("generic task channel guidance", () => {
  it("renders self-describing inventory and reply guidance in ordinary and brief assignments", () => {
    const channel: ChannelDescription = {
      id: "chan-private",
      provider: "fixture",
      kind: "dm",
      label: "Private discussion",
      result: true,
      side: true,
      privacy: "private",
      ownerName: "Alice",
      postable: true,
      supportedOps: ["post"],
    };
    const channelSection = renderChannelSection([channel]);
    for (const brief of [false, true]) {
      const assignment = assignmentFor({
        ref: "unc://test/task/1",
        title: "Test",
        content: brief ? "" : "Work",
        brief: brief ? "Brief" : "",
        kind: "regular",
        goalTaskId: null,
        parentTaskId: null,
        origin: "ui",
        channelSection,
      });
      expect(assignment).toContain("chan-private");
      expect(assignment).toContain(
        '- chan-private: "Private discussion" (fixture/dm; private, owner "Alice"; side conversation, separate from the task\'s main thread; supports posting through `post_to_channel`)',
      );
      expect(assignment).toContain(
        "`ask_user` questions and their answers stay in unc: users answer them in the unc web UI, never in a channel.",
      );
      for (const removed of [
        "Result channel",
        "Share consent",
        "Automatic Result",
        "Task content, including DM input",
        "No lifecycle text",
      ])
        expect(assignment).not.toContain(removed);
      expect(assignment).not.toContain("Web chat");
      expect(assignment).not.toContain("post_message");
    }
    expect(renderChannelSection([])).toBe("");
    expect(
      renderChannelSection([
        { ...channel, privacy: "public", ownerName: null, side: false, postable: false },
      ]),
    ).toContain('- chan-private: "Private discussion" (fixture/dm; public; posting not supported)');
  });
});
