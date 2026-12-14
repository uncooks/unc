/**
 * Catalogued prompt archetypes: a baseline spawn each, and variants that each
 * change one condition. Every case is composed by the production composers
 * from fixture rows, so the catalogue shows real bytes.
 */
import {
  agentPromptParts,
  agentTemplateVars,
  COLLAB_SYSTEM_PROMPT,
  COORDINATOR_SYSTEM_PROMPT,
  coordinatorPromptParts,
  coordinatorTemplateVars,
  GOALIE_SYSTEM_PROMPT,
  VALIDATOR_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT,
  type TemplateVars,
  type WorkspaceMode,
} from "@/server/engine/lifecycle";
import type { AgentAudience } from "@/lib/guardrails";
import { COORDINATOR_WIRE_NAME } from "@/lib/task-status-agent";
import { MANAGER_SYSTEM_PROMPT, managerPromptParts } from "@/server/engine/manager";
import { joinPromptParts, type PromptPart } from "@/server/engine/prompt-parts";
import { ARCHETYPE_CONDITIONS, type ArchetypeId, type ConditionId } from "./conditions";
import {
  agentInput,
  ATTACHED_CHANNELS,
  BACKEND_ROLE,
  bareFixture,
  coordinatorInput,
  COORDINATOR_ROLE,
  DEFAULT_SETTINGS,
  LINKED_MEMORY,
  LINKED_REPOS,
  linkedDescriptionsFixture,
  MANAGER_ROLE,
  managerInput,
  managerSpec,
  projectedFixture,
  projectFixture,
  REVIEWER_ROLE,
  ROLE_PROMPT,
  SLACK_CHANNELS,
  type AgentSpec,
  type CoordinatorSpec,
  type PromptFixture,
  type SpawnSettings,
} from "./fixtures";
import { AGENT_PARTS, COORDINATOR_PARTS, MANAGER_PARTS, type PartInfo } from "./parts";

export interface CatalogueTemplate {
  /** Path under `app/src/`. */
  file: string;
  text: string;
}

export interface CatalogueCase {
  label: string;
  when: string;
  claims: readonly ConditionId[];
  parts: readonly PromptPart[];
  /** The manager context's own parts, joined into the `managerContext` part. */
  nested: readonly PromptPart[] | null;
  /** Raw placeholder values the composer substituted into the template. */
  vars: TemplateVars;
}

export interface CatalogueArchetype {
  id: ArchetypeId;
  title: string;
  what: string;
  /** The archetype's own template first; the manager launch then renders `coordinator.md`. */
  templates: readonly CatalogueTemplate[];
  composer: string;
  selectedWhen: string;
  partInfo: Readonly<Record<string, PartInfo>>;
  nestedPartInfo: Readonly<Record<string, PartInfo>> | null;
  conditions: readonly ConditionId[];
  baseline: CatalogueCase;
  variants: readonly CatalogueCase[];
}

interface Variant<Spec> {
  label: string;
  when: string;
  claims: readonly ConditionId[];
  apply: (spec: Spec) => Spec;
}

type Composed = Pick<CatalogueCase, "parts" | "nested" | "vars">;

function cases<Spec>(
  compose: (spec: Spec) => Composed,
  baseline: { spec: Spec; claims: readonly ConditionId[] },
  variants: readonly Variant<Spec>[],
): Pick<CatalogueArchetype, "baseline" | "variants"> {
  return {
    baseline: {
      label: "Default",
      when: "",
      claims: baseline.claims,
      ...compose(baseline.spec),
    },
    variants: variants.map((variant) => ({
      label: variant.label,
      when: variant.when,
      claims: variant.claims,
      ...compose(variant.apply(baseline.spec)),
    })),
  };
}

const TEMPLATES = {
  coordinator: { file: "server/engine/prompts/coordinator.md", text: COORDINATOR_SYSTEM_PROMPT },
  goalie: { file: "server/engine/prompts/goalie.md", text: GOALIE_SYSTEM_PROMPT },
  collab: { file: "server/engine/prompts/collab.md", text: COLLAB_SYSTEM_PROMPT },
  worker: { file: "server/engine/prompts/worker.md", text: WORKER_SYSTEM_PROMPT },
  validator: { file: "server/engine/prompts/validator.md", text: VALIDATOR_SYSTEM_PROMPT },
  manager: { file: "server/engine/prompts/manager.md", text: MANAGER_SYSTEM_PROMPT },
} as const satisfies Record<string, CatalogueTemplate>;

