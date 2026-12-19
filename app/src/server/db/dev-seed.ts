import { seedManagerWorkflow } from "@/server/engine/manager-workflow";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedMemoryStageFixtures, seedMemoryApplicationFixture } from "./dev-seed/memory-stages";
import { seedIntegrationDeliveryShowcase } from "./dev-seed/integration-delivery";
import { raiseMemorySeqCounter } from "@/server/engine/memory/seq";
import { runtimeAuthorityGates } from "./schema";
import { gitTokenBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";

import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { LocalKbsBroker, brokerFor } from "@/server/kbs/key-broker";
import { assertMasterKeyAvailable } from "@/server/kbs/master-key";
import fs from "node:fs";
import path from "node:path";
import { DEV_USER_EMAIL, DEV_USER_PASSWORD } from "@/server/db/dev-credentials";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import type { AppDb } from "@/server/db/client";
import type { AgentState, EventSource, TaskKind } from "@/server/db/schema";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { RESERVED_DOCUMENT_KINDS } from "@/lib/document-markdown";
import {
  accounts,
  agentRules,
  agents,
  artifacts,
  documentKinds,
  members,
  memories,
  memoryKinds,
  plans,
  projectCommandGuardrails,
  projectSerials,
  projects,
  roles,
  runtimes,
  runtimeSignalReceiptRetention,
  taskStates,
  tasks,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { audienceMaskFromNames } from "@/lib/guardrails";
import { taskCreationPolicy } from "@/lib/task-policy";
import type {
  AgentConfig,
  EventPayloadJson,
  RuntimeAdapterEntry,
  TaskStatusChangeReason,
} from "@/server/db/json-types";
import { prepareArtifactBlob, type PreparedArtifactBlob } from "@/server/engine/artifact-file";
import { abandonBlob, lockPendingBlob, publishBlob } from "@/server/storage/blobs";
import { ARTIFACT_FIXTURES, COMMIT_ARTIFACT_FIXTURE } from "@/server/db/dev-seed/artifact-fixtures";
import { registerStubRuntimeSocket } from "@/server/runtime/connection";
import { MANAGER_DEFAULT_AGENT } from "@/server/engine/manager";
import { BRANCH_PREFIX } from "@/server/engine/paths";
import {
  UNC_KIND_DESCRIPTION,
  UNC_KIND_NAME,
  UNC_SEED_MEMORIES,
} from "@/server/engine/prompts/unc";
import { insertTaskEventRowsUnpublished, mintTaskEventId } from "@/server/engine/events";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  installTaskStateFixturePreset,
  taskStateFixturePresetForLegacyStatus,
} from "@/server/task-state/fixture-preset";
import { ensureTaskPlanCycleClaimTx, nextTaskPlanRevisionTx } from "@/server/engine/plan-serial";
import { installExactCurrentPlanSnapshotTx } from "@/server/task-state/plan-cycle";

/**
 * Dev login credentials (gated behind `DEV_SEED=1`; never seeded in prod/e2e/vitest).
 * Sign in at `/login` with these to skip onboarding. The email/password live in
 * the dependency-free `dev-credentials` module (so the login page can read them
 * without importing this heavy graph) and are re-exported here.
 */
export { DEV_USER_EMAIL, DEV_USER_PASSWORD };
export const DEV_USER_HANDLE = "dev";
export const DEV_ORG_SLUG = "dev-org";

/**
 * Fixed id for the seeded dev runtime so the DEV_SEED bootstrap can register a
 * stub open socket for it (see `seedDevDataIfEnabled`), making it read as
 * connected in the dev server without a live runtime process.
 */
export const DEV_RUNTIME_ID = "dev-runtime-0000000000000000000000";

/** Adapters + models the seeded dev runtime advertises to the composer/setup UI. */
const DEV_RUNTIME_ADAPTERS: readonly RuntimeAdapterEntry[] = [
  {
    id: "claude",
    name: "Claude Code",
    models: [{ id: "sonnet" }, { id: "opus" }, { id: "haiku" }],
  },
  { id: "codex", name: "Codex", models: [{ id: "gpt-5-codex" }, { id: "gpt-5" }] },
];

const CLAUDE_SONNET: AgentConfig = { type: "claude", model: "sonnet" };
const CLAUDE_OPUS: AgentConfig = { type: "claude", model: "opus" };
const CODEX_GPT5: AgentConfig = { type: "codex", model: "gpt-5-codex" };

/**
 * Two versions of a plan for the plan-approval seed task — the rejected first
 * draft and the resubmitted pending revision. Deliberately differ across
 * headings, paragraphs, list items, inline emphasis, and whole sections so the
 * markdown **Diff** view has a bit of everything to render.
 */
const PLAN_EXPORT_V1 = `# Plan — Add CSV export to the reports page

## Context

Users can view reports in the dashboard but cannot export them. We will add a **Download CSV** button to the reports toolbar.

## Approach

- Add a \`GET /api/reports/:id/export\` route that streams CSV.
- Add a **Download CSV** button to \`reports-toolbar.tsx\`.
- Format numbers with the existing \`formatCurrency\` helper.

## Risks

Large reports may time out; we cap export at 10k rows for now.
`;

const PLAN_EXPORT_V2 = `# Plan — Add CSV & JSON export to the reports page

## Context

Users can view reports in the dashboard but cannot export them. We will add a **Download** split-button to the reports toolbar supporting both CSV and JSON.

## Approach

- Add a \`GET /api/reports/:id/export\` route that streams the chosen format.
- Add a **Download** split-button to \`reports-toolbar.tsx\`.
- Format numbers with the existing \`formatCurrency\` helper.
- Stream rows in batches so large reports never buffer fully in memory.

## Testing

- Unit-test the CSV and JSON serializers.
- Add an e2e test that downloads a report and asserts the row count.
`;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** A single fixture event (relative form; see `task-timeline.json`). */
interface FixtureEvent {
  eventType: string;
  source: EventSource;
  agentRef: "coordinator" | null;
  offsetMs: number;
  payload: Record<string, JsonValue>;
}

/**
 * Load the sample event timeline from `dev-seed/task-timeline.json` via `fs`
 * (cwd is `app/`) rather than a TS import — the tsconfig `include` globs don't
 * cover `.json`, and this only runs in dev (DEV_SEED) / standalone db:seed.
 */
let timelineCache: FixtureEvent[] | null = null;
function getTimeline(): FixtureEvent[] {
  if (!timelineCache) {
    const file = path.join(process.cwd(), "src", "server", "db", "dev-seed", "task-timeline.json");
    timelineCache = JSON.parse(fs.readFileSync(file, "utf8")) as FixtureEvent[];
  }
  return timelineCache;
}

type TimelineMode =
  | "completed"
  | "running"
  | "failed"
  | "nudgeLoopFailed"
  | "created"
  | "planPending";

/** The plan id baked into the committed fixture timeline (submit_plan tool call
 *  + UserApprovePlan). Rewritten to the seeded plan row for plan-pending tasks
 *  so the transcript's plan link resolves. */
const FIXTURE_PLAN_ID = "01J00000000000000000000001";

/** Slice/extend the sample fixture timeline to match a task's terminal status. */
function buildTimeline(mode: TimelineMode): FixtureEvent[] {
  const all = getTimeline();
  if (mode === "created") {
    // Just the task-creation event; no agent has spawned yet.
    return all.filter((e) => e.eventType === "UserCreateTask").slice(0, 1);
  }
  if (mode === "completed") {
    // Full lifecycle (ends with checks → PR merged → agent exited).
    return all;
  }
  if (mode === "planPending") {
    // Slice through the `idle` state that immediately follows the `submit_plan`
    // tool call — the coordinator is blocked awaiting plan approval. Ending on
    // `idle` (not `working`) is what lets the plan panel expand in the UI.
    const submitIdx = all.findIndex(
      (e) => e.eventType === "McpToolCall" && e.payload.tool === "submit_plan",
    );
    if (submitIdx === -1) return all;
    let idleIdx = -1;
    for (let i = submitIdx + 1; i < all.length; i++) {
      const e = all[i];
      if (e?.eventType !== "AgentStateChanged") continue;
      const state = e.payload.state as { newState?: string } | undefined;
      if (state?.newState === "idle") {
        idleIdx = i;
        break;
      }
    }
    return all.slice(0, (idleIdx === -1 ? submitIdx : idleIdx) + 1);
  }

  // running / failed: take a head slice up to (but not including) the first
  // CommitDetected, then append a synthetic terminal state.
  const commitIdx = all.findIndex((e) => e.eventType === "CommitDetected");
  const head = all.slice(0, commitIdx === -1 ? Math.floor(all.length / 2) : commitIdx);
  const last = head.at(-1);
  const lastOffset = last ? last.offsetMs : 0;

  if (mode === "running") {
    return [
      ...head,
      {
        eventType: "AgentStateChanged",
        source: "runtime",
        agentRef: "coordinator",
        offsetMs: lastOffset + 1000,
        payload: {
          type: "AgentStateChanged",
          agentId: "__AGENT__",
          state: { newState: "working" },
        },
      },
    ];
  }
  if (mode === "nudgeLoopFailed") {
    return [
      ...head,
      {
        eventType: "AgentStateChanged",
        source: "system",
        agentRef: "coordinator",
        offsetMs: lastOffset + 1000,
        payload: {
          type: "AgentStateChanged",
          agentId: "__AGENT__",
          state: { newState: "errored", errorType: "nudge_loop" },
        },
      },
      {
        // The breaker sends StopAgent, so this clean/stopped runtime exit is
        // intentionally silent; the synthetic state row above is the cause.
        eventType: "AgentExited",
        source: "runtime",
        agentRef: "coordinator",
        offsetMs: lastOffset + 2000,
        payload: {
          type: "AgentExited",
          agentId: "__AGENT__",
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        },
      },
      {
        eventType: "UserUpdateTaskStatus",
        source: "system",
        agentRef: null,
        offsetMs: lastOffset + 3000,
        payload: {
          type: "UserUpdateTaskStatus",
          userId: "",
          from: "running",
          to: "failed",
        },
      },
    ];
  }
  // failed
  return [
    ...head,
    {
      eventType: "AgentStateChanged",
      source: "runtime",
      agentRef: "coordinator",
      offsetMs: lastOffset + 1000,
      payload: {
        type: "AgentStateChanged",
        agentId: "__AGENT__",
        state: { newState: "errored", errorType: "context_length_exceeded" },
      },
    },
    {
      eventType: "AgentExited",
      source: "runtime",
      agentRef: "coordinator",
      offsetMs: lastOffset + 2000,
      payload: {
        type: "AgentExited",
        agentId: "__AGENT__",
        exitCode: 1,
        signal: null,
        exitReason: "error",
      },
    },
    {
      // Signal death: exitCode is ALWAYS null here and the signal name is the only evidence.
      // This is the sole seeded case that exercises the `sig ?` branch in
      // chat-transcript-events, which had no non-null input at all until the PTY supervisor
      // stopped hardcoding `signal: null` (see runtime/src/engine/exit_status.rs).
      eventType: "AgentExited",
      source: "runtime",
      agentRef: "coordinator",
      offsetMs: lastOffset + 3000,
      payload: {
        type: "AgentExited",
        agentId: "__AGENT__",
        exitCode: null,
        signal: "SIGKILL",
        exitReason: "error",
      },
    },
  ];
}

interface RewriteCtx {
  agentWireId: string | null;
  userId: string;
  /** Real task DB id → replaces the fixture `entityRef.taskDbId`. */
  taskDbId: string;
  /** Real seeded plan id → replaces the fixture `planId` (plan-pending only). */
  planId: string | null;
}

/** Deep-rewrite the templated `__AGENT__` agentId, `userId`, and (for plan-pending
 *  tasks) the fixture `planId` / `taskDbId` to the seeded task's real ids. */
function rewritePayload(value: JsonValue, ctx: RewriteCtx): JsonValue {
  if (Array.isArray(value)) {
    return value.map((v) => rewritePayload(v, ctx));
  }
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "agentId" && v === "__AGENT__") {
        out[k] = ctx.agentWireId ?? "__AGENT__";
      } else if (k === "userId" && typeof v === "string") {
        out[k] = ctx.userId;
      } else if (k === "planId" && v === FIXTURE_PLAN_ID && ctx.planId) {
        out[k] = ctx.planId;
      } else if (k === "taskDbId" && typeof v === "string") {
        out[k] = ctx.taskDbId;
      } else {
        out[k] = rewritePayload(v, ctx);
      }
    }
    return out;
  }
  return value;
}

