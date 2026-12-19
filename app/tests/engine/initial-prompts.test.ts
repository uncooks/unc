import { AGENT_AUDIENCE_ALL, AGENT_AUDIENCE_BITS, type AgentAudience } from "@/lib/guardrails";
import { DOCUMENT_LIMITS } from "@/lib/document-markdown";
import { joinPromptParts, type PromptPart } from "@/server/engine/prompt-parts";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import type { PromptFixture } from "../../scripts/agent-prompts/fixtures";
import { preCreateWorkflowAgents } from "@/server/engine/plan";
import { isSoloTask } from "@/server/engine/solo-task";
import { updateTaskPolicy } from "../helpers/fixtures";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as uncoverMode from "@/server/uncover/mode";
import { eq, sql } from "drizzle-orm";
import {
  accountIntegrations,
  agents,
  projects,
  agentRules,
  memories,
  MEMORY_VISIBILITY_ALL,
  tasks,
  workflows,
  members,
  memoryKinds,
  projectMembers,
  externalIdentities,
  roles,
  projectLinks,
  users,
  workflowRoles,
  taskChannels,
} from "@/server/db/schema";
import {
  agentPromptParts,
  buildCoordinatorInitialPrompt,
  coordinatorPromptParts,
  coordinatorPromptRosterSql,
  buildInitialPrompt,
  renderInitialMemorySection,
  SCRATCH_WORKSPACE_AUTHORITY,
  SYSTEM_REMINDER_GUIDANCE,
  OUTPUT_STYLE_GUIDANCE,
  DECISION_QUESTION_GUIDANCE,
  SLACK_DOCUMENTS_GUIDANCE,
} from "@/server/engine/lifecycle";
import {
  loadTaskPromptChannels,
  listTaskChannelDescriptions,
  taskPromptChannelRowsSql,
  taskPromptChannelsFromRows,
} from "@/server/engine/messages/channels";
import { isSlackTask } from "@/server/integrations/slack/task-identity";
import { formatOrgDirectoryBlock, loadOrgDirectory } from "@/server/engine/directory";
import { DIAGRAMS_GUIDANCE } from "@/server/engine/prompts/diagrams";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  hostExecutionTarget,
  promoteToManagerTask,
  scopedExecutionTarget,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { projectRepoSelection, requireRepo } from "@/server/engine/repo";