function composeCoordinator(spec: CoordinatorSpec): Composed {
  const { manager } = spec.settings;
  const nested = manager ? managerPromptParts(managerInput(manager)) : null;
  const input = coordinatorInput(spec, nested ? joinPromptParts(nested) : "");
  return {
    parts: coordinatorPromptParts(input),
    nested,
    vars: coordinatorTemplateVars(input),
  };
}

function composeAgent(spec: AgentSpec): Composed {
  const input = agentInput(spec);
  return {
    parts: agentPromptParts(input),
    nested: null,
    vars: agentTemplateVars(input),
  };
}

// ---------------------------------------------------------------------------
// Variant helpers
// ---------------------------------------------------------------------------

function set<Spec extends { settings: object }>(patch: Partial<Spec["settings"]>) {
  return (spec: Spec): Spec => ({ ...spec, settings: { ...spec.settings, ...patch } });
}

/** The coordinator alone on its task at spawn: no colleagues block. */
function aloneVariant<Spec extends { fixture: PromptFixture }>(): Variant<Spec> {
  return {
    label: "No colleagues at spawn",
    when: "No agent other than the coordinator is on the task when it spawns.",
    claims: ["roster.alone"],
    apply: (spec) => ({
      ...spec,
      fixture: {
        ...spec.fixture,
        roster: spec.fixture.roster.filter((agent) => agent.wireName === COORDINATOR_WIRE_NAME),
      },
    }),
  };
}

/** Own memory off, plus the requested states with a memory-enabled linked project. */
function memoryVariants<
  Spec extends {
    settings: { memoryEnabled: boolean };
    fixture: { memoryLinkedProjects: { slug: string }[] };
  },
>(linked: readonly ("off" | "on")[]): Variant<Spec>[] {
  const memory =
    (enabled: boolean, linkedProjects: { slug: string }[]) =>
    (spec: Spec): Spec => ({
      ...spec,
      fixture: { ...spec.fixture, memoryLinkedProjects: linkedProjects },
      settings: { ...spec.settings, memoryEnabled: enabled },
    });
  const linkedVariants: Record<"off" | "on", Variant<Spec>> = {
    off: {
      label: "Own memory off, linked memory on",
      when: "The project's memory is off, a linked project's memory is on.",
      claims: ["memory.off-linked"],
      apply: memory(false, LINKED_MEMORY),
    },
    on: {
      label: "Own memory on, linked memory on",
      when: "Both this project's and a linked project's memory are on.",
      claims: ["memory.on-linked"],
      apply: memory(true, LINKED_MEMORY),
    },
  };
  return [
    {
      label: "Own memory off",
      when: "The project's memory is off and no linked project has memory on.",
      claims: ["memory.off"],
      apply: memory(false, []),
    },
    ...linked.map((state) => linkedVariants[state]),
  ];
}

/**
 * A role scoped to a linked project always executes read-only there: in a
 * detached checkout when the project has a repository, else in a scratch
 * directory. It reads the linked project alongside its host.
 */
function scopedVariants<
  Spec extends {
    settings: Pick<SpawnSettings, "workspaceMode" | "executionReadOnly">;
    fixture: PromptFixture;
  },
>(audience: AgentAudience): Variant<Spec>[] {
  const scoped =
    (workspaceMode: WorkspaceMode) =>
    (spec: Spec): Spec => ({
      ...spec,
      fixture: projectedFixture(spec.fixture, audience),
      settings: { ...spec.settings, workspaceMode, executionReadOnly: true },
    });
  return [
    {
      label: "Scoped to a linked repository",
      when: "The role is scoped to a linked project with a repository: it executes in a read-only checkout of that project and reads it alongside its host.",
      claims: ["project.projected"],
      apply: scoped("git-readonly"),
    },
    {
      label: "Scoped to a linked project without a repository",
      when: "The role is scoped to a linked project without a repository: it executes read-only in a scratch directory and reads the project alongside its host.",
      claims: ["project.projected-scratch"],
      apply: scoped("scratch"),
    },
  ];
}

