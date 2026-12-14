/**
 * Structured sample data for the prompt catalogue, and the fixture path that
 * turns it into composer inputs through the production block formatters.
 *
 * Fixtures hold rows, never rendered blocks: `contextBlocks` formats them the
 * way `buildSharedContext` does, so a fixture change exercises the same
 * formatters a spawn does.
 */
import type { AgentAudience } from "@/lib/guardrails";
import { renderAgentRulesBlock } from "@/server/engine/agent-rule-prompts";
import { formatOrgDirectoryBlock, type OrgDirectory } from "@/server/engine/directory";
import {
  coordinatorColleagues,
  formatAgentRoster,
  formatMemoryGuideId,
  formatMemoryKindsBlock,
  formatProjectDescriptionBlock,
  formatReadOnlyMemoryBlock,
  formatUncMemoryList,
  formatUncSummaryBlock,
  slackDocumentsRule,
  visibilityBitForAudience,
  type AgentPromptInput,
  type CoordinatorPromptInput,
  type WorkspaceMode,
} from "@/server/engine/lifecycle";
import {
  formatAvailableModelsBlock,
  formatManagerRolesBlock,
  MANAGER_ROLE_NAME,
  formatManagerWorkflowsBlock,
  type ManagerPromptInput,
} from "@/server/engine/manager";
import type { LinkedRepoWorkspace } from "@/server/engine/linked-repos";
import { describeChannel, type ChannelDescription } from "@/server/engine/messages/channels";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import type { RuntimeAdapterType } from "@/lib/adapter-types";
import type { OutputStyle } from "@/lib/harness-settings";
import type { UncoverMode } from "@/server/uncover/mode";
import { MANUAL_FORGE_CHANNEL } from "../agent-messages/channel-fixtures";

/** One read project's memory-side rows, as `loadAgentRuleContext` returns them. */
export interface FixtureProject {
  slug: string;
  description: string | null;
  kinds: { name: string; description: string }[];
  readOnlyMemories: { seq: number; description: string; content: string }[];
  uncMemories: { seq: number; description: string }[];
}

/** Project-scoped rows behind the context blocks of one spawn. */
export interface PromptFixture {
  /** The primary read project first; a projected execution target adds its superproject. */
  readProjects: FixtureProject[];
  linkedDescriptions: { slug: string; description: string | null }[];
  memoryLinkedProjects: { slug: string }[];
  rules: Parameters<typeof renderAgentRulesBlock>[0];
  roster: { wireName: string; role: string; description: string }[];
  directory: OrgDirectory;
  /** The spawning role's `systemPrompt`. */
  rolePrompt: string;
}

/** The fixture rows through the same formatters `buildSharedContext` uses. */
export function contextBlocks(fixture: PromptFixture) {
  const multiProject = fixture.readProjects.length > 1;
  const uncProjects = fixture.readProjects.map((project) => ({
    slug: project.slug,
    rows: project.uncMemories,
  }));
  return {
    roster: formatAgentRoster(fixture.roster),
    descriptionBlock: formatProjectDescriptionBlock(
      fixture.readProjects,
      fixture.linkedDescriptions,
    ),
    rulesBlock: renderAgentRulesBlock(fixture.rules),
    memBlock: formatReadOnlyMemoryBlock(
      fixture.readProjects.flatMap((project) =>
        project.readOnlyMemories.map((memory) => ({ ...memory, projectSlug: project.slug })),
      ),
      multiProject,
    ),
    kindsBlock: formatMemoryKindsBlock(
      fixture.readProjects.flatMap((project) =>
        project.kinds.map((kind) => ({ ...kind, projectSlug: project.slug })),
      ),
      multiProject,
    ),
    memoryLinkedProjects: fixture.memoryLinkedProjects,
    uncBlock: formatUncSummaryBlock(uncProjects),
    memoryGuideId: formatMemoryGuideId(uncProjects),
    directoryBlock: formatOrgDirectoryBlock(fixture.directory),
    rolePrompt: fixture.rolePrompt,
  };
}