import { deleteSecrets, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { seedProjectGitToken } from "../helpers/secrets";
import { ulid } from "ulid";
import { type AgentExecutionTarget } from "@/server/engine/agent-execution-repo";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";

describe("uncover initial guidance", () => {
  it("gates coordinator and worker prompts on the resolved mode", async () => {
    const { db, pglite } = await createTestDatabase();
    const resolve = vi.spyOn(uncoverMode, "resolveTaskUncoverMode");
    try {
      const task = await scaffoldTask(db);
      const shared = {
        taskId: task.taskId,
        projectId: task.projectId,
        executionTarget: await hostExecutionTarget(db, task.projectId),
        adapterType: "codex" as const,
      };
      for (const mode of ["full", "read", "off"] as const) {
        resolve.mockResolvedValue(mode);
        const coordinator = await buildCoordinatorInitialPrompt(db, {
          ...shared,
          roleId: task.coordinatorRoleId,
        });
        const worker = await buildInitialPrompt(db, {
          ...shared,
          roleId: task.workerRoleId,
          wireName: "worker",
        });
        for (const prompt of [coordinator, worker]) {
          const line = prompt.split("\n").find((part) => part.includes("`uncover_search` first"));
          if (mode === "off") {
            expect(line).toBeUndefined();
          } else {
            expect(line).toContain("Never include secrets, private names, paths or hostnames.");
            expect(line).toContain("Always give the version you used.");
            expect(line?.includes("post or give feedback")).toBe(mode === "full");
            expect(
              line?.includes(
                "under its package hub (`/npm/playwright`, `/pypi/requests`, `/github/<org>/<repo>`) even when search finds nothing or shows it under `/generic`",
              ),
            ).toBe(mode === "full");
          }
        }
      }
      expect(resolve).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ createdBy: task.userId }),
        false,
      );
    } finally {
      resolve.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("prompt-adapter-override", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("effective adapter in initial prompts", () => {
    it("uses an overriding Codex adapter instead of the role's Claude default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await db
          .update(projects)
          .set({ managerRoleId: s.coordinatorRoleId })
          .where(eq(projects.id, s.projectId));

        const coordinator = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "codex",
        });
        expect(coordinator).toContain("`spawn_agent`");
        expect(coordinator).toContain("`wait_agent`");
        expect(coordinator).not.toContain(SYSTEM_REMINDER_GUIDANCE);

        const worker = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.workerRoleId,
          adapterType: "codex",
        });
        expect(worker).not.toContain(SYSTEM_REMINDER_GUIDANCE);

        await promoteToManagerTask(db, s);
        const manager = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "codex",
        });
        expect(manager).toContain("[available models]");
        expect(manager).not.toContain(SYSTEM_REMINDER_GUIDANCE);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("uses an overriding Claude adapter instead of the role's Codex default", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await db
          .update(roles)
          .set({ agent: { type: "codex", model: "gpt-5.2" } })
          .where(eq(roles.id, s.coordinatorRoleId));

        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(prompt).toContain("`Agent`");
        expect(prompt).not.toContain("`spawn_agent`");
        expect(prompt).toContain(SYSTEM_REMINDER_GUIDANCE);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("harness output style and decision questions", () => {
    it("renders the effective adapter's output style and asks coordinators for decisions through ask_user", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await db
          .update(projects)
          .set({
            harnessSettings: {
              version: 1,
              claude: { outputStyle: "concise" },
              opencode: { outputStyle: "explanatory" },
              codex: { verbosity: "high" },
            },
          })
          .where(eq(projects.id, s.projectId));
        const build = async (adapterType: "claude" | "codex" | "opencode") => {
          const launch = {
            taskId: s.taskId,
            projectId: s.projectId,
            executionTarget: await hostExecutionTarget(db, s.projectId),
            adapterType,
          };
          return {
            coordinator: await buildCoordinatorInitialPrompt(db, {
              ...launch,
              roleId: s.coordinatorRoleId,
            }),
            worker: await buildInitialPrompt(db, {
              ...launch,
              roleId: s.workerRoleId,
              wireName: "worker",
            }),
          };
        };

        const claude = await build("claude");
        for (const prompt of [claude.coordinator, claude.worker]) {
          expect(prompt).toContain(OUTPUT_STYLE_GUIDANCE.concise);
          expect(prompt).not.toContain(OUTPUT_STYLE_GUIDANCE.explanatory);
        }
        expect(claude.coordinator).toContain(DECISION_QUESTION_GUIDANCE);
        expect(claude.worker).not.toContain(DECISION_QUESTION_GUIDANCE);

        const opencode = await build("opencode");
        for (const prompt of [opencode.coordinator, opencode.worker]) {
          expect(prompt).toContain(OUTPUT_STYLE_GUIDANCE.explanatory);
        }

        const codex = await build("codex");
        for (const prompt of [codex.coordinator, codex.worker]) {
          expect(prompt).not.toContain("## Output style");
        }
        expect(codex.coordinator).toContain(DECISION_QUESTION_GUIDANCE);

        await promoteToManagerTask(db, s);
        const manager = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(manager).toContain("[available models]");
        expect(manager).toContain(OUTPUT_STYLE_GUIDANCE.concise);
        expect(manager).toContain(DECISION_QUESTION_GUIDANCE);

        await db
          .update(projects)
          .set({ harnessSettings: { version: 1, claude: { outputStyle: "default" } } })
          .where(eq(projects.id, s.projectId));
        expect((await build("claude")).worker).not.toContain("## Output style");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("manager-authority coordinator prompt composition", () => {
  it("renders the ordinary prompt for a Manager-role coordinator of a regular task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      await db.insert(agentRules).values({
        id: ulid(),
        projectId: s.projectId,
        name: "manager audience",
        content: "MANAGER_AUTHORITY_RULE",
        audienceMask: AGENT_AUDIENCE_BITS.manager,
      });
      await db
        .update(projects)
        .set({ managerRoleId: s.coordinatorRoleId })
        .where(eq(projects.id, s.projectId));
      const coordinator = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      expect(coordinator).not.toContain("MANAGER_AUTHORITY_RULE");
      expect(coordinator).not.toContain("You are a manager agent for this project.");
      expect(coordinator).toContain("`add_worker`");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses authority rules and task context for a structural Manager task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      await db.insert(agentRules).values({
        id: ulid(),
        projectId: s.projectId,
        name: "manager audience",
        content: "MANAGER_AUTHORITY_RULE",
        audienceMask: AGENT_AUDIENCE_BITS.manager,
      });
      await db
        .update(workflows)
        .set({ isManagerWorkflow: true })
        .where(eq(workflows.id, s.workflowId));
      await updateTaskPolicy(db, s.taskId, { kind: "manager" });
      const target = await hostExecutionTarget(db, s.projectId);
      const coordinator = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
        executionTarget: target,
      });
      expect(coordinator).toContain("MANAGER_AUTHORITY_RULE");
      // The built-in Manager instructions come once, and the coordinator's own
      // role prompt follows as its role, even when it is not the Manager role.
      const [coordinatorRole] = await db
        .select({ systemPrompt: roles.systemPrompt })
        .from(roles)
        .where(eq(roles.id, s.coordinatorRoleId));
      expect(coordinatorRole?.systemPrompt).toBeTruthy();
      expect(
        coordinator.split(`# Your Role\n\n${coordinatorRole?.systemPrompt ?? ""}`),
      ).toHaveLength(2);
      expect(coordinator.split("You are a manager agent for this project.")).toHaveLength(2);
      expect(coordinator).toContain("userHandle:");
      expect(coordinator).toContain("Task coordination contract");
      const delegationTerms = [
        "`add_worker`",
        "`fork_agent`",
        "`assign`",
        "`stop_agent`",
        "Working alone or with colleagues",
        "Workers commit to their own branches",
        "### Communication",
        "### Context optimization",
      ];
      for (const term of delegationTerms) expect(coordinator).not.toContain(term);
      expect(coordinator).toContain("Perform the steps yourself.");
      expect(coordinator).not.toMatch(/\[\/?(?:NOT_)?MANAGER\]/);

      expect(coordinator).toContain("gitStatus: Current branch:");
      expect(coordinator).not.toContain("Branch: main");
      const worker = await buildInitialPrompt(db, {
        wireName: "worker",
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.workerRoleId,
        adapterType: "claude",
        executionTarget: target,
      });
      expect(worker).not.toContain("MANAGER_AUTHORITY_RULE");
      await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.coordinatorRoleId));
      const validator = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
        executionTarget: target,
      });
      expect(validator).not.toContain("MANAGER_AUTHORITY_RULE");
      expect(validator).not.toContain("Task coordination contract");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps Slack document guidance for a Slack collab coordinator holding the Manager role", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      await bindTaskToSlackConversation(db, s, integration.binding, { kind: "collab" });
      const channels = await loadTaskPromptChannels(db, s.taskId);
      expect(channels.slackOrigin).toBe(true);
      const opts = {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "claude" as const,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        promptChannels: channels,
      };
      const ordinary = await buildCoordinatorInitialPrompt(db, opts);
      expect(ordinary).toContain(SLACK_DOCUMENTS_GUIDANCE);
      expect(ordinary).not.toContain(DIAGRAMS_GUIDANCE);

      // Holding the Manager role grants a collab coordinator no manager audience.
      await db
        .update(projects)
        .set({ managerRoleId: s.coordinatorRoleId })
        .where(eq(projects.id, s.projectId));
      expect(await buildCoordinatorInitialPrompt(db, opts)).toBe(ordinary);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([true, false])(
    "states every guidance block once in a full manager launch (own memory %s, linked memory on)",
    async (memoryEnabled) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await promoteToManagerTask(db, s);
        const linkedId = ulid();
        await db
          .insert(projects)
          .values({ id: linkedId, slug: "api", accountId: s.accountId, memoryEnabled: true });
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: linkedId,
        });
        const kindId = ulid();
        await db.insert(memoryKinds).values({
          id: kindId,
          projectId: s.projectId,
          name: "arch",
          description: "Architecture",
        });
        await db.insert(memories).values({
          id: ulid(),
          projectId: s.projectId,
          seq: 1,
          description: "pinned",
          kindId,
          content: "READ_ONLY_MEMORY_SENTINEL",
          readOnly: true,
          visibility: MEMORY_VISIBILITY_ALL,
        });
        await db.insert(agentRules).values({
          id: ulid(),
          projectId: s.projectId,
          name: "every agent",
          content: "PROJECT_RULE_SENTINEL",
          audienceMask: AGENT_AUDIENCE_BITS.manager,
        });
        await db.update(projects).set({ memoryEnabled }).where(eq(projects.id, s.projectId));

        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
          executionTarget: await hostExecutionTarget(db, s.projectId),
        });
        const once = (text: string) => {
          expect(prompt.split(text)).toHaveLength(2);
        };
        once(DIAGRAMS_GUIDANCE);
        once(
          renderInitialMemorySection({
            memoryEnabled,
            kindsBlock: "- **arch**: Architecture",
            linkedProjects: [{ slug: "api" }],
            usage: "param",
          }),
        );
        expect(prompt.split("[unc system memories]")).toHaveLength(memoryEnabled ? 2 : 1);
        expect(prompt).not.toContain("## System Memories");
        expect(prompt).not.toContain("## Memory Kinds");
        once("PROJECT_RULE_SENTINEL");
        once("READ_ONLY_MEMORY_SENTINEL");
        once("userHandle:");
        once(SYSTEM_REMINDER_GUIDANCE);
        once("the `project` parameter on memory_search");
        expect(prompt).not.toContain("mem --project");
        expect(prompt).not.toContain("_Read these on demand with `mem get <id>`._");
        expect(prompt).not.toMatch(/\[\/?MEM(_STAGE)?\]/);
        expect(prompt).not.toContain("<!-- unc:manager-document-guidance -->");
        // The Manager role has no prompt additions, so no role block follows the built-in prompt.
        expect(prompt).not.toContain("# Your Role");
        once("You are a manager agent for this project.");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("renders the Manager role's prompt additions once, after the built-in prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      await promoteToManagerTask(db, s);
      await db
        .update(roles)
        .set({ systemPrompt: "MANAGER_ADDITIONS_SENTINEL" })
        .where(eq(roles.id, s.coordinatorRoleId));
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      expect(prompt.split("# Your Role\n\nMANAGER_ADDITIONS_SENTINEL")).toHaveLength(2);
      expect(prompt.split("MANAGER_ADDITIONS_SENTINEL")).toHaveLength(2);
      expect(prompt.split("You are a manager agent for this project.")).toHaveLength(2);
      expect(prompt.indexOf("You are a manager agent for this project.")).toBeLessThan(
        prompt.indexOf("MANAGER_ADDITIONS_SENTINEL"),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("workspace-prompt", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  async function projectRow(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    projectId: string,
  ) {
    const [project] = await db
      .select(projectRepoSelection())
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new Error("project fixture missing");
    return project;
  }

  describe("worker workspace prompt", () => {
    it("preserves the writable git worktree contract", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });

        const prompt = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.workerRoleId,
          adapterType: "codex",
        });

        expect(prompt).toContain(`## Git

- **You work in a git worktree, NOT the main repo. You DO NOT have git credentials to fetch or push.** Your working directory IS your worktree. Use relative paths or your cwd for all file operations. NEVER use the canonical project root path.
- Branch: your own task branch, the one checked out in your worktree.
- Commit per-todo. You cannot \`git push\` — the @coordinator integrates your work.`);
        expect(prompt).not.toContain("## What you cannot do");
        expect(prompt).toContain("- Commit all work, go idle. The @coordinator is notified.");
        expect(prompt).not.toContain("[WORKSPACE_");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("renders a detached contract and keeps the advisory line for read-only git", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        const project = await projectRow(db, s.projectId);
        const repo = requireRepo(project);
        const executionTarget: AgentExecutionTarget = {
          project,
          snapshot: {
            kind: "git",
            projectId: project.id,
            repoUrl: repo.repoUrl,
            defaultBranch: repo.defaultBranch,
            gitProvider: repo.gitProvider,
            readOnly: true,
          },
        };

        const prompt = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: s.taskId,
          projectId: s.projectId,
          roleId: s.workerRoleId,
          adapterType: "codex",
          executionTarget,
        });

        expect(prompt).toContain("You work in a detached read-only checkout, NOT the main repo.");
        expect(prompt).toContain(
          "Do not commit, push, rebase, or open a pull request. Return findings through `finish_assignment`",
        );
        expect(prompt).toContain("- Go idle. The @coordinator is notified.");
        expect(prompt).toContain("Execution mode: advisory read-only detached checkout.");
        expect(prompt).not.toContain("Commit all work");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("renders scratch guidance with the repository override last", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await db
          .update(projects)
          .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
          .where(eq(projects.id, s.projectId));
        await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);

        const prompt = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.workerRoleId,
          adapterType: "codex",
        });

        expect(prompt).toContain("## Workspace");
        expect(prompt).toContain("This project has no git repository.");
        expect(prompt).toContain("Your working directory is a scratch directory");
        expect(prompt).not.toContain("worktree");
        expect(prompt).not.toContain("Branch:");
        expect(prompt).not.toContain("git push");
        expect(prompt).not.toContain("Commit");
        expect(prompt).not.toContain("Execution mode: advisory read-only detached checkout.");
        expect(prompt.endsWith("There is nothing to commit to.")).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("uses a linked execution repository instead of the repo-less host", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: true });
        await db
          .update(projects)
          .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
          .where(eq(projects.id, s.projectId));
        await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
        const targetId = ulid();
        await db.insert(projects).values({
          id: targetId,
          slug: `linked-${targetId.toLowerCase()}`,
          accountId: s.accountId,
          repoUrl: "https://github.com/o/linked",
          defaultBranch: "trunk",
          gitProvider: "github",
        });
        await seedProjectGitToken(db, {
          accountId: s.accountId,
          projectId: targetId,
          plaintext: "linked-token",
        });
        await db.insert(projectLinks).values({
          id: ulid(),
          accountId: s.accountId,
          sourceProjectId: s.projectId,
          targetProjectId: targetId,
        });
        const project = await projectRow(db, targetId);
        const repo = requireRepo(project);
        const executionTarget: AgentExecutionTarget = {
          project,
          snapshot: {
            kind: "git",
            projectId: project.id,
            repoUrl: repo.repoUrl,
            defaultBranch: repo.defaultBranch,
            gitProvider: repo.gitProvider,
            readOnly: true,
          },
        };

        const prompt = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: s.taskId,
          projectId: s.projectId,
          roleId: s.workerRoleId,
          adapterType: "codex",
          executionTarget,
        });

        expect(prompt).toContain("You work in a detached read-only checkout, NOT the main repo.");
        expect(prompt).not.toContain("This project has no git repository.");
        expect(prompt).not.toContain("There is nothing to commit to.");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("unified-coordinator-context", () => {
  const SOLO_MARKER = "While solo, explore the code directly";
  const MULTI_MARKER = "Once a non-validator colleague joins, start delegating";

  beforeEach(() => {
    process.env.VITEST = "true";
  });

  describe("unified prompt across workflow membership", () => {
    it("unified prompt when workflow_roles holds only the coordinator role (corrupted data)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskSlug: "solo-corrupt", taskNumber: 1 });
        // Leave only the coordinator role in workflow_roles (the corrupted-data
        // shape: canonical create never inserts the coordinator).
        await db.delete(workflowRoles).where(eq(workflowRoles.roleId, s.workerRoleId));

        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(prompt).toContain(SOLO_MARKER);
        expect(prompt).toContain(MULTI_MARKER);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("unified prompt when the only non-coordinator member is a validator role", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskSlug: "solo-validator", taskNumber: 2 });
        // Coordinator + a validator role — no genuine worker => still solo.
        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));

        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(prompt).toContain(SOLO_MARKER);
        expect(prompt).toContain(MULTI_MARKER);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("unified prompt when a genuine non-validator worker role is present", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Default scaffold: coordinator + a non-validator "dev" worker role.
        const s = await scaffoldTask(db, { taskSlug: "multi", taskNumber: 3, withWorker: false });
        expect(await isSoloTask(db, s.taskId)).toBe(true);

        const prompt = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(prompt).toContain(MULTI_MARKER);
        expect(prompt).toContain(SOLO_MARKER);
        expect(prompt).toContain(
          "Call `list_agents` to refresh the live roster before deciding to work alone.",
        );
        expect(prompt).not.toContain("Your colleagues (workers) on this task:");
        expect(prompt).not.toMatch(/\[\/?ROSTER\]/);
        await preCreateWorkflowAgents(db, s.taskId);
        expect(await isSoloTask(db, s.taskId)).toBe(false);
        const withColleagues = await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          executionTarget: await hostExecutionTarget(db, s.projectId),
          roleId: s.coordinatorRoleId,
          adapterType: "claude",
        });
        expect(withColleagues).toMatch(/Your colleagues \(workers\) on this task:\n- @/);
        expect(withColleagues).not.toContain("- [coordinator]");
        expect(withColleagues).not.toMatch(/\[\/?ROSTER\]/);
        expect(prompt).toContain("The fallback cap is 3");
        expect(prompt).toContain("completed `compactions`");
        expect(prompt).toContain("`assign` refuses a worker at its cap");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("coordinator prompt follows the task's Result switch", () => {
    const CODE_LINE = "Any code change HAS TO have a plan";
    const OTHER_LINE = "This task delivers an investigation, an answer or a written artifact";

    it.each([
      { label: "solo", solo: true },
      { label: "multi-worker", solo: false },
    ])(
      "$label: Code gets the code plan rule, Other gets the plan-then-deliver rule",
      async ({ solo }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const s = await scaffoldTask(db, { taskSlug: "deliverable", taskNumber: 4 });
          if (solo) await db.delete(workflowRoles).where(eq(workflowRoles.roleId, s.workerRoleId));
          const executionTarget = await hostExecutionTarget(db, s.projectId);
          const build = () =>
            buildCoordinatorInitialPrompt(db, {
              taskId: s.taskId,
              projectId: s.projectId,
              executionTarget,
              roleId: s.coordinatorRoleId,
              adapterType: "claude",
            });

          const code = await build();
          expect(code).toContain(CODE_LINE);
          expect(code).not.toContain(OTHER_LINE);
          expect(code).not.toMatch(/investigation|question, just perform/i);
          expect(code).not.toContain("[DELIVERABLE_GUIDANCE]");

          await updateTaskPolicy(db, s.taskId, {
            deliveryCode: "not_required",
            resultRequirement: "optional",
          });
          const other = await build();
          expect(other).toContain(OTHER_LINE);
          expect(other).toContain("deliver it as the Result contract in your assignment says.");
          expect(other).not.toContain("deliver it with `submit_result`");
          expect(other).not.toContain(CODE_LINE);
          expect(other).not.toContain("do not proceed to planning phase");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("a direct-start Manager coordinator gets no plan or unconditional Result directive", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskSlug: "direct-manager", taskNumber: 5 });
        const executionTarget = await hostExecutionTarget(db, s.projectId);
        const build = () =>
          buildCoordinatorInitialPrompt(db, {
            taskId: s.taskId,
            projectId: s.projectId,
            executionTarget,
            roleId: s.coordinatorRoleId,
            adapterType: "claude",
          });
        const planned = await build();
        expect(planned).toContain("## Planning");
        expect(planned).toContain("`submit_plan`");
        expect(planned).toContain("ask the user to return the task to planning.");
        expect(planned).toContain(
          "commit your work and finish as the Result contract in your assignment says.",
        );
        expect(planned).toContain(
          "commit, then finish as the Result contract in your assignment says.",
        );
        expect(planned).not.toContain("call `submit_result`");
        expect(planned).not.toMatch(/\[\/?(PLAN|DIRECT)\]/);

        await db
          .update(workflows)
          .set({ isManagerWorkflow: true })
          .where(eq(workflows.id, s.workflowId));
        await updateTaskPolicy(db, s.taskId, { kind: "manager" });
        const manager = await build();
        expect(manager).toContain("Task coordination contract");
        expect(manager).toContain(
          "This task starts directly in execution and has no plan step. Do the work and finish as the task assignment says.",
        );
        expect(manager).toContain("NEVER enter plan mode.");
        expect(manager).toContain(
          "commit your work and finish as the Result contract in your assignment says.",
        );
        expect(manager).toContain(
          "Commit, then finish as the Result contract in your assignment says.",
        );
        for (const forbidden of [
          "`submit_plan`",
          "plan.md",
          "Plan is required",
          "## Planning",
          "return the task to planning",
          "resubmit the plan",
          "call `submit_result`",
          "commit, then `submit_result`",
          CODE_LINE,
        ])
          expect(manager).not.toContain(forbidden);
        expect(manager).not.toMatch(/\[\/?(PLAN|DIRECT)\]/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("the workflow's delegation style and start mode shape delegation guidance", async () => {
      const FAN_OUT_LINE =
        "- having the task be executed in reasonable time - parallelizing work across multiple workers;";
      const FOCUSED_STEP =
        "When delegating, bundle work by owner worker and include the handoffs between workers.";
      const FAN_OUT_STEP =
        "When delegating, split execution into parallel steps to optimize implementation speed.";
      const CITE_STEP = "when a plan step alone is enough to reach its Criteria, cite it";
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskSlug: "delegation", taskNumber: 6 });
        const executionTarget = await hostExecutionTarget(db, s.projectId);
        const build = () =>
          buildCoordinatorInitialPrompt(db, {
            taskId: s.taskId,
            projectId: s.projectId,
            executionTarget,
            roleId: s.coordinatorRoleId,
            adapterType: "claude",
          });

        const focused = await build();
        expect(focused).toContain(FOCUSED_STEP);
        expect(focused).not.toContain(FAN_OUT_STEP);
        expect(focused).toContain("Optimize on these colliding same priority goals:");
        expect(focused).not.toContain("parallelizing work across multiple workers");
        expect(focused).toContain("The fallback cap is 3;\n\nYou have 3 tools:");
        expect(focused).toContain(CITE_STEP);
        expect(focused).toContain("nor the plan unless you cite it");
        expect(focused.indexOf("## Execution")).toBeLessThan(
          focused.indexOf("### Context optimization"),
        );
        for (const removed of ["include their Execution section", "user read-only memories"])
          expect(focused).not.toContain(removed);
        expect(focused).not.toMatch(/\[\/?(FAN_OUT|FOCUSED)\]/);

        await db
          .update(workflows)
          .set({ delegationStyle: "fan_out" })
          .where(eq(workflows.id, s.workflowId));
        const fanOut = await build();
        expect(fanOut).toContain(FAN_OUT_STEP);
        expect(fanOut).not.toContain(FOCUSED_STEP);
        expect(fanOut).toContain(`The fallback cap is 3;\n${FAN_OUT_LINE}\n\nYou have 3 tools:`);
        expect(fanOut).not.toMatch(/\[\/?(FAN_OUT|FOCUSED)\]/);

        const [row] = await db
          .select({ executionPolicy: tasks.executionPolicy })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        if (!row) throw new Error("task row missing");
        await updateTaskPolicy(db, s.taskId, {
          executionPolicy: { ...row.executionPolicy, startMode: "direct" },
        });
        const direct = await build();
        expect(direct).not.toContain("## Planning");
        expect(direct).not.toContain(FAN_OUT_STEP);
        expect(direct).not.toContain(CITE_STEP);
        expect(direct).not.toContain("nor the plan");
        expect(direct).toContain("### Communication");
        expect(direct).toContain("### Context optimization");
        expect(direct).toContain(FAN_OUT_LINE);
        expect(direct).toContain("new agents of a role get its next free name");
        expect(direct).not.toMatch(/\[\/?(PLAN|DIRECT|FAN_OUT|FOCUSED)\]/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps git instructions to a writable git worktree", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskSlug: "workspace", taskNumber: 7 });
        const build = async (target = hostExecutionTarget) =>
          buildCoordinatorInitialPrompt(db, {
            taskId: s.taskId,
            projectId: s.projectId,
            executionTarget: await target(db, s.projectId),
            roleId: s.coordinatorRoleId,
            adapterType: "claude",
          });
        const GIT_TEXT = [
          "## Git",
          "verify the acceptance criteria, commit your work and finish",
          "how to pull commits of other workers",
          "Workers commit to their own branches",
          "and commit it.",
        ];

        const writable = await build();
        for (const text of GIT_TEXT) expect(writable).toContain(text);
        expect(writable).not.toMatch(/\[\/?GIT\]/);

        const readOnly = await build(scopedExecutionTarget);
        for (const text of GIT_TEXT) expect(readOnly).not.toContain(text);
        expect(readOnly).toContain("implement and test the work yourself. You can ask the user");
        expect(readOnly).toContain("gitStatus: Detached advisory read-only checkout.");

        await db
          .update(projects)
          .set({ repoUrl: null, defaultBranch: null, gitProvider: null })
          .where(eq(projects.id, s.projectId));
        await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
        const scratch = await build();
        for (const text of GIT_TEXT) expect(scratch).not.toContain(text);
        expect(scratch).toContain("implement and test the work yourself. You can ask the user");
        expect(scratch).toContain(
          "verify the acceptance criteria, and finish as the Result contract",
        );
        expect(scratch).not.toMatch(/\[\/?GIT\]/);
        expect(scratch.endsWith(SCRATCH_WORKSPACE_AUTHORITY)).toBe(true);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("slack-documents-prompt", () => {
  const SLACK_HEADING = "## Documents in a Slack task";
  const DIRECT_CANVAS = "`doc create --kind canvas`";
  const WORKER_NOTE = "You do not call `submit_result` yourself";
  const REQUIRED_RESULT_RULE = "every document write is a proposal, `canvas` documents included";

  const VARIANTS = [
    { label: "coordinator", kind: "regular" as const, withWorker: true },
    { label: "coord-alone", kind: "regular" as const, withWorker: false },
    { label: "collab", kind: "collab" as const, withWorker: true },
  ];

  type Variant = (typeof VARIANTS)[number];
  const WORKER_VARIANT: Variant = { label: "coordinator", kind: "regular", withWorker: true };

  async function scaffoldVariant(db: TestDb, variant: Variant, prefix: string) {
    return scaffoldTask(db, {
      taskSlug: `${prefix}-${variant.label.replace(".", "-")}`,
      withWorker: variant.withWorker,
    });
  }

  async function promptFor(db: TestDb, scaffold: ScaffoldResult): Promise<string> {
    return buildCoordinatorInitialPrompt(db, {
      taskId: scaffold.taskId,
      projectId: scaffold.projectId,
      roleId: scaffold.coordinatorRoleId,
      executionTarget: await hostExecutionTarget(db, scaffold.projectId),
      adapterType: "codex",
    });
  }

  async function slackTask(
    db: TestDb,
    variant: Variant,
    resultRequirement: "optional" | "required",
  ): Promise<ScaffoldResult> {
    const scaffold = await scaffoldVariant(db, variant, `slack-${resultRequirement}`);
    const integration = await seedSlackIntegration(db, scaffold);
    await bindTaskToSlackConversation(db, scaffold, integration.binding, { kind: variant.kind });
    await updateTaskPolicy(db, scaffold.taskId, { resultRequirement });
    return scaffold;
  }

  describe("Slack document prompt guidance", () => {
    it.each(VARIANTS)(
      "gives the $label prompt of an optional-Result Slack task the direct Canvas rule",
      async (variant) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const prompt = await promptFor(db, await slackTask(db, variant, "optional"));
          expect(prompt).toContain(SLACK_HEADING);
          expect(prompt).toContain(DIRECT_CANVAS);
          expect(prompt).toContain(
            "A user sees a non-canvas document only through `submit_result`",
          );
          expect(prompt).toContain(
            "The document keeps its Canvas sync after the change is applied",
          );
          expect(prompt).not.toContain(REQUIRED_RESULT_RULE);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each(VARIANTS)(
      "tells the $label prompt of a required-Result Slack task that Canvas writes are proposals too",
      async (variant) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const prompt = await promptFor(db, await slackTask(db, variant, "required"));
          expect(prompt).toContain(SLACK_HEADING);
          expect(prompt).toContain(REQUIRED_RESULT_RULE);
          expect(prompt).toContain(
            "Include every proposal ref you want applied in `submit_result`",
          );
          expect(prompt).toContain("A proposal created after `submit_result` invalidates");
          expect(prompt).not.toContain(DIRECT_CANVAS);
          expect(prompt).not.toContain("scratch space");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each([
      { label: "worker", isValidator: false, resultRequirement: "optional" as const },
      { label: "validator", isValidator: true, resultRequirement: "required" as const },
    ])(
      "gives the $label prompt of a $resultRequirement-Result Slack task the coordinator's rule",
      async ({ isValidator, resultRequirement }) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const scaffold = await slackTask(db, WORKER_VARIANT, resultRequirement);
          if (isValidator) {
            await db
              .update(roles)
              .set({ isValidator: true })
              .where(eq(roles.id, scaffold.workerRoleId));
          }
          const prompt = await buildInitialPrompt(db, {
            wireName: "worker",
            taskId: scaffold.taskId,
            projectId: scaffold.projectId,
            roleId: scaffold.workerRoleId,
            executionTarget: await hostExecutionTarget(db, scaffold.projectId),
            adapterType: "codex",
          });
          expect(prompt).toContain(SLACK_HEADING);
          expect(prompt).toContain(WORKER_NOTE);
          if (resultRequirement === "required") {
            expect(prompt).toContain(REQUIRED_RESULT_RULE);
            expect(prompt).not.toContain(DIRECT_CANVAS);
          } else {
            expect(prompt).toContain(DIRECT_CANVAS);
            expect(prompt).not.toContain(REQUIRED_RESULT_RULE);
          }
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("leaves the Slack document rule out of a worker prompt of a non-Slack task", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const ordinary = await scaffoldVariant(db, WORKER_VARIANT, "plain-worker");
        const prompt = await buildInitialPrompt(db, {
          wireName: "worker",
          taskId: ordinary.taskId,
          projectId: ordinary.projectId,
          roleId: ordinary.workerRoleId,
          executionTarget: await hostExecutionTarget(db, ordinary.projectId),
          adapterType: "codex",
        });
        expect(prompt).not.toContain(SLACK_HEADING);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each(VARIANTS)(
      "leaves the Slack document rule out of the $label prompt of a non-Slack task",
      async (variant) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const ordinary = await scaffoldVariant(db, variant, "plain");
          if (variant.kind === "collab") {
            await updateTaskPolicy(db, ordinary.taskId, { kind: "collab" });
          }
          const prompt = await promptFor(db, ordinary);
          expect(prompt).not.toContain(SLACK_HEADING);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
});

describe("manager-ask-user-prompt", () => {
  beforeEach(() => {
    process.env.VITEST = "true";
  });

  it("points the manager at ask_user and names the user to pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const [user] = await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, s.userId));
      await promoteToManagerTask(db, s);
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        roleId: s.coordinatorRoleId,
        adapterType: "claude",
      });
      expect(prompt).toContain("user approval with `ask_user`");
      expect(prompt).not.toContain("AskUserQuestion");
      expect(prompt).not.toMatch(/Settings → Queues|list_queues|create_queue|start_queue/);
      expect(prompt).toContain(
        `userHandle: Use \`user_${user?.name ?? ""}\` as the \`user\` argument when calling \`ask_user\`.`,
      );
      // The handle is stated once, by the coordinator part, not again by the manager context.
      expect(prompt.split("userHandle:")).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("coordinator task channel inventory", () => {
  it("offers forge browse and read with no attached channels only when the project is connected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const promptChannels = await loadTaskPromptChannels(db, s.taskId);
      expect(promptChannels.descriptions).toEqual([]);
      const opts = {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "codex" as const,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        promptChannels,
      };
      const browse = 'list_channels {source:"forge"}';
      expect(await buildCoordinatorInitialPrompt(db, opts)).not.toContain(browse);
      await db.update(projects).set({ forgeRepoId: "7" }).where(eq(projects.id, s.projectId));
      const prompt = await buildCoordinatorInitialPrompt(db, opts);
      expect(prompt.split("\n").filter((line) => line.includes(browse))).toEqual([
        expect.stringMatching(
          /issues and PRs\/MRs.*list_channels.*read_channel.*Posting requires an attached channel/,
        ),
      ]);
      expect(prompt).toContain("## Task channels");
      await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
      expect(await buildCoordinatorInitialPrompt(db, opts)).not.toContain(browse);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offers forge guidance for URL-keyed GitHub App coverage without a stored repository ID", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db
        .update(projects)
        .set({
          repoUrl: "https://github.com/acme/platform",
          gitProvider: "github",
          forgeRepoId: null,
        })
        .where(eq(projects.id, s.projectId));
      await deleteSecrets(db, "project", s.projectId, [SECRET_NAMES.gitToken]);
      await db.insert(accountIntegrations).values({
        id: ulid(),
        externalId: "7",
        accountId: s.accountId,
        provider: "github_app",
        displayName: "Acme",
        accessMode: "all_projects",
        config: {
          targetLogin: "Acme",
          targetType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          boundByUserId: null,
          coverageSyncedAt: new Date().toISOString(),
        },
        coverage: [{ repoId: "7", fullName: "Acme/Platform", key: "acme/platform" }],
      });

      expect(
        await db.select(projectRepoSelection()).from(projects).where(eq(projects.id, s.projectId)),
      ).toMatchObject([{ connectionReady: true, forgeRepoId: null, effectiveForgeRepoId: "7" }]);
      const promptChannels = await loadTaskPromptChannels(db, s.taskId);
      expect(promptChannels.descriptions).toEqual([]);
      expect(
        await buildCoordinatorInitialPrompt(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          roleId: s.coordinatorRoleId,
          adapterType: "codex",
          executionTarget: await hostExecutionTarget(db, s.projectId),
          promptChannels,
        }),
      ).toContain('list_channels {source:"forge"}');
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retains closed Slack origin identity without adding closed channels to the prompt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const integration = await seedSlackIntegration(db, s);
      await bindTaskToSlackConversation(db, s, integration.binding, { kind: "regular" });
      await db
        .update(taskChannels)
        .set({ status: "closed" })
        .where(eq(taskChannels.taskId, s.taskId));
      const channels = await loadTaskPromptChannels(db, s.taskId);
      expect(channels.slackOrigin).toBe(true);
      expect(channels.slackOrigin).toBe(await isSlackTask(db, s.taskId));
      expect(channels.descriptions).toEqual(await listTaskChannelDescriptions(db, s.taskId));
      expect(channels.descriptions).toEqual([]);
      const opts = {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "codex" as const,
        executionTarget: await hostExecutionTarget(db, s.projectId),
      };
      expect(await buildCoordinatorInitialPrompt(db, { ...opts, promptChannels: channels })).toBe(
        await buildCoordinatorInitialPrompt(db, opts),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("includes public/private/side channels and omits closed channels on rebuild", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      await db.insert(taskChannels).values([
        {
          taskId: s.taskId,
          provider: "fixture",
          kind: "public",
          logicalKey: "web",
          coordinates: {},
          result: false,
        },
        {
          taskId: s.taskId,
          provider: "fixture",
          kind: "dm",
          logicalKey: "private",
          coordinates: {},
          privacy: "private",
          side: true,
          ownerUserId: s.userId,
        },
        {
          taskId: s.taskId,
          provider: "fixture",
          kind: "closed",
          logicalKey: "closed",
          coordinates: {},
          status: "closed",
        },
      ]);
      const prompt = await buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "codex",
        executionTarget: await hostExecutionTarget(db, s.projectId),
      });
      const [configuration] = await db
        .select({
          task: tasks,
          workflow: workflows,
          role: roles,
          promptRoster: coordinatorPromptRosterSql(
            sql`tasks.id`,
            sql`workflows.id`,
            sql`workflows.coordinator_role_id`,
          ),
          promptChannelRows: taskPromptChannelRowsSql(sql`tasks.id`),
        })
        .from(tasks)
        .innerJoin(workflows, eq(workflows.id, tasks.workflowId))
        .innerJoin(roles, eq(roles.id, workflows.coordinatorRoleId))
        .where(eq(tasks.id, s.taskId));
      if (!configuration) throw new Error("workflow fixture missing");
      const [project] = await db
        .select(projectRepoSelection())
        .from(projects)
        .where(eq(projects.id, s.projectId));
      if (!project) throw new Error("project fixture missing");
      const promptChannels = await loadTaskPromptChannels(db, s.taskId);
      expect(
        taskPromptChannelsFromRows(
          s.taskId,
          configuration.task.integrationOriginChannelKey,
          configuration.promptChannelRows,
        ),
      ).toEqual(promptChannels);
      expect(promptChannels.descriptions).toEqual(await listTaskChannelDescriptions(db, s.taskId));
      expect(promptChannels.slackOrigin).toBe(await isSlackTask(db, s.taskId));
      const preparedOpts = {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        adapterType: "codex" as const,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        projectSnapshot: project,
        workflowPreparation: configuration,
        promptChannels,
      };
      expect(await buildCoordinatorInitialPrompt(db, preparedOpts)).toBe(prompt);
      await expect(
        buildCoordinatorInitialPrompt(db, {
          ...preparedOpts,
          promptChannels: { ...promptChannels, taskId: "foreign" },
        }),
      ).rejects.toThrow("prompt channel owner mismatch");
      await expect(
        buildCoordinatorInitialPrompt(db, {
          ...preparedOpts,
          workflowPreparation: { ...configuration, task: { ...configuration.task, id: "foreign" } },
        }),
      ).rejects.toThrow("workflow preparation owner mismatch");
      expect(prompt).toContain("## Task channels");
      expect(prompt).toContain("fixture/public");
      expect(prompt).toContain("private, owner");
      expect(prompt).toContain("side conversation");
      expect(prompt).not.toContain("fixture/closed");
      expect(prompt).toContain("post_to_channel");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("initial-context sections in full prompts", () => {
  it("renders memory, people and scratch sections once, in the launch's memory dialect", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const linkedId = ulid();
      await db
        .insert(projects)
        .values({ id: linkedId, slug: "api", accountId: s.accountId, memoryEnabled: true });
      await db.insert(projectLinks).values({
        id: ulid(),
        accountId: s.accountId,
        sourceProjectId: s.projectId,
        targetProjectId: linkedId,
      });
      await db
        .insert(memoryKinds)
        .values({ id: ulid(), projectId: s.projectId, name: "arch", description: "Architecture" });
      await db
        .update(projects)
        .set({ repoUrl: null, gitProvider: null, defaultBranch: null })
        .where(eq(projects.id, s.projectId));
      await db.update(users).set({ name: "alice" }).where(eq(users.id, s.userId));
      await db.update(members).set({ title: "Maintainer" }).where(eq(members.id, s.membershipId));
      await db.insert(projectMembers).values({
        id: ulid(),
        accountId: s.accountId,
        projectId: s.projectId,
        userId: s.userId,
        responsibility: "scheduler reliability",
      });
      await db.insert(externalIdentities).values({
        id: ulid(),
        accountId: s.accountId,
        userId: s.userId,
        provider: "slack",
        externalWorkspaceId: "T42",
        externalUserId: "U42",
        provenance: "admin_mapping",
      });
      const kindsBlock = `- **arch**: Architecture`;
      const linkedProjects = [{ slug: "api" }];
      const people = formatOrgDirectoryBlock(
        await loadOrgDirectory(db, {
          projectId: s.projectId,
          accountId: s.accountId,
          createdBy: s.userId,
        }),
      );
      const launch = (roleId: string) => ({
        taskId: s.taskId,
        projectId: s.projectId,
        roleId,
        adapterType: "codex" as const,
      });
      for (const memoryEnabled of [true, false]) {
        await db.update(projects).set({ memoryEnabled }).where(eq(projects.id, s.projectId));
        const executionTarget = await hostExecutionTarget(db, s.projectId);
        const cli = renderInitialMemorySection({
          memoryEnabled,
          kindsBlock,
          linkedProjects,
          usage: "cli",
        });
        const coordinator = await buildCoordinatorInitialPrompt(db, {
          ...launch(s.coordinatorRoleId),
          executionTarget,
        });
        const worker = await buildInitialPrompt(db, {
          wireName: "worker",
          ...launch(s.workerRoleId),
          executionTarget,
        });
        for (const prompt of [coordinator, worker]) {
          expect(prompt.split(cli)).toHaveLength(2);
          expect(prompt).toContain(people);
          expect(prompt).toContain(SCRATCH_WORKSPACE_AUTHORITY);
          expect(prompt).not.toContain("[memory kinds]");
        }
      }

      await promoteToManagerTask(db, s);
      for (const memoryEnabled of [true, false]) {
        await db.update(projects).set({ memoryEnabled }).where(eq(projects.id, s.projectId));
        const manager = await buildCoordinatorInitialPrompt(db, {
          ...launch(s.coordinatorRoleId),
          executionTarget: await hostExecutionTarget(db, s.projectId),
        });
        const section = { memoryEnabled, kindsBlock, linkedProjects };
        expect(
          manager.split(renderInitialMemorySection({ ...section, usage: "param" })),
        ).toHaveLength(2);
        // The manager context carries the memory sections; the coordinator part
        // adds neither the CLI dynamic block nor its system-memory footer.
        expect(manager).not.toContain(renderInitialMemorySection({ ...section, usage: "cli" }));
        expect(manager).not.toContain("## Memory Kinds");
        expect(manager).not.toContain("## System Memories");
        expect(manager).not.toContain("_Read these on demand with `mem get <id>`._");
        expect(manager.split("[unc system memories]")).toHaveLength(memoryEnabled ? 2 : 1);
        expect(manager.split(people)).toHaveLength(2);
        expect(manager.split(SCRATCH_WORKSPACE_AUTHORITY)).toHaveLength(2);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("agent prompt catalogue", () => {
  async function catalogue() {
    const generator = await import("../../scripts/render-agent-prompts");
    const { promptArchetypes } = await import("../../scripts/agent-prompts/cases");
    return { ...generator, promptArchetypes };
  }

  it("renders every archetype's template once, annotated, without diffs", async () => {
    const { generatePromptCatalogue } = await catalogue();
    const { body, archetypes } = generatePromptCatalogue();
    expect(archetypes.map((archetype) => archetype.id)).toEqual([
      "coordinator",
      "goalie",
      "collab",
      "worker",
      "validator",
      "manager",
    ]);
    expect(body.length).toBeLessThanOrEqual(DOCUMENT_LIMITS.body);
    expect(body).not.toMatch(/^`{3,}diff$/m);
    expect(body).toContain("⟦**plan start:** plan the work, ⟧execute");
    expect(body).toContain(
      "⟦**not a Manager task:** alone or delegate to colleagues, integrate results,⟧",
    );
    expect(body).toContain("Manager task (direct start, no colleagues)");
    expect(body).not.toContain("Manager role on a regular task");
    expect(body).toContain("> **⟦ goal stages memory changes**");
    // A bold run keeps its emphasis: the span label inside it is italic.
    expect(body).toContain("**Orient⟦*memory on:* with memories⟧.**");
    // A placeholder inside inline code stays inside the code span.
    expect(body).toContain("`mem get ‹memory guide id›`");
    // A value that carries a later placeholder shows it annotated.
    expect(body).toContain("> - Go idle. The *‹coordinator›* is notified.");
    expect(body).not.toContain("unc:manager-document-guidance");
    expect(body).toContain("a non-goal task from Slack without manager context");
    expect(body).toContain("The Manager role's prompt holds only the project's additions");
    // Every channel line trait, without the forge paragraph.
    const slack = body.slice(body.indexOf("\n*Attached Slack threads*:\n"));
    expect(slack.slice(0, slack.indexOf("\n\n*", 30))).toMatch(
      /private, owner "Joe"[\s\S]*side conversation[\s\S]*posting not supported[\s\S]*never in a channel\. To ask someone in a channel, post the question there\.$/,
    );
    // A fence inside a part reads as literal quoted text.
    expect(body).toContain("> \\`\\`\\`markdown");
  });

  it("rejects a code block outside the ref samples", async () => {
    const { assertCodeBlocksCarryRefs } = await catalogue();
    expect(() => {
      assertCodeBlocksCarryRefs("> quoted\n\n```markdown\nRun the tests.\n```");
    }).toThrow(/code blocks in prose:\n {2}line 3: fence markdown/);
    expect(() => {
      assertCodeBlocksCarryRefs("Intro.\n\n    indented");
    }).toThrow(/line 3: code_block/);
    expect(() => {
      assertCodeBlocksCarryRefs("```text\nRun the tests.\n```");
    }).toThrow(/line 1: fence text/);
    expect(() => {
      assertCodeBlocksCarryRefs('```json\n"ordinary prose"\n```');
    }).toThrow(/line 1: fence json/);
    expect(() => {
      assertCodeBlocksCarryRefs("```text\nRead unc://unc/task/1 first.\n```");
    }).not.toThrow();
    expect(() => {
      assertCodeBlocksCarryRefs('```json\n"See upload:\\/\\/a1b2."\n```');
    }).not.toThrow();
  });

  it("rejects a condition no case shows", async () => {
    const { generatePromptCatalogue, promptArchetypes } = await catalogue();
    const archetypes = promptArchetypes().map((archetype) =>
      archetype.id === "worker"
        ? {
            ...archetype,
            variants: archetype.variants.filter((v) => !v.claims.includes("adapter.codex")),
          }
        : archetype,
    );
    expect(() => generatePromptCatalogue(archetypes)).toThrow(
      /condition coverage:\n {2}Worker: "adapter\.codex" is not shown/,
    );
  });

  it("rejects a variant identical to its baseline", async () => {
    const { generatePromptCatalogue, promptArchetypes } = await catalogue();
    const archetypes = promptArchetypes().map((archetype) =>
      archetype.id === "validator"
        ? {
            ...archetype,
            variants: archetype.variants.map((v) => ({ ...v, parts: archetype.baseline.parts })),
          }
        : archetype,
    );
    expect(() => generatePromptCatalogue(archetypes)).toThrow(
      /Validator \/ uncover read: same as baseline/,
    );
  });

  it("rejects an unknown template token and a span tag inside inline code", async () => {
    const { generatePromptCatalogue, promptArchetypes } = await catalogue();
    const withTemplate = (edit: (text: string) => string) =>
      promptArchetypes().map((archetype) =>
        archetype.id === "worker"
          ? {
              ...archetype,
              templates: archetype.templates.map((t) => ({ ...t, text: edit(t.text) })),
            }
          : archetype,
      );
    expect(() => generatePromptCatalogue(withTemplate((text) => `${text}\n[REVIEWER]`))).toThrow(
      /worker\.md: unknown template token \[REVIEWER\]/,
    );
    expect(() =>
      generatePromptCatalogue(withTemplate((text) => `${text}\n\`[MEM]mem get[/MEM]\``)),
    ).toThrow(/worker\.md: span tag \[MEM\] inside inline code/);
  });

  it("rejects a template token left in a rendered part, but not in user input", async () => {
    const { assertNoLeftoverTokens, promptArchetypes } = await catalogue();
    const withStray = (partId: string) =>
      promptArchetypes().map((archetype) =>
        archetype.id === "goalie"
          ? {
              ...archetype,
              baseline: {
                ...archetype.baseline,
                parts: archetype.baseline.parts.map((part) =>
                  part.id === partId ? { ...part, text: `${part.text}\n[/MEM_STAGE]` } : part,
                ),
              },
            }
          : archetype,
      );
    expect(() => {
      assertNoLeftoverTokens(withStray("template"));
    }).toThrow(/Goalie \/ Default \/ template: \[\/MEM_STAGE\]/);
    expect(() => {
      assertNoLeftoverTokens(withStray("role"));
    }).not.toThrow();
  });

  it("resolves the coordinator inside the worker completion value in every workspace mode", async () => {
    const { promptArchetypes } = await catalogue();
    const worker = promptArchetypes().find((archetype) => archetype.id === "worker");
    if (!worker) throw new Error("no worker archetype");
    const modes = [worker.baseline, ...worker.variants].filter((c) =>
      c.claims.some((id) => id.startsWith("workspace.")),
    );
    expect(modes.map((c) => c.claims.find((id) => id.startsWith("workspace.")))).toEqual([
      "workspace.writable",
      "workspace.readonly",
      "workspace.scratch",
    ]);
    for (const c of modes) {
      expect(c.vars.WORKSPACE_COMPLETION).toContain("The [COORDINATOR] is notified.");
      const template = c.parts.find((part) => part.id === "template")?.text ?? "";
      expect(template).toContain("The @coordinator is notified.");
      expect(template).not.toContain("[COORDINATOR]");
    }
  });

  it("gives a scoped role in a scratch directory no advisory checkout line", async () => {
    const { promptArchetypes } = await catalogue();
    const scoped = promptArchetypes().flatMap((archetype) =>
      archetype.variants
        .filter((v) => v.claims.includes("project.projected-scratch"))
        .map((v) => ({ id: archetype.id, parts: v.parts })),
    );
    expect(scoped.map((c) => c.id)).toEqual(["coordinator", "worker"]);
    for (const { parts } of scoped) {
      const text = (id: string) => parts.find((part) => part.id === id)?.text ?? "";
      expect(text("scratchAuthority")).toContain("you are in a scratch directory");
      expect(joinPromptParts(parts)).not.toContain("advisory read-only");
    }
  });

  it("rejects a variant the document does not show", async () => {
    const { generatePromptCatalogue, promptArchetypes } = await catalogue();
    // A variant that only edits the template parts: the document shows each
    // template once, so nothing in it tells the variant apart.
    const unshown = (parts: readonly PromptPart[]) =>
      parts.map((part) =>
        part.id === "template" || part.id === "managerContext"
          ? { ...part, text: `${part.text}\nUNSHOWN` }
          : part,
      );
    const archetypes = promptArchetypes().map((archetype) =>
      archetype.id === "manager"
        ? {
            ...archetype,
            variants: [
              ...archetype.variants,
              {
                ...archetype.baseline,
                label: "Unshown template edit",
                parts: unshown(archetype.baseline.parts),
                nested: archetype.baseline.nested && unshown(archetype.baseline.nested),
              },
            ],
          }
        : archetype,
    );
    expect(() => generatePromptCatalogue(archetypes)).toThrow(
      /visibility:\n {2}Manager launch \/ Unshown template edit: changes nothing the document shows/,
    );
  });

  it("composes the builders' prompts from the scaffold's rows", async () => {
    const fixtures = await import("../../scripts/agent-prompts/fixtures");
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, requirePlanApproval: true });
      const worker = s.worker;
      if (!worker) throw new Error("scaffold has no worker");
      const description = "Job scheduler service.";
      const kind = { name: "arch", description: "Component boundaries" };
      const readOnlyMemory = {
        seq: 100,
        description: "Retry budget",
        content: "Retries stop after five attempts.",
      };
      const rule = { id: ulid(), name: "targeted tests", content: "Run targeted tests only." };
      const archKindId = ulid();
      const uncKindId = ulid();
      await db
        .update(projects)
        .set({ description, harnessSettings: { version: 1, claude: { outputStyle: "concise" } } })
        .where(eq(projects.id, s.projectId));
      await db.insert(memoryKinds).values([
        { id: archKindId, projectId: s.projectId, ...kind },
        {
          id: uncKindId,
          projectId: s.projectId,
          name: UNC_KIND_NAME,
          description: UNC_KIND_DESCRIPTION,
        },
      ]);
      await db.insert(memories).values([
        {
          id: ulid(),
          projectId: s.projectId,
          kindId: archKindId,
          readOnly: true,
          ...readOnlyMemory,
        },
        ...UNC_SEED_MEMORIES.map((memory, index) => ({
          id: ulid(),
          projectId: s.projectId,
          seq: index + 1,
          kindId: uncKindId,
          description: memory.description,
          content: memory.content,
          visibility: memory.visibility,
        })),
      ]);
      await db
        .insert(agentRules)
        .values({ projectId: s.projectId, audienceMask: AGENT_AUDIENCE_ALL, ...rule });
      const [coordinatorAgent] = await db
        .select({ branchName: agents.branchName })
        .from(agents)
        .where(eq(agents.id, s.coordinator.id));
      const coordinatorRole = { name: "coordinator", description: "Coordinator" };
      const workerRole = { name: "dev", description: "Developer" };
      const directory = await loadOrgDirectory(db, {
        projectId: s.projectId,
        accountId: s.accountId,
        createdBy: s.userId,
      });
      const fixture = (audience: AgentAudience, rolePrompt: string): PromptFixture => ({
        readProjects: [
          {
            slug: s.projectSlug,
            description,
            kinds: [kind, { name: UNC_KIND_NAME, description: UNC_KIND_DESCRIPTION }],
            readOnlyMemories: [readOnlyMemory],
            uncMemories: fixtures.seededUncMemories(audience),
          },
        ],
        linkedDescriptions: [],
        memoryLinkedProjects: [],
        rules: [
          {
            ...rule,
            projectId: s.projectId,
            projectSlug: s.projectSlug,
            modelMatch: "",
            audienceMask: AGENT_AUDIENCE_ALL,
            enabled: true,
            position: 0,
          },
        ],
        roster: [
          { wireName: s.coordinator.wireName, description: "Coordinator" },
          { wireName: worker.wireName, description: "Developer" },
        ],
        directory,
        rolePrompt,
      });
      const settings = {
        memoryEnabled: true,
        adapterType: "claude",
        workspaceMode: "git-writable",
        executionReadOnly: false,
        uncoverMode: "off",
        outputStyle: "concise",
        slack: "none",
      } as const;
      const launch = {
        taskId: s.taskId,
        projectId: s.projectId,
        adapterType: "claude" as const,
        executionTarget: await hostExecutionTarget(db, s.projectId),
      };

      const coordinator = await buildCoordinatorInitialPrompt(db, {
        ...launch,
        roleId: s.coordinatorRoleId,
      });
      expect(coordinator).toBe(
        joinPromptParts(
          coordinatorPromptParts(
            fixtures.coordinatorInput(
              {
                fixture: fixture("coordinator", "c"),
                settings: {
                  ...settings,
                  taskKind: "regular",
                  startsDirect: false,
                  delegationStyle: "focused",
                  deliveryCode: "required",
                  stagesMemory: false,
                  coordinatorRole,
                  workerRoles: [workerRole],
                  channels: [],
                  forgeBrowsable: false,
                  userHandle: "user_testuser",
                  coordinatorBranch: coordinatorAgent?.branchName ?? "",
                  baseBranch: "main",
                  manager: null,
                },
              },
              "",
            ),
          ),
        ),
      );

      const workerPrompt = await buildInitialPrompt(db, {
        ...launch,
        roleId: s.workerRoleId,
        wireName: worker.wireName,
      });
      expect(workerPrompt).toBe(
        joinPromptParts(
          agentPromptParts(
            fixtures.agentInput({
              fixture: fixture("worker", "d"),
              settings: {
                ...settings,
                isValidator: false,
                wireName: worker.wireName,
                role: workerRole,
              },
            }),
          ),
        ),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