/** Insert an event timeline for a task, remapped onto its real agent + user ids. */
async function seedTimeline(
  db: AppDb,
  opts: {
    taskId: string;
    coordinatorAgentId: number | null;
    userId: string;
    baseAt: Date;
    mode: TimelineMode;
    /** Seeded pending-plan id to substitute for the fixture plan id (plan-pending). */
    pendingPlanId?: string | null;
  },
): Promise<number> {
  const timeline = buildTimeline(opts.mode);
  if (timeline.length === 0) return 0;
  const agentWireId = opts.coordinatorAgentId != null ? String(opts.coordinatorAgentId) : null;
  const ctx: RewriteCtx = {
    agentWireId,
    userId: opts.userId,
    taskDbId: opts.taskId,
    planId: opts.pendingPlanId ?? null,
  };

  const rows = timeline.map((e) => ({
    id: mintTaskEventId(),
    taskId: opts.taskId,
    agentId: e.agentRef === "coordinator" ? opts.coordinatorAgentId : null,
    eventType: e.eventType,
    source: e.source,
    payload: rewritePayload(e.payload, ctx) as EventPayloadJson,
    createdAt: new Date(opts.baseAt.getTime() + e.offsetMs),
  }));
  await insertTaskEventRowsUnpublished(db, rows);
  return Math.max(...timeline.map((event) => event.offsetMs));
}