/** Per-spawn settings shared by coordinator and worker prompts. */
export interface SpawnSettings {
  memoryEnabled: boolean;
  adapterType: RuntimeAdapterType;
  workspaceMode: WorkspaceMode;
  /**
   * The execution snapshot's `readOnly` flag: set for an advisory checkout and
   * for every role scoped to a linked project, repository or not.
   */
  executionReadOnly: boolean;
  uncoverMode: UncoverMode;
  /** The adapter's harness output style, as `resolvePromptOutputStyle` returns it. */
  outputStyle: OutputStyle;
  /** A Slack-origin task's Result requirement, or "none" for a task not from Slack. */
  slack: "none" | "optional" | "required";
}

export interface CoordinatorSpec {
  fixture: PromptFixture;
  settings: SpawnSettings & {
    taskKind: string;
    startsDirect: boolean;
    delegationStyle: CoordinatorPromptInput["delegationStyle"];
    deliveryCode: CoordinatorPromptInput["deliveryCode"];
    stagesMemory: boolean;
    coordinatorRole: { name: string; description: string };
    workerRoles: { name: string; description: string }[];
    channels: ChannelDescription[];
    forgeBrowsable: boolean;
    userHandle: string | null;
    coordinatorBranch: string;
    baseBranch: string | null;
    /** Present for a coordinator with manager authority. */
    manager: ManagerSpec | null;
  };
}

export interface AgentSpec {
  fixture: PromptFixture;
  settings: SpawnSettings & {
    isValidator: boolean;
    role: { name: string; description: string };
    coordinatorRole: { name: string; description: string };
  };
}

/** Rows behind `buildManagerContext`. */
export interface ManagerSpec {
  memoryEnabled: boolean;
  projectSlug: string;
  projectDescription: string | null;
  linkedRepos: LinkedRepoWorkspace[];
  roles: Parameters<typeof formatManagerRolesBlock>[0];
  workflows: Parameters<typeof formatManagerWorkflowsBlock>[0];
  adapters: Parameters<typeof formatAvailableModelsBlock>[0];
  kinds: { name: string; description: string }[];
  memoryLinkedProjects: { slug: string }[];
  uncMemories: { seq: number; description: string }[];
}

function slackRule(kind: string, slack: SpawnSettings["slack"]): string {
  return slack === "none"
    ? ""
    : slackDocumentsRule({ kind, resultRequirement: slack, slackOrigin: true });
}

export function managerInput(spec: ManagerSpec): ManagerPromptInput {
  return {
    memoryEnabled: spec.memoryEnabled,
    projectSlug: spec.projectSlug,
    projectDescription: spec.projectDescription,
    linkedRepos: spec.linkedRepos,
    rolesBlock: formatManagerRolesBlock(spec.roles),
    workflowsBlock: formatManagerWorkflowsBlock(spec.workflows),
    modelsBlock: formatAvailableModelsBlock(spec.adapters),
    kindsBlock: formatMemoryKindsBlock(
      spec.kinds.map((kind) => ({ ...kind, projectSlug: spec.projectSlug })),
      false,
    ),
    memoryLinkedProjects: spec.memoryLinkedProjects,
    uncBlock: formatUncMemoryList(spec.uncMemories),
  };
}

/**
 * Composer input for a coordinator. `managerContext` is the joined manager
 * context; the catalogue passes the manager parts separately to label them.
 */
export function coordinatorInput(
  spec: CoordinatorSpec,
  managerContext: string,
): CoordinatorPromptInput {
  const { settings } = spec;
  return {
    ...contextBlocks(spec.fixture),
    roster: formatAgentRoster(coordinatorColleagues(spec.fixture.roster)),
    memoryEnabled: settings.memoryEnabled,
    adapterType: settings.adapterType,
    workspaceMode: settings.workspaceMode,
    executionReadOnly: settings.executionReadOnly,
    slackDocuments:
      settings.taskKind === "goal" ? "" : slackRule(settings.taskKind, settings.slack),
    uncoverMode: settings.uncoverMode,
    outputStyle: settings.outputStyle,
    taskKind: settings.taskKind,
    startsDirect: settings.startsDirect,
    delegationStyle: settings.delegationStyle,
    deliveryCode: settings.deliveryCode,
    stagesMemory: settings.stagesMemory,
    coordinatorRole: settings.coordinatorRole,
    coordinatorBranch: settings.coordinatorBranch,
    baseBranch: settings.baseBranch,
    workerRoles: settings.workerRoles,
    managerContext,
    channels: settings.channels,
    forgeBrowsable: settings.forgeBrowsable,
    userHandle: settings.userHandle,
  };
}