// ---------------------------------------------------------------------------
// Archetypes
// ---------------------------------------------------------------------------

function coordinatorSpec(
  taskKind: string,
  rolePrompt: string,
  audience: AgentAudience,
): CoordinatorSpec {
  return {
    fixture: projectFixture(audience, rolePrompt),
    settings: {
      ...DEFAULT_SETTINGS,
      taskKind,
      startsDirect: false,
      delegationStyle: "focused",
      deliveryCode: "required",
      stagesMemory: true,
      coordinatorRole: COORDINATOR_ROLE,
      workerRoles: [BACKEND_ROLE],
      channels: [],
      forgeBrowsable: false,
      userHandle: "user_joe",
      coordinatorBranch: "unc/retry-budget-412/coordinator",
      baseBranch: "main",
      manager: null,
    },
  };
}

type C = CoordinatorSpec;
type A = AgentSpec;

const fixtureWith =
  (change: (spec: C) => C["fixture"]) =>
  (spec: C): C => ({ ...spec, fixture: change(spec) });

function coordinatorArchetype(): CatalogueArchetype {
  return {
    id: "coordinator",
    title: "Coordinator",
    what: "System prompt of a standard task's coordinator: plans, delegates or works solo, integrates and submits the Result.",
    templates: [TEMPLATES.coordinator],
    composer: "coordinatorPromptParts",
    selectedWhen: "the task is neither a goal, a collab nor a manager task",
    partInfo: COORDINATOR_PARTS,
    nestedPartInfo: null,
    conditions: ARCHETYPE_CONDITIONS.coordinator,
    ...cases<C>(
      composeCoordinator,
      {
        spec: coordinatorSpec("regular", ROLE_PROMPT, "coordinator"),
        claims: [
          "start.plan",
          "result.code",
          "delegation.focused",
          "memory.on",
          "workspace.writable",
          "adapter.claude",
          "style.default",
          "uncover.off",
          "slack.none",
          "channels.none",
          "project.configured",
          "roster.colleagues",
        ],
      },
      [
        aloneVariant<C>(),
        {
          label: "Direct start",
          when: "The task starts in execution, without a plan step.",
          claims: ["start.direct"],
          apply: set<C>({ startsDirect: true }),
        },
        {
          label: "Result without code",
          when: "The task's Result delivers no code, so it runs in a scratch workspace.",
          claims: ["result.other"],
          apply: set<C>({ deliveryCode: "not_required", workspaceMode: "scratch" }),
        },
        {
          label: "Fan-out workflow",
          when: "The workflow's delegation style is fan-out.",
          claims: ["delegation.fan-out"],
          apply: set<C>({ delegationStyle: "fan_out" }),
        },
        ...memoryVariants<C>(["off", "on"]),
        {
          label: "Read-only advisory checkout",
          when: "The coordinator runs in a detached read-only checkout.",
          claims: ["workspace.readonly"],
          apply: set<C>({ workspaceMode: "git-readonly", executionReadOnly: true }),
        },
        {
          label: "Scratch workspace",
          when: "The project has no repository.",
          claims: ["workspace.scratch"],
          apply: set<C>({ workspaceMode: "scratch" }),
        },
        {
          label: "Codex adapter",
          when: "The coordinator runs on Codex.",
          claims: ["adapter.codex"],
          apply: set<C>({ adapterType: "codex" }),
        },
        {
          label: "OpenCode adapter",
          when: "The coordinator runs on OpenCode.",
          claims: ["adapter.opencode"],
          apply: set<C>({ adapterType: "opencode" }),
        },
        {
          label: "Concise output style",
          when: "The coordinator's harness output style is Concise.",
          claims: ["style.concise"],
          apply: set<C>({ outputStyle: "concise" }),
        },
        {
          label: "Explanatory output style",
          when: "The coordinator's harness output style is Explanatory.",
          claims: ["style.explanatory"],
          apply: set<C>({ outputStyle: "explanatory" }),
        },
        {
          label: "uncover read",
          when: "The task may search uncover but not post.",
          claims: ["uncover.read"],
          apply: set<C>({ uncoverMode: "read" }),
        },
        {
          label: "uncover full",
          when: "The task may search and post to uncover.",
          claims: ["uncover.full"],
          apply: set<C>({ uncoverMode: "full" }),
        },
        {
          label: "From Slack, Result optional",
          when: "The task came from a Slack conversation and its Result is optional.",
          claims: ["slack.optional"],
          apply: set<C>({ slack: "optional" }),
        },
        {
          label: "From Slack, Result required",
          when: "The task came from a Slack conversation and its Result is required.",
          claims: ["slack.required"],
          apply: set<C>({ slack: "required" }),
        },
        {
          label: "Attached forge issue",
          when: "A forge issue is attached and the project is connected to the forge.",
          claims: ["channels.attached"],
          apply: set<C>({ channels: ATTACHED_CHANNELS, forgeBrowsable: true }),
        },
        {
          label: "Attached Slack threads",
          when: "The project has no forge connection; attached are the private origin thread with its owner, a public side thread, and a row whose provider kind is not registered.",
          claims: ["channels.slack"],
          apply: set<C>({ channels: SLACK_CHANNELS }),
        },
        {
          label: "Forge connected, no channels",
          when: "The project is connected to a forge and nothing is attached.",
          claims: ["channels.forge"],
          apply: set<C>({ forgeBrowsable: true }),
        },
        ...scopedVariants<C>("coordinator"),
        {
          label: "Linked project descriptions",
          when: "Linked projects exist; those with a description are listed.",
          claims: ["project.linked"],
          apply: fixtureWith((spec) => linkedDescriptionsFixture(spec.fixture)),
        },
        {
          label: "Unconfigured project",
          when: "A freshly created project: no description, memory kinds, read-only memories, rules, people or task creator handle, and the coordinator alone on its task.",
          claims: ["project.bare"],
          apply: (spec) => ({
            fixture: bareFixture(spec.fixture, "coordinator"),
            settings: { ...spec.settings, userHandle: null },
          }),
        },
      ],
    ),
  };
}