/**
 * Seed a spread of `present_file` artifacts (wide/tall/square images, narrow and
 * very wide html snippets, plain files) plus a commit with realistic diffs for
 * one task. Stores each file fixture through the configured backend and
 * inserts both the `artifacts` row (for the right-sidebar list) and an
 * `ArtifactCreated` event (for the chat
 * transcript), mirroring the runtime AgentArtifact handler.
 */
async function seedTaskArtifacts(
  db: AppDb,
  opts: { taskId: string; agentId: number; baseAt: Date },
): Promise<void> {
  const prepared: PreparedArtifactBlob[] = [];
  const artifactRows: (typeof artifacts.$inferInsert)[] = [];
  const eventRows = [];
  try {
    for (let i = 0; i < ARTIFACT_FIXTURES.length; i++) {
      const fx = ARTIFACT_FIXTURES[i];
      if (!fx) continue;
      const id = ulid();
      const blob = await prepareArtifactBlob(db, {
        type: fx.type,
        filename: fx.filename,
        mimeType: fx.mimeType,
        bytes: Buffer.from(fx.content, "utf8"),
      });
      prepared.push(blob);
      const seq = i + 1;
      const createdAt = new Date(opts.baseAt.getTime() + (10 + i) * 60_000);
      artifactRows.push({
        id,
        taskId: opts.taskId,
        agentId: opts.agentId,
        type: fx.type,
        title: fx.title,
        seq,
        blobId: blob.blobId,
        refData: { filename: fx.filename, mimeType: fx.mimeType },
        createdAt,
      });
      eventRows.push({
        id: mintTaskEventId(),
        taskId: opts.taskId,
        agentId: opts.agentId,
        eventType: "ArtifactCreated",
        source: "system" as EventSource,
        payload: {
          type: "ArtifactCreated",
          artifactType: fx.type,
          title: fx.title,
          artifactId: id,
          artifactSeq: seq,
        } as EventPayloadJson,
        createdAt,
      });
    }
    const commitId = ulid();
    const commitSeq = ARTIFACT_FIXTURES.length + 1;
    const commitCreatedAt = new Date(
      opts.baseAt.getTime() + (10 + ARTIFACT_FIXTURES.length) * 60_000,
    );
    artifactRows.push({
      id: commitId,
      taskId: opts.taskId,
      agentId: opts.agentId,
      type: "commit" as const,
      title: COMMIT_ARTIFACT_FIXTURE.message,
      seq: commitSeq,
      refData: COMMIT_ARTIFACT_FIXTURE,
      createdAt: commitCreatedAt,
    });
    eventRows.push({
      id: mintTaskEventId(),
      taskId: opts.taskId,
      agentId: opts.agentId,
      eventType: "ArtifactCreated",
      source: "system" as EventSource,
      payload: {
        type: "ArtifactCreated",
        artifactType: "commit",
        title: COMMIT_ARTIFACT_FIXTURE.message,
        subtitle: COMMIT_ARTIFACT_FIXTURE.branch,
        artifactId: commitId,
        artifactSeq: commitSeq,
      } as EventPayloadJson,
      createdAt: commitCreatedAt,
    });
    await db.transaction(async (tx) => {
      for (const blob of prepared) await lockPendingBlob(tx, blob.blobId);
      await tx.insert(artifacts).values(artifactRows);
      for (const blob of prepared) await publishBlob(tx, blob.blobId, blob.stored);
    });
    await insertTaskEventRowsUnpublished(db, eventRows);
  } finally {
    for (const blob of prepared) await abandonBlob(db, blob.blobId).catch(() => undefined);
  }
}

interface SeedProjectSpec {
  slug: string;
  repoUrl: string;
  extraKind: { name: string; description: string };
  extraMemories: { description: string; content: string }[];
}

interface SeededProject {
  id: string;
  coordinatorRoleId: string;
  workerRoleId: string;
  /** Directory the runtime would name this project's bare clone/worktrees after. */
  repoDirName: string;
}

/**
 * The directory name the runtime derives from a repo URL for its bare clone and
 * worktree bucket (`repo::normalize_repo_name`): strip scheme/userinfo, strip a
 * trailing `.git` and slashes, then replace `/` with `-`. Mirrored here only so
 * dev-seeded `worktreePath` values have the SHAPE the runtime's teardown guard
 * requires (`<repos>/worktrees/<bucket>/<agent-id>`); nothing in production
 * derives paths control-plane-side.
 */