export function agentInput(spec: AgentSpec): AgentPromptInput {
  const { settings } = spec;
  return {
    ...contextBlocks(spec.fixture),
    memoryEnabled: settings.memoryEnabled,
    adapterType: settings.adapterType,
    workspaceMode: settings.workspaceMode,
    executionReadOnly: settings.executionReadOnly,
    slackDocuments: slackRule("standard", settings.slack),
    uncoverMode: settings.uncoverMode,
    outputStyle: settings.outputStyle,
    isValidator: settings.isValidator,
    role: settings.role,
    coordinatorRole: settings.coordinatorRole,
  };
}

// ---------------------------------------------------------------------------
// Sample values
// ---------------------------------------------------------------------------

/** Seeded `unc` memories visible to an audience, numbered as project creation seeds them. */
export function seededUncMemories(audience: AgentAudience): { seq: number; description: string }[] {
  const bit = visibilityBitForAudience(audience);
  return UNC_SEED_MEMORIES.flatMap((memory, index) =>
    (memory.visibility & bit) !== 0 ? [{ seq: index + 1, description: memory.description }] : [],
  );
}

export const PROJECT_SLUG = "scheduler";
const PROJECT_DESCRIPTION =
  "Job scheduler service: queues, retry budgets and the worker fleet that drains them.";

export const COORDINATOR_ROLE = { name: "Coordinator", description: "Plans and integrates" };
export const MANAGER_ROLE = { name: MANAGER_ROLE_NAME, description: "Manages the project" };
export const BACKEND_ROLE = { name: "Backend", description: "Implements server changes" };
export const REVIEWER_ROLE = { name: "Reviewer", description: "Reviews changes" };

/** Project creation seeds the reserved `unc` kind; kinds are listed by name. */
const UNC_KIND = { name: UNC_KIND_NAME, description: UNC_KIND_DESCRIPTION };

const KINDS = [
  { name: "arch", description: "Component boundaries and data flow" },
  { name: "convention", description: "How code is written here" },
  UNC_KIND,
];

function project(audience: AgentAudience): FixtureProject {
  return {
    slug: PROJECT_SLUG,
    description: PROJECT_DESCRIPTION,
    kinds: KINDS,
    readOnlyMemories: [
      {
        seq: 12,
        description: "Retry budget",
        content: "Retries stop after five attempts; the budget resets on success.",
      },
    ],
    uncMemories: seededUncMemories(audience),
  };
}

export function projectFixture(audience: AgentAudience, rolePrompt: string): PromptFixture {
  return {
    readProjects: [project(audience)],
    linkedDescriptions: [],
    memoryLinkedProjects: [],
    rules: [
      {
        id: "01JRULE0000000000000000001",
        projectId: "project",
        projectSlug: PROJECT_SLUG,
        name: "targeted tests",
        content: "Run the targeted tests for the files you changed, not the full suite.",
        modelMatch: "",
        audienceMask: 0,
        enabled: true,
        position: 0,
      },
    ],
    roster: [
      {
        wireName: "coordinator",
        role: COORDINATOR_ROLE.name,
        description: COORDINATOR_ROLE.description,
      },
      { wireName: "backend", role: BACKEND_ROLE.name, description: BACKEND_ROLE.description },
      { wireName: "reviewer", role: REVIEWER_ROLE.name, description: REVIEWER_ROLE.description },
    ],
    directory: {
      entries: [
        {
          userId: "user",
          handle: "user_joe",
          title: "Maintainer",
          responsibility: "scheduler reliability",
          slackIds: ["U0123ABCD"],
        },
      ],
      truncated: false,
    },
    rolePrompt,
  };
}

/** The projected execution target: an advisory spawn in a linked project also reads its host. */
export function projectedFixture(fixture: PromptFixture, audience: AgentAudience): PromptFixture {
  return {
    ...fixture,
    readProjects: [
      {
        slug: "api",
        description: "Public HTTP API in front of the scheduler.",
        kinds: [{ name: "arch", description: "API surface and versioning" }, UNC_KIND],
        readOnlyMemories: [],
        uncMemories: seededUncMemories(audience),
      },
      ...fixture.readProjects,
    ],
  };
}

export function linkedDescriptionsFixture(fixture: PromptFixture): PromptFixture {
  return {
    ...fixture,
    linkedDescriptions: [
      { slug: "api", description: "Public HTTP API in front of the scheduler." },
      { slug: "web", description: null },
    ],
  };
}