function goalieArchetype(): CatalogueArchetype {
  return {
    id: "goalie",
    title: "Goalie",
    what: "System prompt of a goal's coordinator: breaks the goal into child tasks and drives them to the target.",
    templates: [TEMPLATES.goalie],
    composer: "coordinatorPromptParts",
    selectedWhen: "the task is a goal",
    partInfo: COORDINATOR_PARTS,
    nestedPartInfo: null,
    conditions: ARCHETYPE_CONDITIONS.goalie,
    ...cases<C>(
      composeCoordinator,
      {
        spec: coordinatorSpec("goal", ROLE_PROMPT, "goalie"),
        claims: ["memory.on", "stages.on", "roster.colleagues"],
      },
      [
        aloneVariant<C>(),
        ...memoryVariants<C>([]),
        {
          label: "Memory changes written directly",
          when: "The goal does not stage child memory changes.",
          claims: ["stages.off"],
          apply: set<C>({ stagesMemory: false }),
        },
      ],
    ),
  };
}

function collabArchetype(): CatalogueArchetype {
  return {
    id: "collab",
    title: "Collab coordinator",
    what: "System prompt of a collab's coordinator: a conversation for answers, analysis and decisions that hands implementation to child tasks.",
    templates: [TEMPLATES.collab],
    composer: "coordinatorPromptParts",
    selectedWhen: "the task is a collab",
    partInfo: COORDINATOR_PARTS,
    nestedPartInfo: null,
    conditions: ARCHETYPE_CONDITIONS.collab,
    ...cases<C>(
      composeCoordinator,
      {
        spec: set<C>({ startsDirect: true })(coordinatorSpec("collab", ROLE_PROMPT, "collab")),
        claims: ["start.direct", "memory.on", "workspace.writable", "colleagues.roles"],
      },
      [
        {
          label: "Plan start",
          when: "The collab requires plan approval, so it starts with a plan.",
          claims: ["start.plan"],
          apply: set<C>({ startsDirect: false }),
        },
        ...memoryVariants<C>([]),
        {
          label: "Scratch workspace",
          when: "The project has no repository.",
          claims: ["workspace.scratch"],
          apply: set<C>({ workspaceMode: "scratch" }),
        },
        {
          label: "No worker roles",
          when: "The collab's workflow has no worker roles.",
          claims: ["colleagues.none"],
          apply: set<C>({ workerRoles: [] }),
        },
      ],
    ),
  };
}