function repoDirNameForSeed(repoUrl: string): string {
  const withoutScheme = repoUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const at = withoutScheme.indexOf("@");
  return (at === -1 ? withoutScheme : withoutScheme.slice(at + 1))
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .replace(/\//g, "-");
}

/** Create a project mirroring `project.create` (Manager role + unc kind/memories) plus extra dev data. */
async function seedProject(
  db: AppDb,
  accountId: string,
  spec: SeedProjectSpec,
): Promise<SeededProject> {
  const projectId = ulid();
  const managerRoleId = ulid();
  const coordinatorRoleId = ulid();
  const workerRoleId = ulid();

  const key = await (await brokerFor(db, accountId)).publicKey(accountId);
  const token = "dev-token";
  await db.transaction(async (tx) => {
    await tx.insert(projects).values({
      id: projectId,
      accountId,
      slug: spec.slug,
      repoUrl: spec.repoUrl,
      defaultBranch: "main",
      gitProvider: "github",
    });
    await putSealedSecret(tx, {
      accountId,
      scope: "project",
      scopeId: projectId,
      name: SECRET_NAMES.gitToken,
      envelope: await sealSecret(key.publicKey, key.kid, token, gitTokenBinding(spec.repoUrl)),
      last4: computeLast4(token),
    });
  });

  await db.insert(roles).values([
    {
      id: managerRoleId,
      projectId,
      name: "Manager",
      description: "Manager",
      systemPrompt: "",
      agent: { ...MANAGER_DEFAULT_AGENT },
    },
    {
      id: coordinatorRoleId,
      projectId,
      name: "Coordinator",
      description: "Plans and delegates work",
      systemPrompt: "You are the coordinator.",
      agent: CLAUDE_SONNET,
    },
    {
      id: workerRoleId,
      projectId,
      name: "Developer",
      description: "Implements changes",
      systemPrompt: "You are a developer.",
      agent: CLAUDE_SONNET,
    },
  ]);
  await db.transaction(async (tx) => {
    await tx.update(projects).set({ managerRoleId }).where(eq(projects.id, projectId));
    await seedManagerWorkflow(tx, projectId);
  });

  // Reserved document kinds (mirrors project.create).
  await db
    .insert(documentKinds)
    .values(RESERVED_DOCUMENT_KINDS.map((kind) => ({ id: ulid(), projectId, ...kind })));

  // Reserved `unc` kind + its guidance memories (mirrors project.create).
  const uncKindId = ulid();
  await db.insert(memoryKinds).values({
    id: uncKindId,
    projectId,
    name: UNC_KIND_NAME,
    description: UNC_KIND_DESCRIPTION,
  });
  const now = new Date();
  const uncRows = UNC_SEED_MEMORIES.map((m, i) => ({
    id: ulid(),
    projectId,
    seq: i + 1,
    description: m.description,
    kindId: uncKindId,
    content: m.content,
    readOnly: false,
    visibility: m.visibility,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  }));
  await db.transaction(async (tx) => {
    await tx.insert(memories).values(uncRows);
    await raiseMemorySeqCounter(tx, projectId, uncRows.length + 1);
  });

  // An extra (non-unc) kind with a few real-looking project memories.
  const extraKindId = ulid();
  await db.insert(memoryKinds).values({
    id: extraKindId,
    projectId,
    name: spec.extraKind.name,
    description: spec.extraKind.description,
  });
  const extraRows = spec.extraMemories.map((m, i) => ({
    id: ulid(),
    projectId,
    seq: uncRows.length + i + 1,
    description: m.description,
    kindId: extraKindId,
    content: m.content,
    readOnly: false,
    createdByAgentId: null,
    createdAt: now,
    updatedAt: now,
  }));
  await db.transaction(async (tx) => {
    await tx.insert(memories).values(extraRows);
    await raiseMemorySeqCounter(tx, projectId, uncRows.length + extraRows.length + 1);
  });

  return {
    id: projectId,
    coordinatorRoleId,
    workerRoleId,
    repoDirName: repoDirNameForSeed(spec.repoUrl),
  };
}

interface SeedTaskSpec {
  /** Preallocated when several seeded tasks need to cross-reference each other. */
  id?: string;
  number: number;
  slug: string;
  title: string;
  content: string;
  status: LegacyTaskStatus;
  kind?: TaskKind;
  goalTaskId?: string;
  relatedTaskId?: string;
  /** Override the status-derived fixture slice for a purpose-built scenario. */
  timelineMode?: TimelineMode;
  /** Cross-task explanation appended after the base timeline. */
  statusCause?: {
    from: LegacyTaskStatus;
    reason: TaskStatusChangeReason;
    originTaskId: string;
  };
  /** minutes-ago the task's timeline begins */
  startedMinutesAgo: number;
  /** Seed the full spread of present_file artifacts (images/snippets/files) on this task. */
  withArtifacts?: boolean;
  /** Override the spawned coordinator adapter for provider-specific UI checks. */
  agentConfig?: AgentConfig;
  /**
   * Seed a plan-approval state (`status: "planning"`): a rejected previous plan +
   * a pending current plan, so the task opens into the plan panel with a working
   * **Diff** button. `previous`/`pending` are the two markdown plan bodies.
   */
  planApproval?: { previous: string; pending: string };
}

const TIMELINE_MODE: Record<string, TimelineMode> = {
  completed: "completed",
  running: "running",
  failed: "failed",
  created: "created",
  planning: "planPending",
  cancelled: "created",
};

const AGENT_STATE_BY_STATUS: Record<string, AgentState> = {
  completed: "idle",
  running: "working",
  failed: "errored",
  cancelled: "unknown",
  // Coordinator is blocked awaiting plan approval → idle (not working), so the
  // plan panel expands rather than yielding to a "working" status line.
  planning: "idle",
};

/**
 * Project a seeded coordinator's process fields through real agent lifecycle
 * facts so the row replays from its chain and later runtime facts (a shutdown
 * disconnect, a stop or respawn) append on a legal head. The Codex coordinator
 * is a live process on the Dev Runtime; every other coordinator stays
 * runtime-less and reaches its display state through a control-plane fact.
 */
async function seedCoordinatorLifecycle(
  db: AppDb,
  opts: { taskId: string; agentId: number; targetState: AgentState; codex: boolean },
): Promise<void> {
  const { taskId, agentId, targetState, codex } = opts;
  const dedupeKey = (step: string) => `dev-seed-agent-lifecycle:${String(agentId)}:${step}`;
  await db.transaction(async (tx) => {
    const created = await appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId,
      dedupeKey: dedupeKey("created"),
      previousLifecycleEventId: null,
      source: "system",
      payload: { type: "AgentLifecycleCreated", agentId, executionGeneration: 0 },
    });
    if (codex) {
      const executionGeneration = 1;
      const spawnIncarnationId = crypto.randomUUID();
      const requested = await appendAndProjectAgentLifecycle(tx, {
        taskId,
        agentId,
        dedupeKey: dedupeKey("spawn-requested"),
        previousLifecycleEventId: created.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId,
          runtimeId: DEV_RUNTIME_ID,
          executionGeneration,
          spawnIncarnationId,
        },
      });
      await appendAndProjectAgentLifecycle(tx, {
        taskId,
        agentId,
        dedupeKey: dedupeKey("spawned"),
        previousLifecycleEventId: requested.event.id,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId,
          runtimeId: DEV_RUNTIME_ID,
          executionGeneration,
          spawnIncarnationId,
          pid: 4242,
          turnEpoch: 0,
        },
      });
      return;
    }
    if (targetState === "unknown") return;
    await appendAndProjectAgentLifecycle(tx, {
      taskId,
      agentId,
      dedupeKey: dedupeKey("state"),
      previousLifecycleEventId: created.event.id,
      source: "system",
      payload: {
        type: "AgentLifecycleStateChanged",
        agentId,
        runtimeId: null,
        executionGeneration: 0,
        spawnIncarnationId: null,
        turnEpoch: 0,
        state: targetState,
        stateSource: "control_plane",
      },
    });
  });
}