/**
 * A freshly created project: no description, memory kinds of its own,
 * read-only memories, rules or people, and the spawned agent alone on its
 * task. Project creation seeds the `unc` kind and its memories, so those stay.
 */
export function bareFixture(fixture: PromptFixture, selfWireName: string): PromptFixture {
  return {
    readProjects: fixture.readProjects.map((p) => ({
      ...p,
      description: null,
      kinds: [UNC_KIND],
      readOnlyMemories: [],
    })),
    linkedDescriptions: [],
    memoryLinkedProjects: [],
    rules: [],
    roster: fixture.roster.filter((agent) => agent.wireName === selfWireName),
    directory: { entries: [], truncated: false },
    rolePrompt: fixture.rolePrompt,
  };
}

export const LINKED_MEMORY = [{ slug: "api" }];

export const ATTACHED_CHANNELS: ChannelDescription[] = [MANUAL_FORGE_CHANNEL];

const SLACK_INSTALLATION = "01JSLACKINSTALL0000000000";

/**
 * Slack threads attached to a Slack-origin task: the private origin thread
 * with its owner, a public side thread, and a row whose provider kind is not
 * registered, which reads as not postable.
 */
export const SLACK_CHANNELS: ChannelDescription[] = [
  describeChannel(
    {
      id: "22222222-2222-4222-8222-222222222222",
      provider: "slack",
      kind: "thread",
      coordinates: {
        installationId: SLACK_INSTALLATION,
        channel: "C0SCHEDULER",
        thread_ts: "1764590400.000100",
      },
      result: true,
      side: false,
      privacy: "private",
    },
    "Joe",
  ),
  describeChannel(
    {
      id: "33333333-3333-4333-8333-333333333333",
      provider: "slack",
      kind: "thread",
      coordinates: {
        installationId: SLACK_INSTALLATION,
        channel: "C0ONCALL",
        thread_ts: "1764594000.000200",
      },
      result: false,
      side: true,
      privacy: "public",
    },
    null,
  ),
  describeChannel(
    {
      id: "44444444-4444-4444-8444-444444444444",
      provider: "slack",
      kind: "huddle",
      coordinates: { installationId: SLACK_INSTALLATION, channel: "C0SCHEDULER" },
      result: false,
      side: false,
      privacy: "public",
    },
    null,
  ),
];

/** The one sample role prompt every catalogued role carries. */
export const ROLE_PROMPT = "Work on the scheduler service. Keep retries bounded and observable.";

export const DEFAULT_SETTINGS: SpawnSettings = {
  memoryEnabled: true,
  adapterType: "claude",
  workspaceMode: "git-writable",
  executionReadOnly: false,
  uncoverMode: "off",
  outputStyle: "default",
  slack: "none",
};

export const MANAGER_CONFIG: Pick<ManagerSpec, "roles" | "workflows" | "adapters"> = {
  roles: [
    {
      name: COORDINATOR_ROLE.name,
      description: COORDINATOR_ROLE.description,
      agent: { type: "claude", model: "opus" },
      systemPrompt: ROLE_PROMPT,
    },
    {
      name: BACKEND_ROLE.name,
      description: BACKEND_ROLE.description,
      agent: { type: "codex", model: "gpt-5.5" },
      systemPrompt: ROLE_PROMPT,
    },
  ],
  workflows: [
    { name: "Development", coordinator: COORDINATOR_ROLE.name, workers: [BACKEND_ROLE.name] },
  ],
  adapters: [
    { id: "claude", models: [{ id: "opus" }, { id: "sonnet" }] },
    { id: "codex", models: [{ id: "gpt-5.5" }] },
  ],
};

export function managerSpec(): ManagerSpec {
  return {
    memoryEnabled: true,
    projectSlug: PROJECT_SLUG,
    projectDescription: PROJECT_DESCRIPTION,
    linkedRepos: [],
    ...MANAGER_CONFIG,
    kinds: KINDS,
    memoryLinkedProjects: [],
    uncMemories: seededUncMemories("manager"),
  };
}

export const LINKED_REPOS: LinkedRepoWorkspace[] = [
  {
    dirName: "api",
    repoUrl: "https://github.com/example/api",
    defaultBranch: "main",
    authScheme: null,
  },
];