function agentSpec(isValidator: boolean): AgentSpec {
  const audience = isValidator ? "validator" : "worker";
  return {
    fixture: projectFixture(audience, ROLE_PROMPT),
    settings: {
      ...DEFAULT_SETTINGS,
      isValidator,
      role: isValidator ? REVIEWER_ROLE : BACKEND_ROLE,
      coordinatorRole: COORDINATOR_ROLE,
    },
  };
}

function workerArchetype(): CatalogueArchetype {
  return {
    id: "worker",
    title: "Worker",
    what: "System prompt of a worker: executes assignments from the coordinator within its role.",
    templates: [TEMPLATES.worker],
    composer: "agentPromptParts",
    selectedWhen: "the agent's role is not a validator role",
    partInfo: AGENT_PARTS,
    nestedPartInfo: null,
    conditions: ARCHETYPE_CONDITIONS.worker,
    ...cases<A>(
      composeAgent,
      {
        spec: agentSpec(false),
        claims: [
          "memory.on",
          "workspace.writable",
          "adapter.claude",
          "style.default",
          "uncover.off",
          "slack.none",
          "project.configured",
          "role.prompt",
        ],
      },
      [
        ...memoryVariants<A>(["off"]),
        {
          label: "Read-only advisory checkout",
          when: "The worker runs in a detached read-only checkout.",
          claims: ["workspace.readonly"],
          apply: set<A>({ workspaceMode: "git-readonly", executionReadOnly: true }),
        },
        {
          label: "Scratch workspace",
          when: "The project has no repository, or the task delivers no code.",
          claims: ["workspace.scratch"],
          apply: set<A>({ workspaceMode: "scratch" }),
        },
        {
          label: "Codex adapter",
          when: "The worker runs on Codex.",
          claims: ["adapter.codex"],
          apply: set<A>({ adapterType: "codex" }),
        },
        {
          label: "OpenCode adapter",
          when: "The worker runs on OpenCode.",
          claims: ["adapter.opencode"],
          apply: set<A>({ adapterType: "opencode" }),
        },
        {
          label: "Concise output style",
          when: "The worker's harness output style is Concise.",
          claims: ["style.concise"],
          apply: set<A>({ outputStyle: "concise" }),
        },
        {
          label: "Explanatory output style",
          when: "The worker's harness output style is Explanatory.",
          claims: ["style.explanatory"],
          apply: set<A>({ outputStyle: "explanatory" }),
        },
        {
          label: "uncover read",
          when: "The task may search uncover but not post.",
          claims: ["uncover.read"],
          apply: set<A>({ uncoverMode: "read" }),
        },
        {
          label: "uncover full",
          when: "The task may search and post to uncover.",
          claims: ["uncover.full"],
          apply: set<A>({ uncoverMode: "full" }),
        },
        {
          label: "From Slack, Result optional",
          when: "The task came from a Slack conversation and its Result is optional.",
          claims: ["slack.optional"],
          apply: set<A>({ slack: "optional" }),
        },
        {
          label: "From Slack, Result required",
          when: "The task came from a Slack conversation and its Result is required.",
          claims: ["slack.required"],
          apply: set<A>({ slack: "required" }),
        },
        ...scopedVariants<A>("worker"),
        {
          label: "Unconfigured project",
          when: "A freshly created project: no description, memory kinds, read-only memories, rules or people, and the worker alone on its task.",
          claims: ["project.bare"],
          apply: (spec) => ({ ...spec, fixture: bareFixture(spec.fixture, "backend") }),
        },
        {
          label: "Empty role prompt",
          when: "The worker's role has no prompt.",
          claims: ["role.empty"],
          apply: (spec) => ({ ...spec, fixture: { ...spec.fixture, rolePrompt: "" } }),
        },
      ],
    ),
  };
}

function validatorArchetype(): CatalogueArchetype {
  return {
    id: "validator",
    title: "Validator",
    what: "System prompt of a validator: reviews plans and Results in validation passes and reports findings.",
    templates: [TEMPLATES.validator],
    composer: "agentPromptParts",
    selectedWhen: "the agent's role is a validator role",
    partInfo: AGENT_PARTS,
    nestedPartInfo: null,
    conditions: ARCHETYPE_CONDITIONS.validator,
    ...cases<A>(composeAgent, { spec: agentSpec(true), claims: ["memory.on", "uncover.off"] }, [
      ...memoryVariants<A>([]),
      {
        label: "uncover read",
        when: "uncover is on for the task; a validator never posts.",
        claims: ["uncover.read"],
        apply: set<A>({ uncoverMode: "read" }),
      },
    ]),
  };
}