async function seedTask(
  db: AppDb,
  opts: { project: SeededProject; workflowId: string; userId: string; spec: SeedTaskSpec },
): Promise<string> {
  const { project, workflowId, userId, spec } = opts;
  const taskId = spec.id ?? ulid();
  const baseAt = new Date(Date.now() - spec.startedMinutesAgo * 60_000);

  const task = withTaskExecutionPolicy({
    id: taskId,
    slug: spec.slug,
    projectId: project.id,
    number: spec.number,
    workflowId,
    title: spec.title,
    content: spec.content,
    ...(spec.kind ? { kind: spec.kind } : {}),
    ...(spec.goalTaskId ? { goalTaskId: spec.goalTaskId, parentTaskId: spec.goalTaskId } : {}),
    ...(spec.relatedTaskId ? { relatedTaskId: spec.relatedTaskId } : {}),
    requirePlanApproval: true,
    ...taskCreationPolicy({ product: "code", directGoalChild: spec.goalTaskId != null }),
    createdBy: userId,
    createdAt: baseAt,
  }) satisfies typeof tasks.$inferInsert;
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy(task),
    commandId: `dev-seed:${spec.slug}:${String(spec.number)}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: project.id },
  });
  await db
    .insert(projectSerials)
    .values({ projectId: project.id, kind: "task", value: spec.number })
    .onConflictDoUpdate({
      target: [projectSerials.projectId, projectSerials.kind],
      set: { value: sql`GREATEST(${projectSerials.value}, ${spec.number})` },
    });
  if (spec.status !== "created") {
    await installTaskStateFixturePreset(db, {
      taskId,
      preset: taskStateFixturePresetForLegacyStatus(spec.status),
    });
  }

  // `created` tasks have no spawned agent yet.
  let coordinatorAgentId: number | null = null;
  if (spec.status !== "created") {
    const [coord] = await db
      .insert(agents)
      .values({
        taskId,
        roleId: project.coordinatorRoleId,
        // The lifecycle baseline below owns process fields; this matches its projection.
        state: "unknown",
        agentConfig: spec.agentConfig ?? CLAUDE_OPUS,
        // Filled in below — the real layout is `<repos>/worktrees/<repo>/<agentId>`
        // and the agent id only exists after the insert.
        worktreePath: "",
        branchName: `${BRANCH_PREFIX}${spec.slug}/coordinator`,
        wireName: "coordinator",
        instanceIndex: 1,
        sessionId: spec.agentConfig?.type === "codex" ? "0198f4b2-dev-seed-codex-session" : null,
        sessionProvisional: false,
      })
      .returning();
    coordinatorAgentId = coord?.id ?? null;
    if (coord) {
      // The runtime enforces a `<bucket>/<agent-id>` shape under
      // `<repos>/worktrees/` before it will delete anything at this path, and
      // rejects the command outright otherwise.
      await db
        .update(agents)
        .set({
          worktreePath: `/home/joe/repos/worktrees/${project.repoDirName}/${String(coord.id)}`,
        })
        .where(eq(agents.id, coord.id));
      await seedCoordinatorLifecycle(db, {
        taskId,
        agentId: coord.id,
        targetState: AGENT_STATE_BY_STATUS[spec.status] ?? "unknown",
        codex: spec.agentConfig?.type === "codex",
      });
    }
  }

  // Plan-approval state: a rejected previous plan + a pending current plan. The
  // pending plan's id is threaded into the timeline so the `submit_plan` tool
  // call's transcript link resolves. `resolvePreviousPlan` picks the newest
  // non-pending plan, so give the rejected one an earlier `createdAt`.
  let pendingPlanId: string | null = null;
  if (spec.planApproval) {
    const planApproval = spec.planApproval;
    const planId = ulid();
    pendingPlanId = planId;
    await db.transaction(async (tx) => {
      const [state] = await tx
        .select({ cycle: taskStates.cycle })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId))
        .for("update")
        .limit(1);
      if (!state) throw new Error("dev seed plan state missing");
      await ensureTaskPlanCycleClaimTx(
        tx,
        taskId,
        state.cycle,
        new Date(baseAt.getTime() + 60_000),
      );
      const revision = await nextTaskPlanRevisionTx(tx, taskId, state.cycle);
      await tx.insert(plans).values({
        id: ulid(),
        taskId,
        content: planApproval.previous,
        approvalStatus: "rejected",
        cycle: state.cycle,
        revision,
        createdAt: new Date(baseAt.getTime() + 60_000),
        updatedAt: new Date(baseAt.getTime() + 120_000),
      });
      await installExactCurrentPlanSnapshotTx(tx, {
        planId,
        taskId,
        content: planApproval.pending,
        now: new Date(baseAt.getTime() + 180_000),
      });
    });
  }

  const lastTimelineOffsetMs = await seedTimeline(db, {
    taskId,
    coordinatorAgentId,
    userId,
    baseAt,
    mode: spec.timelineMode ?? TIMELINE_MODE[spec.status] ?? "created",
    pendingPlanId,
  });

  if (spec.statusCause) {
    await insertTaskEventRowsUnpublished(db, [
      {
        id: mintTaskEventId(),
        taskId,
        agentId: null,
        eventType: "UserUpdateTaskStatus",
        source: "system",
        payload: {
          type: "UserUpdateTaskStatus",
          userId: "",
          from: spec.statusCause.from,
          to: spec.status,
          reason: spec.statusCause.reason,
          originTaskId: spec.statusCause.originTaskId,
        },
        createdAt: new Date(baseAt.getTime() + lastTimelineOffsetMs + 1000),
      },
    ]);
  }

  if (spec.withArtifacts && coordinatorAgentId != null) {
    await seedTaskArtifacts(db, { taskId, agentId: coordinatorAgentId, baseAt });
  }
  return taskId;
}

/**
 * Idempotently seed a realistic dev dataset (user + org, two projects with
 * roles/memory-kinds/memories, workflows, and tasks across statuses with real
 * event timelines). No-op if the dev user already exists. Safe to call against
 * any attached DB (in-memory PGlite dev server or a real Postgres via db:seed).
 */
export async function seedDevData(db: AppDb): Promise<void> {
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, DEV_USER_EMAIL))
    .limit(1);
  if (existing[0]) {
    return;
  }

  assertMasterKeyAvailable();
  const { userId } = await manualSignUp(db, {
    email: DEV_USER_EMAIL,
    password: DEV_USER_PASSWORD,
    handle: DEV_USER_HANDLE,
  });

  const accountId = ulid();
  await db.transaction(async (tx) => {
    await tx.insert(accounts).values({ id: accountId, slug: DEV_ORG_SLUG, createdAt: new Date() });
    await new LocalKbsBroker(tx).provisionAccount(tx, accountId);
  });

  // Extra org members so the seeded tasks come from multiple users (not just
  // the owner) — exercises creator attribution and per-user task filtering.
  // All sign in with the shared dev password. Five members makes the compact
  // avatar scope rail exercise realistic density in local development.
  const alice = await manualSignUp(db, {
    email: "alice@unc.dev",
    password: DEV_USER_PASSWORD,
    handle: "alice",
  });
  const bob = await manualSignUp(db, {
    email: "bob@unc.dev",
    password: DEV_USER_PASSWORD,
    handle: "bob",
  });
  const charlie = await manualSignUp(db, {
    email: "charlie@unc.dev",
    password: DEV_USER_PASSWORD,
    handle: "charlie",
  });
  const dana = await manualSignUp(db, {
    email: "dana@unc.dev",
    password: DEV_USER_PASSWORD,
    handle: "dana",
  });

  await db.insert(members).values([
    {
      id: ulid(),
      organizationId: accountId,
      userId,
      role: "owner",
      createdAt: new Date(),
    },
    {
      id: ulid(),
      organizationId: accountId,
      userId: alice.userId,
      role: "admin",
      createdAt: new Date(),
    },
    {
      id: ulid(),
      organizationId: accountId,
      userId: bob.userId,
      role: "member",
      createdAt: new Date(),
    },
    {
      id: ulid(),
      organizationId: accountId,
      userId: charlie.userId,
      role: "member",
      createdAt: new Date(),
    },
    {
      id: ulid(),
      organizationId: accountId,
      userId: dana.userId,
      role: "member",
      createdAt: new Date(),
    },
  ]);

  // Org-owned runtime so the dev server's runtime-gated UI (composer, task
  // setup agent config + worker model overrides) renders. The DEV_SEED
  // bootstrap registers a stub open socket for DEV_RUNTIME_ID so it reads as
  // connected (see seedDevDataIfEnabled).
  await db.transaction(async (tx) => {
    await tx.insert(runtimes).values({
      id: DEV_RUNTIME_ID,
      accountId,
      name: "Dev Runtime",
      apiKeyHash: "dev-seed",
      status: "connected",
      availableAdapters: DEV_RUNTIME_ADAPTERS,
      connectedAt: new Date(),
      // Host capacity so the Runtimes tabs show a real `running / capacity`
      // figure (8 cores, 32 GiB → derived concurrency 8) instead of "—".
      cpuCores: 8,
      totalRamBytes: 32 * 2 ** 30,
    });
    await tx.insert(runtimeAuthorityGates).values({ runtimeId: DEV_RUNTIME_ID });
    await tx
      .insert(runtimeSignalReceiptRetention)
      .values({ runtimeId: DEV_RUNTIME_ID, completedCount: 0 });
  });

  const webApp = await seedProject(db, accountId, {
    slug: "web-app",
    repoUrl: "https://github.com/dev-org/web-app",
    extraKind: { name: "convention", description: "Codebase implementation conventions." },
    extraMemories: [
      {
        description: "tRPC routers live under src/server/trpc/routers",
        content: "Each domain has its own router file; compose them in the root `appRouter`.",
      },
      {
        description: "Use Drizzle for all DB access",
        content:
          "No raw SQL in route handlers — define tables in `schema.ts` and query via the `db` client.",
      },
      {
        description: "Validate tRPC inputs with Zod",
        content:
          "Every procedure declares a Zod `.input()` schema; never trust raw request bodies.",
      },
      {
        description: "Client components fetch through tRPC hooks",
        content: "Use `trpc.<router>.<procedure>.useQuery` in client components, not `fetch`.",
      },
    ],
  });

  // Extra worker roles on web-app so the Feature Development workflow has
  // multiple workers — exercises the per-worker-role model override UI.
  const webCodeReviewRoleId = ulid();
  const webDocsRoleId = ulid();
  await db.insert(roles).values([
    {
      id: webCodeReviewRoleId,
      projectId: webApp.id,
      name: "Code Review",
      description: "Reviews changes",
      systemPrompt: "You review code.",
      agent: CLAUDE_SONNET,
    },
    {
      id: webDocsRoleId,
      projectId: webApp.id,
      name: "Docs",
      description: "Writes documentation",
      systemPrompt: "You write docs.",
      agent: CLAUDE_SONNET,
    },
  ]);

  const apiService = await seedProject(db, accountId, {
    slug: "api-service",
    repoUrl: "https://github.com/dev-org/api-service",
    extraKind: { name: "arch", description: "Architecture and system boundaries." },
    extraMemories: [
      {
        description: "Service exposes a REST API on /v1",
        content:
          "All public endpoints are versioned under `/v1`; breaking changes bump the version prefix.",
      },
    ],
  });

  // Representative Rules settings for local UI iteration. Keep a mix of
  // global/model-specific, enabled/disabled, and differently targeted rows so
  // the tables, chips, forms, and reorder controls are useful immediately.
  await db.insert(agentRules).values([
    {
      id: ulid(),
      projectId: webApp.id,
      name: "Accessible UI by default",
      content:
        "Preserve keyboard navigation, visible focus states, semantic labels, and mobile layouts in every UI change.",
      modelMatch: "",
      audienceMask: audienceMaskFromNames(["manager", "coordinator", "worker", "validator"]),
      enabled: true,
      position: 0,
    },
    {
      id: ulid(),
      projectId: webApp.id,
      name: "Sonnet review detail",
      content:
        "When reviewing UI work, call out the exact viewport, interaction state, and accessibility behavior you verified.",
      modelMatch: "sonnet",
      audienceMask: audienceMaskFromNames(["worker", "validator"]),
      enabled: true,
      position: 1,
    },
    {
      id: ulid(),
      projectId: webApp.id,
      name: "Experimental concise updates",
      content: "Keep progress updates to a single sentence unless a decision is blocked.",
      modelMatch: "",
      audienceMask: audienceMaskFromNames(["goalie", "collab"]),
      enabled: false,
      position: 2,
    },
    {
      id: ulid(),
      projectId: apiService.id,
      name: "Preserve API compatibility",
      content:
        "Keep public endpoints under /v1 backward compatible and document any response-shape change.",
      modelMatch: "",
      audienceMask: audienceMaskFromNames([
        "manager",
        "coordinator",
        "worker",
        "validator",
        "goalie",
        "collab",
      ]),
      enabled: true,
      position: 0,
    },
    {
      id: ulid(),
      projectId: apiService.id,
      name: "GPT-5 verification notes",
      content: "Report the exact endpoint, status code, and response body used for verification.",
      modelMatch: "gpt-5",
      audienceMask: audienceMaskFromNames(["worker", "validator"]),
      enabled: true,
      position: 1,
    },
  ]);

  await db.insert(projectCommandGuardrails).values([
    {
      id: ulid(),
      projectId: webApp.id,
      name: "No force push",
      reason: "Force-pushing can discard collaborators' commits.",
      commandPrefix: ["git", "push", "--force"],
      modelMatch: "",
      audienceMask: audienceMaskFromNames([
        "coordinator",
        "worker",
        "validator",
        "goalie",
        "collab",
      ]),
      enabled: true,
      position: 0,
    },
    {
      id: ulid(),
      projectId: webApp.id,
      name: "No unfiltered app test command",
      reason: "Use a targeted Vitest or Playwright file while iterating locally.",
      commandPrefix: ["pnpm", "test"],
      modelMatch: "",
      audienceMask: audienceMaskFromNames(["coordinator", "worker", "validator"]),
      enabled: true,
      position: 1,
    },
    {
      id: ulid(),
      projectId: webApp.id,
      name: "Experimental cleanup block",
      reason: "Example disabled command denial for destructive cleanup.",
      commandPrefix: ["rm", "-rf"],
      modelMatch: "sonnet",
      audienceMask: audienceMaskFromNames(["worker"]),
      enabled: false,
      position: 2,
    },
    {
      id: ulid(),
      projectId: apiService.id,
      name: "No force push",
      reason: "Force-pushing can discard collaborators' commits.",
      commandPrefix: ["git", "push", "--force"],
      modelMatch: "",
      audienceMask: audienceMaskFromNames(["coordinator", "worker", "validator"]),
      enabled: true,
      position: 0,
    },
    {
      id: ulid(),
      projectId: apiService.id,
      name: "No database reset",
      reason: "Do not reset the shared development database from an agent session.",
      commandPrefix: ["pnpm", "db", "reset"],
      modelMatch: "gpt-5",
      audienceMask: audienceMaskFromNames(["worker", "validator"]),
      enabled: true,
      position: 1,
    },
  ]);

  // Workflows: 2 in web-app, 1 in api-service.
  const wfFeatureWeb = ulid();
  const wfBugfixWeb = ulid();
  const wfFeatureApi = ulid();
  await db.insert(workflows).values([
    {
      id: wfFeatureWeb,
      projectId: webApp.id,
      name: "Feature Development",
      coordinatorRoleId: webApp.coordinatorRoleId,
      isGoalWorkflow: false,
      description: "Coordinator + developer, code review, and docs workers for new feature work.",
    },
    {
      id: wfBugfixWeb,
      projectId: webApp.id,
      name: "Bugfix",
      coordinatorRoleId: webApp.coordinatorRoleId,
      isGoalWorkflow: false,
      description: "Coordinator + developer for fixing bugs.",
    },
    {
      id: wfFeatureApi,
      projectId: apiService.id,
      name: "Feature Development",
      coordinatorRoleId: apiService.coordinatorRoleId,
      isGoalWorkflow: false,
      description: "Coordinator + developer for new feature work.",
    },
  ]);
  // `workflowRoles` holds only PARTICIPANT (worker) roles — the coordinator is
  // tracked by `workflows.coordinatorRoleId` alone. A role must not fill both
  // slots of one workflow (enforced by findWorkflowValidatorViolation); listing
  // the coordinator here too made it appear twice in the membership list and
  // collided the usage-chip React keys.
  await db.insert(workflowRoles).values([
    { workflowId: wfFeatureWeb, roleId: webApp.workerRoleId },
    { workflowId: wfFeatureWeb, roleId: webCodeReviewRoleId },
    { workflowId: wfFeatureWeb, roleId: webDocsRoleId },
    { workflowId: wfBugfixWeb, roleId: webApp.workerRoleId },
    { workflowId: wfFeatureApi, roleId: apiService.workerRoleId },
  ]);

  // Goal foundation: a goalie coordinator role + two validator worker roles, and
  // a default goal workflow pairing them — so goal task setup has a workflow
  // to offer (`resolveWorkflowList(forGoal: true)`). Dev-seed only; no prod
  // `project.create` auto-seed and no backfill for existing projects.
  const webGoalieRoleId = ulid();
  const webGoalValidatorRoleId = ulid();
  const webGoalSecurityValidatorRoleId = ulid();
  await db.insert(roles).values([
    {
      id: webGoalieRoleId,
      projectId: webApp.id,
      name: "Goalie",
      description: "Coordinates a goal's child tasks toward its success criteria",
      systemPrompt:
        "You are the goalie. You break a goal down into child tasks, dispatch them, and track progress toward the goal's success criteria.",
      agent: CLAUDE_SONNET,
    },
    {
      id: webGoalValidatorRoleId,
      projectId: webApp.id,
      name: "Goal Validator",
      description: "Reviews plans and code for the goalie's child tasks",
      systemPrompt:
        "You review plans and code changes from the goalie's child tasks before they're approved.",
      agent: CLAUDE_SONNET,
      isValidator: true,
    },
    {
      id: webGoalSecurityValidatorRoleId,
      projectId: webApp.id,
      name: "Goal Security Validator",
      description: "Reviews security-sensitive plans and code for goal child tasks",
      systemPrompt:
        "You review security-sensitive plans and code changes from the goalie's child tasks before they're approved.",
      agent: CLAUDE_SONNET,
      isValidator: true,
    },
  ]);
  const wfGoalWeb = ulid();
  await db.insert(workflows).values({
    id: wfGoalWeb,
    projectId: webApp.id,
    name: "Goal",
    coordinatorRoleId: webGoalieRoleId,
    isGoalWorkflow: true,
    description:
      "Default goal workflow: a goalie coordinator that plans and dispatches child tasks toward a goal's success criteria, with a validator reviewing plans and code.",
  });
  await db.insert(workflowRoles).values([
    { workflowId: wfGoalWeb, roleId: webGoalValidatorRoleId },
    { workflowId: wfGoalWeb, roleId: webGoalSecurityValidatorRoleId },
  ]);
  await db
    .update(workflows)
    .set({ defaultValidatorRoleId: webGoalValidatorRoleId })
    .where(eq(workflows.id, wfGoalWeb));

  // Tasks across all statuses (completed, running, failed, created).
  await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId,
    spec: {
      number: 1,
      slug: "add-terms-to-edit-memory-drawer",
      title: "Add terms to edit memory drawer",
      content: "Allow editing memory `terms` from the memory drawer in project settings.",
      status: "completed",
      startedMinutesAgo: 90,
    },
  });
  const memoryChangesTaskId = await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId: alice.userId,
    spec: {
      number: 2,
      slug: "refactor-sidebar-grouping",
      title: "Refactor sidebar per-org grouping",
      content: "Group projects by organization in the left sidebar.",
      status: "running",
      startedMinutesAgo: 20,
      withArtifacts: true,
      agentConfig: CODEX_GPT5,
    },
  });
  await seedMemoryStageFixtures(db, webApp.id, memoryChangesTaskId);
  await seedMemoryApplicationFixture(db, webApp.id, memoryChangesTaskId, "applying");
  await seedTask(db, {
    project: webApp,
    workflowId: wfBugfixWeb,
    userId: bob.userId,
    spec: {
      number: 3,
      slug: "fix-flaky-e2e-test",
      title: "Fix flaky onboarding e2e test",
      content: "The onboarding spec intermittently times out under PGlite.",
      status: "failed",
      startedMinutesAgo: 45,
    },
  });
  await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId,
    spec: {
      number: 4,
      slug: "improve-onboarding-copy",
      title: "Improve onboarding copy",
      content: "Polish the wording on the onboarding wizard steps.",
      status: "created",
      startedMinutesAgo: 5,
    },
  });
  // Plan-approval task: a resubmitted plan pending approval, with the earlier
  // (rejected) version retained — opens straight into the plan panel and
  // exposes the **Diff** button (previous → pending markdown diff).
  await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId,
    spec: {
      number: 5,
      slug: "add-report-export",
      title: "Add report export to the reports page",
      content: "Let users download a report from the reports toolbar.",
      status: "planning",
      startedMinutesAgo: 8,
      planApproval: { previous: PLAN_EXPORT_V1, pending: PLAN_EXPORT_V2 },
    },
  });
  await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId: charlie.userId,
    spec: {
      number: 6,
      slug: "improve-command-palette",
      title: "Improve command palette results",
      content: "Tune result grouping and keyboard navigation in the command palette.",
      status: "created",
      startedMinutesAgo: 4,
    },
  });
  await seedTask(db, {
    project: webApp,
    workflowId: wfBugfixWeb,
    userId: dana.userId,
    spec: {
      number: 7,
      slug: "fix-mobile-sidebar-focus",
      title: "Fix mobile sidebar focus handling",
      content: "Keep keyboard focus inside the mobile navigation drawer.",
      status: "created",
      startedMinutesAgo: 3,
    },
  });

  // Full failure-observability scenario: a child coordinator exhausts the
  // system-input loop budget, its goal fails, and the goal cancels a sibling.
  // IDs are allocated up front so each status row can link to the task that
  // caused it through the same payload shape production writes.
  const failedGoalTaskId = ulid();
  const nudgeLoopChildTaskId = ulid();
  const cancelledSiblingTaskId = ulid();
  await seedTask(db, {
    project: webApp,
    workflowId: wfGoalWeb,
    userId,
    spec: {
      id: failedGoalTaskId,
      number: 8,
      slug: "goal-failed-by-child-nudge-loop",
      title: "Goal failure caused by a child task",
      content: "Dev scenario: inspect the causal failure row and open the failed child task.",
      status: "failed",
      kind: "goal",
      timelineMode: "created",
      statusCause: {
        from: "running",
        reason: "goal_child_failed",
        originTaskId: nudgeLoopChildTaskId,
      },
      startedMinutesAgo: 35,
    },
  });
  await seedTask(db, {
    project: webApp,
    workflowId: wfBugfixWeb,
    userId: bob.userId,
    spec: {
      id: nudgeLoopChildTaskId,
      number: 9,
      slug: "nudge-loop-failed-goal-child",
      title: "Goal child failed by nudge loop",
      content:
        "Dev scenario: inspect the nudge_loop agent error followed by the failed task status.",
      status: "failed",
      goalTaskId: failedGoalTaskId,
      relatedTaskId: failedGoalTaskId,
      timelineMode: "nudgeLoopFailed",
      startedMinutesAgo: 30,
    },
  });
  await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId: alice.userId,
    spec: {
      id: cancelledSiblingTaskId,
      number: 10,
      slug: "goal-cascade-cancelled-sibling",
      title: "Goal sibling cancelled by failure cascade",
      content:
        "Dev scenario: inspect the goal-failed cancellation row and open the originating goal.",
      status: "cancelled",
      goalTaskId: failedGoalTaskId,
      relatedTaskId: failedGoalTaskId,
      timelineMode: "created",
      statusCause: {
        from: "running",
        reason: "goal_failed",
        originTaskId: failedGoalTaskId,
      },
      startedMinutesAgo: 25,
    },
  });

  const integrationShowcaseTaskId = await seedTask(db, {
    project: webApp,
    workflowId: wfFeatureWeb,
    userId,
    spec: {
      number: 11,
      slug: "integration-delivery-showcase",
      title: "Integration delivery showcase",
      content:
        "Fix the mobile sidebar wrapping and keyboard navigation issues reported in Slack and GitHub.",
      status: "completed",
      timelineMode: "created",
      startedMinutesAgo: 60,
    },
  });
  await seedIntegrationDeliveryShowcase(db, {
    taskId: integrationShowcaseTaskId,
    accountId,
    projectId: webApp.id,
    workflowId: wfFeatureWeb,
    userId,
    mappedMember: { userId: alice.userId, handle: "alice" },
  });

  await seedTask(db, {
    project: apiService,
    workflowId: wfFeatureApi,
    userId,
    spec: {
      number: 1,
      slug: "add-health-endpoint",
      title: "Add /v1/health endpoint",
      content: "Expose a liveness/readiness health endpoint.",
      status: "completed",
      startedMinutesAgo: 120,
    },
  });
  await seedTask(db, {
    project: apiService,
    workflowId: wfFeatureApi,
    userId: bob.userId,
    spec: {
      number: 2,
      slug: "wire-up-metrics",
      title: "Wire up Prometheus metrics",
      content: "Add request/latency metrics and a /metrics endpoint.",
      status: "running",
      startedMinutesAgo: 10,
    },
  });
}

/**
 * Run the dev seed when `DEV_SEED=1` (set by the `dev:pglite` npm script).
 * Called from `instrumentation-node.ts` after the DB is attached. Never fires
 * under Playwright (`E2E_DB=pglite|postgres` without `DEV_SEED`) or Vitest.
 */
export async function seedDevDataIfEnabled(): Promise<void> {
  if (process.env.DEV_SEED !== "1") {
    return;
  }
  try {
    await seedDevData(getDb());
    // Make the seeded runtime read as connected in this dev process (PGlite is
    // per-process, so no real runtime ever attaches a socket).
    registerStubRuntimeSocket(DEV_RUNTIME_ID);
    console.log(
      `[dev-seed] seeded dev data — sign in at /login as ${DEV_USER_EMAIL} / ${DEV_USER_PASSWORD}`,
    );
  } catch (err) {
    console.error("[dev-seed] failed to seed dev data:", err);
  }
}