function managerArchetype(): CatalogueArchetype {
  // A new project's Manager role has no prompt additions.
  const base = coordinatorSpec("manager", "", "manager");
  const manager = managerSpec();
  const spec: C = {
    // A manager task has no workflow workers: the roster is the coordinator alone.
    fixture: {
      ...base.fixture,
      roster: [
        {
          wireName: COORDINATOR_WIRE_NAME,
          role: MANAGER_ROLE.name,
          description: MANAGER_ROLE.description,
        },
      ],
    },
    settings: {
      ...base.settings,
      startsDirect: true,
      deliveryCode: "not_required",
      workspaceMode: "scratch",
      coordinatorRole: MANAGER_ROLE,
      workerRoles: [],
      manager,
    },
  };
  const withManager =
    (
      change: (
        m: NonNullable<C["settings"]["manager"]>,
      ) => Partial<NonNullable<C["settings"]["manager"]>>,
    ) =>
    (s: C): C => {
      const current = s.settings.manager ?? manager;
      return { ...s, settings: { ...s.settings, manager: { ...current, ...change(current) } } };
    };
  const memory =
    (enabled: boolean, linked: boolean) =>
    (s: C): C =>
      withManager(() => ({
        memoryEnabled: enabled,
        memoryLinkedProjects: linked ? LINKED_MEMORY : [],
      }))({
        fixture: { ...s.fixture, memoryLinkedProjects: linked ? LINKED_MEMORY : [] },
        settings: { ...s.settings, memoryEnabled: enabled },
      });
  return {
    id: "manager",
    title: "Manager launch",
    what: "System prompt of a coordinator with manager authority: the manager context (project configuration surface) followed by the coordinator prompt for its task.",
    templates: [TEMPLATES.manager, TEMPLATES.coordinator],
    composer: "managerPromptParts inside coordinatorPromptParts",
    selectedWhen: "a non-validator coordinator runs a workflow-backed Manager task",
    partInfo: COORDINATOR_PARTS,
    nestedPartInfo: MANAGER_PARTS,
    conditions: ARCHETYPE_CONDITIONS.manager,
    ...cases<C>(
      composeCoordinator,
      {
        spec,
        claims: [
          "manager.structural-task",
          "role.empty",
          "memory.on",
          "manager.no-linked-repos",
          "manager.configured",
        ],
      },
      [
        {
          label: "Own memory off",
          when: "The project's memory is off and no linked project has memory on.",
          claims: ["memory.off"],
          apply: memory(false, false),
        },
        {
          label: "Own memory off, linked memory on",
          when: "The project's memory is off, a linked project's memory is on.",
          claims: ["memory.off-linked"],
          apply: memory(false, true),
        },
        {
          label: "Own memory on, linked memory on",
          when: "Both this project's and a linked project's memory are on.",
          claims: ["memory.on-linked"],
          apply: memory(true, true),
        },
        {
          label: "Linked repository checkouts",
          when: "Linked projects' repositories are checked out read-only in the scratch workspace.",
          claims: ["manager.linked-repos"],
          apply: withManager(() => ({ linkedRepos: LINKED_REPOS })),
        },
        {
          label: "No roles, workflows or runtimes",
          when: "The project has no other roles or workflows and the account has no runtime catalogs.",
          claims: ["manager.bare"],
          apply: withManager(() => ({ roles: [], workflows: [], adapters: [] })),
        },
        {
          label: "Manager prompt additions",
          when: "The Manager role has prompt additions, or the manager task's coordinator holds another role with a prompt.",
          claims: ["role.prompt"],
          apply: fixtureWith((s) => ({ ...s.fixture, rolePrompt: ROLE_PROMPT })),
        },
      ],
    ),
  };
}

export function promptArchetypes(): CatalogueArchetype[] {
  return [
    coordinatorArchetype(),
    goalieArchetype(),
    collabArchetype(),
    workerArchetype(),
    validatorArchetype(),
    managerArchetype(),
  ];
}
