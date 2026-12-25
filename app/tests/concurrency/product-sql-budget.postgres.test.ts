import { seedTestGitPat } from "../helpers/secrets";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import { seedGithubAppInstallationFixture } from "@/server/integrations/github-app-e2e-fixtures";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { runtimeReservationCountSql } from "@/server/task-state/runtime-capacity";
import { MAX_RUNTIME_AGENTS } from "@/lib/runtime-limits";
import { runtimeSlotWakeCandidatesSql } from "@/server/task-state/runtime-slot-wake";
import { createPostgresTestEnv } from "../helpers/postgres";
import { seedCompletedResultPublication } from "../helpers/completed-result-publication";
import {
  seedProjectFixture,
  insertTaskWithBaselineState,
  loadBaselineLifecycleEvent,
} from "../helpers/postgres-task-state";
import { nodes, planRoot, expectBoundedScans, type ExplainRow } from "../helpers/postgres-plan";
import type { SQL } from "drizzle-orm";
import {
  idleDueWorkPollForTests,
  registerDueWorkJob,
  runDueWorkJobBatch,
} from "@/server/scheduler/due-work";
import { registerSchedulerDueWorkJobs } from "@/server/scheduler/due-work-jobs";
import {
  AGENT_DATA_REMOVAL_LABEL,
  admissibleDueFrontier,
  createCatalogDriver,
  orderClaimedEffects,
  provenPollingOnly,
} from "../helpers/sql-budget-harness";
/* eslint-disable @typescript-eslint/no-restricted-types -- the spec narrows tRPC/MCP responses and provider fakes at the test boundary */
/**
 * SQL round-trip budgets for Result acceptance, product mutations and MCP
 * calls, measured through the real stack: cookie auth → tRPC procedure (or a
 * runtime-session JWT → `/mcp` `tools/call`) → commit → post-commit work →
 * runtime frames on a real socket, with `/ws/ui` and `/ws/user` subscribers
 * and replica publication markers. The git provider is a fake.
 *
 * Checkpoints (see `sql-budgets.ts`):
 * - acceptance (`accept-merge`, `accept`, `goalie-accept`): `admission` (the
 *   request's own path through its response, possibly `accepted_pending`), `accepted` (the commit that
 *   accepts the Result), `teardown` (task-closure stop/removal/notice work,
 *   classified by phase label), `due`, `total`;
 * - mutations (`approve-plan`, `answer-question`, `start-task`): `frame` (the
 *   run's own SendInput, or the coordinator's SpawnAgent), `settled`, `due`, `total`;
 * - MCP (`ask-agent`, `assign`): `response`, `frame` (the SendInput carrying the
 *   created todo's input to the colleague), `settled`, `due`, `total`.
 *
 * Runs: `cold` (empty auth cache, fresh fixture), `warm` (fresh fixture, same
 * process and account), `replay` (the warm command identity re-sent after
 * settlement) and MCP `retry` (the same authenticated invocation replayed without new work).
 */
import { spawn } from "node:child_process";
import {
  activeDrainPassAgent,
  drainLaneTestHooks,
  runDirectDrain,
} from "@/server/engine/pending-input-drain-lanes";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { setTestDb } from "@/server/db/client";
import { withReadConnection } from "@/server/db/read-connection";
import { handleMcpRequest } from "@/server/mcp/handler";
import {
  installRuntimeReplicaPort,
  type RuntimePresence,
  type RuntimeRelayRequest,
} from "@/server/replica/runtime-port";
import {
  executeDispatchPolicy,
  validateDispatchPolicy,
  type DispatchPolicy,
} from "@/server/runtime/dispatch-policy";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { pinnedProvider } from "@/server/git/remote-credentials";
import { projectGitRemotes } from "@/server/db/schema";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { resetAuthForTests } from "@/server/auth/auth";
import {
  agentDataRemovals,
  agents,
  appRelations,
  artifacts,
  events,
  integrationChangeEvents,
  memories,
  memoryKinds,
  pendingAgentInputs,
  projectBranchRules,
  runtimes,
  runtimeSignalReceipts,
  resultItems,
  spawnCredentialWitnesses,
  taskEffects,
  taskEffectOrigins,
  taskStates,
  tasks,
  todos,
  users,
  validationRounds,
  validations,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { mcpAskUser } from "@/server/engine/todo-create";
import { resolveMemoryWriteDestination } from "@/server/engine/memory/stage-context";
import { writeStagedMemory } from "@/server/engine/memory/stage-store";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { openRound } from "@/server/engine/validation-rounds";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import * as effectDispatcher from "@/server/task-state/effects/dispatcher";
import * as effectClaims from "@/server/task-state/effects/claim";
import * as effectSettlement from "@/server/task-state/effects/settlement";
import * as liveConfig from "@/server/mcp/live-config";
import { runResultMemoryApplication } from "@/server/engine/results/memory-application";
import {
  localReadySessions,
  localRuntimePresence,
  resetRuntimeConnectionsForTests,
  sendCommandWithAckLocal,
} from "@/server/runtime/connection";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import type { CommandAckMessage } from "@/server/runtime/protocol";
import {
  HOST_RUNTIME_CAPABILITIES,
  REPOSITORY_BOUND_PROVISION_CAPABILITIES,
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  runtimeCommandBodySchema,
  TOOLCHAINS_CAPABILITY,
} from "@/server/runtime/protocol";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { actionCredentials } from "../helpers/action-envelope";
import { must } from "../helpers/assert";
import { expectIndependentStagedDelivery } from "../helpers/staged-delivery-runner";
import { verifiedGitExecution, FIXTURE_GIT_ROUTE } from "../helpers/verified-git-execution";
import {
  attachFixtureRepository,
  buildMcpSession,
  createValidatorTopology,
  updateTaskPolicy,
} from "../helpers/fixtures";
import { describePostgres } from "../helpers/postgres";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  inSqlPhase,
  sqlPhaseLabel,
  sqlMark,
  sqlSlice,
  sqlCounts,
  type SqlCheckout,
  type SqlSlice,
  type SqlMark,
  type SqlQuery,
} from "../helpers/sql-budget";
import {
  createSqlBudgetHarness,
  type CloseMarks,
  type LiveTaskFixture,
  type Measurement,
  type OpenRun,
  type RunScope,
  type RuntimeFrame,
} from "../helpers/sql-budget-harness";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import {
  seedPendingDecisionFinding,
  seedValidationFinding,
  seedValidationRound,
} from "../helpers/validation-v2-schema";
import {
  SQL_BUDGETS,
  PRODUCT_CHECKOUT_BUDGETS,
  type AcceptanceFlow,
  type McpFlow,
  type MutationFlow,
  type ProductFlow,
  type ProductRun,
} from "./sql-budgets";

/** Keep authorization, handler, journal and postcommit descendants independently costed. */
vi.mock("@/server/mcp/mutation-authority", async (original) => {
  const actual = await original<typeof import("@/server/mcp/mutation-authority")>();
  const { inSqlPhase, currentSqlPhase, setSqlPhase } = await import("../helpers/sql-budget");
  return {
    ...actual,
    withRuntimeMcpPollGuardrailFence: (
      ...args: Parameters<typeof actual.withRuntimeMcpPollGuardrailFence>
    ) => {
      const [db, session, tool, mutate] = args;
      return inSqlPhase("mcp-poll", () =>
        actual.withRuntimeMcpPollGuardrailFence(db, session, tool, (tx) =>
          inSqlPhase("mcp-handler", () => mutate(tx)),
        ),
      );
    },
    withRuntimeMcpIoMutationPhases: (
      ...args: Parameters<typeof actual.withRuntimeMcpIoMutationPhases>
    ) => {
      const [db, session, tool, runIo, options] = args;
      return inSqlPhase("mcp-io-phase1", () =>
        actual.withRuntimeMcpIoMutationPhases(
          db,
          session,
          tool,
          async (...ioArgs) => {
            const result = await inSqlPhase("mcp-handler", () => runIo(...ioArgs));
            setSqlPhase(
              must(currentSqlPhase(), "IO wrapper scope").replace("mcp-io-phase1", "mcp-io-phase2"),
            );
            return result;
          },
          {
            ...options,
            ...(options?.afterRevalidate
              ? {
                  afterRevalidate: (tx, result) =>
                    inSqlPhase("mcp-journal", async () => {
                      if (tool === "accept" && acceptJournalCrash.remaining > 0) {
                        acceptJournalCrash.remaining--;
                        if (process.env.UNC_ACCEPT_RESTART_FIXTURE) {
                          process.kill(process.pid, "SIGKILL");
                          await new Promise<never>(() => undefined);
                        }
                        throw new Error("simulated request restart before journal");
                      }
                      await must(options.afterRevalidate, "journal callback")(tx, result);
                    }),
                }
              : {}),
          },
        ),
      );
    },
  };
});

vi.mock("@/server/engine/memory/embedding/embed", async (original) => ({
  ...(await original<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: readonly string[]) =>
    Promise.resolve(texts.map(() => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)))),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0))),
}));

/**
 * Result memory application runs inside the `result_document_apply` effect;
 * its own phase (`effect:result_document_apply/memory-apply`) gives the
 * `memoryApply` subtotal. A call-through spy preserves the cyclic importer seam.
 */
vi.mock("@/server/engine/results/memory-application", { spy: true });

/** The fake provider installed for one acceptance fixture; the real factory otherwise. */
type TestProvider = ReturnType<typeof pinnedProvider>;
const fakeProvider = vi.hoisted(() => ({ current: null as null | TestProvider }));
// Keep cyclic engine consumers on the same spy without mutating the actual factory.
vi.mock("@/server/git/remote-credentials", { spy: true });
beforeAll(async () => {
  const memoryActual = await vi.importActual<
    typeof import("@/server/engine/results/memory-application")
  >("@/server/engine/results/memory-application");
  vi.mocked(runResultMemoryApplication).mockImplementation((...args) =>
    inSqlPhase("memory-apply", () => memoryActual.runResultMemoryApplication(...args)),
  );
  const actual = await vi.importActual<typeof import("@/server/git/remote-credentials")>(
    "@/server/git/remote-credentials",
  );
  vi.mocked(pinnedProvider).mockImplementation(
    (...args) => fakeProvider.current ?? actual.pinnedProvider(...args),
  );
});

/**
 * The subprocess's freeze waits for an exit the parent ingests. Under a loaded
 * lane that ingestion can trail the stop's ACK past the product's 10s wait, and
 * a timed-out wait leaves the freeze stop `ambiguous` with no request to settle
 * it. Waiting longer changes nothing on the happy path: the wait returns as soon
 * as the exit lands.
 */
const ACCEPT_RESTART_EXIT_WAIT_MS = 60_000;
vi.mock("@/server/engine/results/goal-branch-head", async (original) => {
  const actual = await original<typeof import("@/server/engine/results/goal-branch-head")>();
  return {
    ...actual,
    freezeGoalChildWriter: (...args: Parameters<typeof actual.freezeGoalChildWriter>) => {
      if (!process.env.UNC_ACCEPT_RESTART_FIXTURE) return actual.freezeGoalChildWriter(...args);
      const [db, input, hooks] = args;
      return actual.freezeGoalChildWriter(db, input, {
        ...hooks,
        exitWaitMs: hooks?.exitWaitMs ?? ACCEPT_RESTART_EXIT_WAIT_MS,
      });
    },
  };
});

/** Lose the handler process after durable I/O and successful authority checks, before journaling. */
const acceptJournalCrash = vi.hoisted(() => ({ remaining: 0 }));

/** Head of the goal-child snapshot `seedSubmittedGoalChildResult` seeds. */
const CHILD_HEAD = "a".repeat(40);
const MERGE_SHA = "c".repeat(40);
const ACCEPT_OK = { content: [{ type: "text", text: "ok" }] };

/**
 * Phase labels of task-closure work: stopping agents, cleaning worktrees,
 * retention arming and closure notices. Reported in `teardown`, excluded from
 * every other bucket but `total`.
 */
const TEARDOWN_LABELS = new Set<string>([
  "effect:runtime_stop",
  AGENT_DATA_REMOVAL_LABEL,
  "signal:AgentExited",
  // The AgentExited follow-up (validation fail-over, todo release, exit notices).
  "effect:db_repair:runtime_agent_exit",
]);
const isTeardown = (label: string) => TEARDOWN_LABELS.has(label);

/**
 * Background work a flow owns besides its request (provider merge, Result
 * document/memory application, plan release, spawn acknowledgements).
 * Every `effect:`/`signal:` label of a run is listed here or in
 * `TEARDOWN_LABELS`; an unclassified one fails the run.
 */
const MEMORY_APPLY_LABEL = "effect:result_document_apply/memory-apply";
/** The closed task's coordinator review dream turn, played by the fixture runtime. */
const CLOSURE_DREAM_LABELS = ["signal:AgentStateChanged", "signal:AgentStateChanged/publish"];
const ACCEPT_MERGE_LABELS = [
  ...CLOSURE_DREAM_LABELS,
  "effect:result_member_merge",
  "effect:provider_merge_reconcile",
  "effect:result_document_apply",
  MEMORY_APPLY_LABEL,
  "effect:db_repair:validation_cancellation",
  // The merge's terminal ingest publishes its transcript rows in its commit's group.
  "effect:result_member_merge/publish",
];
const FLOW_LABELS: Record<ProductFlow, Set<string>> = {
  "accept-merge": new Set(ACCEPT_MERGE_LABELS),
  "accept-merge-memories": new Set(ACCEPT_MERGE_LABELS),
  "accept-merge-memories-200": new Set(ACCEPT_MERGE_LABELS),
  "accept-merge-updates-16": new Set(ACCEPT_MERGE_LABELS),
  "accept-merge-updates-200": new Set(ACCEPT_MERGE_LABELS),
  accept: new Set([...CLOSURE_DREAM_LABELS, "effect:db_repair:validation_cancellation"]),
  "accept-sets-1": new Set([...CLOSURE_DREAM_LABELS, "effect:db_repair:validation_cancellation"]),
  "accept-sets-3": new Set([...CLOSURE_DREAM_LABELS, "effect:db_repair:validation_cancellation"]),
  "accept-no-round": new Set([]),
  /** The accepted child's chat companion and its closed notice to the goal coordinator. */
  "goalie-accept": new Set(["effect:db_repair:child_transition", "effect:db_repair:child_status"]),
  /** The approved plan's release into execution. */
  "approve-plan": new Set(["effect:approved_plan_release"]),
  "answer-question": new Set([]),
  /** The coordinator's spawn and its runtime acknowledgements. */
  "start-task": new Set([
    "effect:runtime_spawn",
    "signal:AgentSpawned",
    "signal:AgentStateChanged",
    "signal:AgentStateChanged/publish",
  ]),
  "ask-agent": new Set([]),
  assign: new Set([]),
  "cancel-task": new Set(["effect:memory_stage_discard"]),
};

/** The Result acceptance: an attempt moves `submitted` → `accepted`. */
const isAttemptAcceptance = (q: SqlQuery) =>
  q.sql.startsWith(
    'update "result_attempts" set "state" = $1, "updated_at" = $2 where (("result_attempts"."id" = $3) and ("result_attempts"."state" = $4))',
  );

type Caller = ReturnType<typeof appRouter.createCaller>;

interface Flow<R> {
  flow: ProductFlow;
  run: ProductRun;
  fixture: LiveTaskFixture;
  scope: RunScope;
  /** Runs after the fixture drained, before recording. */
  before?: (run: OpenRun) => Promise<void>;
  invoke: () => Promise<R>;
  /** Fixture signals emitted after the real response checkpoint. */
  afterResponse?: () => Promise<void>;
  cut: (c: {
    run: OpenRun;
    response: R;
    responseMark: SqlMark;
    settled: SqlMark;
  }) => CloseMarks | (() => CloseMarks) | Promise<CloseMarks | (() => CloseMarks)>;
  inputs?: "once" | "skip";
  record?: boolean;
  extra?: () => Record<string, SqlSlice>;
}

// Each child has fresh module state, authentication and pool; only committed PG rows survive.
it.skipIf(!process.env.UNC_ACCEPT_RESTART_FIXTURE)(
  "subprocess accept journal worker",
  async () => {
    const fixture = JSON.parse(process.env.UNC_ACCEPT_RESTART_FIXTURE ?? "{}") as {
      url: string;
      token: string;
      ref: string;
      requestId: string;
      crash: boolean;
      responseFile: string;
      runtime: RuntimePresence;
    };
    const pool = new Pool({ connectionString: fixture.url });
    const db = withDispatchCollection(drizzle({ client: pool, relations: appRelations }));
    setTestDb(db);
    acceptJournalCrash.remaining = fixture.crash ? 1 : 0;
    // The other replica owns the socket and its lease throughout both requests.
    installRuntimeReplicaPort({
      changed: () => undefined,
      remote: (id) => (id === fixture.runtime.runtimeId ? fixture.runtime : undefined),
      remoteIds: () => [fixture.runtime.runtimeId],
      presenceComplete: () => true,
      send: ({ authority, beforeDispatch, dispatchFence, ...request }) => {
        const bridge = must(process.env.UNC_ACCEPT_RESTART_BRIDGE, "owner bridge");
        if ((beforeDispatch && !beforeDispatch.policy) || (dispatchFence && !dispatchFence.policy))
          throw new Error("Unregistered policy cannot cross the owner bridge");
        return fetch(bridge, {
          method: "POST",
          body: JSON.stringify({
            ...request,
            authority: authority && {
              runtimeId: authority.runtimeId,
              connectionId: authority.connectionId,
              activeConnectionSeq: authority.activeConnectionSeq,
            },
            before: beforeDispatch?.policy,
            fence: dispatchFence?.policy,
          }),
        }).then(async (reply) => {
          if (!reply.ok) throw new Error(await reply.text());
          return reply.json() as Promise<CommandAckMessage>;
        });
      },
    });
    try {
      const response = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${fixture.token}`,
            "mcp-protocol-version": "2024-11-05",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: fixture.requestId,
            method: "tools/call",
            params: { name: "accept", arguments: { ref: fixture.ref } },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const result: unknown = await response.json();
      writeFileSync(fixture.responseFile, JSON.stringify(result));
      expect(result).toMatchObject({ result: ACCEPT_OK });
      expect(fixture.crash, "crash worker must stop before returning").toBe(false);
    } finally {
      installRuntimeReplicaPort(undefined);
      setTestDb(null);
      await pool.end();
    }
  },
  180_000,
);

describePostgres("product SQL budgets", () => {
  let afterRuntimeSignal:
    | ((signal: { type: string; agentId?: string }) => void | Promise<void>)
    | undefined;
  if (process.env.UNC_ACCEPT_RESTART_FIXTURE) {
    it.skip("parent-only budget fixtures", () => undefined);
    return;
  }
  const originalEffectClaim = effectClaims.claimEffects;
  // Stack-ordered hooks run this after the harness has restored its owned spy.
  afterAll(() => {
    expect(effectClaims.claimEffects).toBe(originalEffectClaim);
  });
  const h = createSqlBudgetHarness({
    label: "product-sql-budget",
    reportPrefix: "PRODUCT_SQL_BUDGET",
    labelEffects: true,
    labelSignals: true,
    runtimeEffects: true,
    runtimeRemovals: true,
    // This fake runtime does not implement ConfigureToolchains.
    capabilities: HOST_RUNTIME_CAPABILITIES.filter(
      (capability) => capability !== TOOLCHAINS_CAPABILITY,
    ),
    backgroundRefresh: true,
    idleSweepBudget: "idleSweepBackgroundRefresh",
    afterSignal: (signal) => afterRuntimeSignal?.(signal),
  });

  it("charges queued drain SQL to the requesting owner rather than the releasing owner", async () => {
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const labels: string[] = [];
    const agentId = -1676;
    const opts = {
      background: { db: h.db, kind: "dispatch" as const, retainSettledConversationRevive: false },
      runner: () => Promise.resolve("empty" as const),
      fallback: "queue" as const,
    };
    const first = inSqlPhase("effect:runtime_spawn", () =>
      runDirectDrain(
        agentId,
        async () => {
          labels.push(sqlPhaseLabel());
          entered();
          await blocked;
          return "empty" as const;
        },
        opts,
      ),
    );
    await started;
    const second = inSqlPhase("signal:AgentStateChanged", () =>
      runDirectDrain(
        agentId,
        () => {
          labels.push(sqlPhaseLabel());
          expect(activeDrainPassAgent()).toBe(agentId);
          return Promise.resolve("empty" as const);
        },
        opts,
      ),
    );
    release();
    await Promise.all([first, second]);
    expect(labels).toEqual(["effect:runtime_spawn", "signal:AgentStateChanged"]);
  });

  /* ── requests ── */

  async function trpc<T>(fixture: LiveTaskFixture, call: (caller: Caller) => Promise<T>) {
    const ctx = await inSqlPhase("auth", () => createTRPCContext(new Headers(fixture.headers)));
    return inSqlPhase("pre-tx", () => call(appRouter.createCaller(ctx)));
  }

  async function measure<R>(spec: Flow<R>): Promise<{ m: Measurement; response: R; run: OpenRun }> {
    const run = await h.openRun(spec.scope);
    await spec.before?.(run);
    // Rendering fixture actions enters tRPC unmeasured. The measured request
    // must supply its own procedure boundary.
    h.state.procedureEntry = null;
    return h.withReplicaPort(async () => {
      h.startRecording(spec.run === "cold");
      const response = await spec.invoke();
      const responseMark = sqlMark(h.trace);
      await spec.afterResponse?.();
      await h.settle(run.scope.sockets);
      const settled = sqlMark(h.trace);
      const cut = await spec.cut({ run, response, responseMark, settled });
      const m = await h.closeRun(run, spec.flow, spec.run, cut, {
        teardown: isTeardown,
        inputs: spec.inputs,
        record: spec.record,
        extra: (): Record<string, SqlSlice> => {
          const queries = h.trace.queries.filter((q) => q.label === AGENT_DATA_REMOVAL_LABEL);
          const checkouts = h.trace.checkouts.filter((q) => q.label === AGENT_DATA_REMOVAL_LABEL);
          return {
            ...spec.extra?.(),
            ...(queries.length ? { removalService: { queries, checkouts } } : {}),
          };
        },
      });
      return { m, response, run };
    });
  }

  const responseCut = (c: { responseMark: SqlMark; settled: SqlMark }): CloseMarks => ({
    cumulative: { response: c.responseMark },
    settledFrom: c.responseMark,
    settled: c.settled,
  });

  /**
   * Charge only the added guardrail controls separately. Application reads,
   * gate SELECTs, card finalization and all raw transaction journals stay gated.
   */
  function guardrailQueries(all: readonly SqlQuery[]): Set<SqlQuery> {
    const overhead = new Set(
      all.filter((q) => /SELECT set_config\('lock_timeout',\s*CASE/.test(q.sql)),
    );
    const gates = all.filter(
      (q) =>
        q.sql.includes('from "runtime_authority_gates"') && /\bfor (?:share|update)\b/i.test(q.sql),
    );
    const gateCaps = new Set(
      gates.map((gate) =>
        all.findLast(
          (q) =>
            overhead.has(q) && q.transaction === gate.transaction && q.issuedAt < gate.issuedAt,
        ),
      ),
    );
    expect(gateCaps.has(undefined), "each authority gate has a lock cap").toBe(false);
    expect(gateCaps.size, "one lock cap per authority gate acquisition").toBe(gates.length);
    // A first start caps the waits of its own transactions too, each of them once.
    const startCaps = [...overhead].filter((q) => !gateCaps.has(q)).map((q) => q.transaction);
    expect(new Set(startCaps).size, "one start lock cap per transaction").toBe(startCaps.length);
    return overhead;
  }

  function guardrailCounts(queries: readonly SqlQuery[], overhead: Set<SqlQuery>) {
    return sqlCounts(queries.filter((q) => overhead.has(q)));
  }

  /** Freeze confirmation owns exactly three statements when the stop wins the race. */
  function goalieFreezeConfirmationCost(m: Measurement): 0 | 3 {
    const teardown = must(m.buckets.teardown, "freeze teardown");
    const queries = teardown.queries.filter((query) => query.label === "effect:runtime_stop");
    const writes = queries.filter((query) =>
      /^update "agents" set "goal_acceptance_freeze_stop_confirmed_at"/i.test(query.sql),
    );
    expect(writes.length).toBeLessThanOrEqual(1);
    const extra = writes.length === 1 ? 3 : 0;
    const lookups = queries.filter((query) => /^select "id" from "events"/i.test(query.sql));
    const wakeups = queries.filter((query) => /^insert into "scheduler_wakeups"/i.test(query.sql));
    expect(lookups).toHaveLength(extra === 3 ? 1 : 0);
    expect(wakeups).toHaveLength(extra === 3 ? 1 : 0);
    if (extra === 3) {
      const write = must(writes[0], "freeze confirmation");
      expect(write.transaction).not.toBeNull();
      expect(must(lookups[0], "exact exit").sql).toMatch(/payload"->>'spawnIncarnationId'/);
      expect(must(lookups[0], "exact exit").sql).toMatch(
        /payload"->>'streamObsoleteReason' IS NULL/,
      );
      expect(lookups[0]?.transaction).toBe(write.transaction);
      expect(wakeups[0]?.transaction).toBe(write.transaction);
    }
    expect(
      sqlCounts(teardown.queries.filter((q) => q.label !== AGENT_DATA_REMOVAL_LABEL)),
    ).toMatchObject({ statements: 92 + extra, transactions: 7, rollbacks: 0 });
    return extra;
  }

  const FIRST_START_DELIVERY = "delivery:first start spawn and assignment";

  function isSendLeaseExtension(q: SqlQuery): boolean {
    return (
      q.sql.startsWith('update "task_effects" set "lease_expires_at" = greatest(') &&
      q.sql.includes("clock_timestamp()")
    );
  }

  /**
   * Two legal first-start orders. After AgentSpawned commits, either the first-start
   * delivery or the AgentSpawned handler claims the queued assignment; the claimant
   * owns two readiness fences. Independently, the delivery's spawn-effect completion
   * may find a red notification to re-arm: four due-work statements in its
   * transaction plus one repeated demand read. Both are attributed query by query.
   */
  function firstStartOrder(
    m: Measurement,
    queries: readonly SqlQuery[],
  ): { signalDispatch: boolean; redRearm: Set<SqlQuery> } {
    if (m.flow !== "start-task" || m.run === "replay")
      return { signalDispatch: false, redRearm: new Set() };
    const claims = queries.filter((q) =>
      q.sql.startsWith('update "pending_agent_inputs" set "dispatch_claimed_at"'),
    );
    expect(claims, "first-start assignment claim").toHaveLength(1);
    const claimant = must(claims[0], "first-start assignment claim").label;
    expect([FIRST_START_DELIVERY, "signal:AgentSpawned"]).toContain(claimant);
    const delivery = queries.filter((q) => q.label === FIRST_START_DELIVERY);
    const rearmTx = delivery.find((q) => q.sql.includes('"due_work_update_0"'))?.transaction;
    const redRearm = new Set<SqlQuery>();
    if (rearmTx !== undefined && rearmTx !== null) {
      const rearm = delivery.filter(
        (q) =>
          q.transaction === rearmTx &&
          (q.sql.startsWith('select "tasks"."id", "tasks"."red_notified_at"') ||
            q.sql.startsWith('select "id" from "user_notifications"') ||
            q.sql.includes('"due_work_lock_0"') ||
            q.sql.includes('"due_work_update_0"')),
      );
      const demandReads = delivery.filter(
        (q) => q.transaction === null && q.sql.startsWith('select "id", "demand_at"'),
      );
      expect(rearm, "first-start red re-arm statements").toHaveLength(4);
      expect(demandReads, "first-start re-armed demand reads").toHaveLength(2);
      for (const q of [...rearm, must(demandReads[1], "repeated demand read")]) redRearm.add(q);
    }
    return { signalDispatch: claimant === "signal:AgentSpawned", redRearm };
  }

  /** Charge exactly the runtime → member admission locks, once per fresh first start. */
  function firstStartActorLockQueries(m: Measurement, queries: readonly SqlQuery[]): Set<SqlQuery> {
    if (m.flow !== "start-task" || m.run === "replay") return new Set();
    const runtimeLocks = queries.filter(
      (q) =>
        /^select "runtimes"\.account_id = /i.test(q.sql) &&
        q.sql.includes('from "runtimes"') &&
        /\bfor share\b/i.test(q.sql),
    );
    expect(runtimeLocks, "first-start runtime actor lock").toHaveLength(1);
    const runtimeLock = must(runtimeLocks[0], "first-start runtime actor lock");
    expect(runtimeLock.transaction).not.toBeNull();
    const memberLocks = queries.filter(
      (q) =>
        q.transaction === runtimeLock.transaction &&
        /^select "id" from "members"/i.test(q.sql) &&
        q.sql.includes('"members"."organization_id"') &&
        q.sql.includes('"members"."user_id"') &&
        /\bfor share\b/i.test(q.sql),
    );
    expect(memberLocks, "first-start membership lock").toHaveLength(1);
    const memberLock = must(memberLocks[0], "first-start membership lock");
    expect(queries.indexOf(runtimeLock)).toBeLessThan(queries.indexOf(memberLock));
    return new Set([runtimeLock, memberLock]);
  }

  function assertBudgets(
    m: Measurement,
    opts: { teardown?: boolean; expectedRollback?: (tx: readonly SqlQuery[]) => boolean } = {},
  ): void {
    const budgets = must(
      SQL_BUDGETS.product[m.flow as ProductFlow][m.run as ProductRun],
      `${m.flow}/${m.run} budgets`,
    );
    assertAcceptancePauseFamilies(m);
    const total = must(m.buckets.total, "total");
    const overhead = guardrailQueries(total.queries);
    const firstStartActorLocks = firstStartActorLockQueries(m, total.queries);
    const firstStart = firstStartOrder(m, total.queries);
    expect(
      total.queries.filter((q) =>
        /^(?:WITH counter AS|INSERT INTO project_task_card_counters)/i.test(q.sql.trim()),
      ),
      "counter allocation belongs to the combined root-final card statement",
    ).toHaveLength(0);
    const replay = m.run === "replay" || m.run === "retry";
    const caps = total.queries.filter((q) =>
      /SELECT set_config\('lock_timeout',\s*CASE/.test(q.sql),
    );
    // The service pass and each send or re-arm have their own authority gate.
    const capPins: Record<ProductFlow, number> = {
      "accept-merge": 20,
      "accept-merge-memories": 20,
      "accept-merge-memories-200": 20,
      "accept-merge-updates-16": 20,
      "accept-merge-updates-200": 20,
      accept: 20,
      "accept-sets-1": 20,
      "accept-sets-3": 32,
      "accept-no-round": 2,
      "goalie-accept": 10,
      "cancel-task": 2,
      "approve-plan": 2,
      "answer-question": 2,
      // The spawned agent's MCP delivery adds one reachability-fenced transaction.
      // Admission, the spawn mark and the spawn send each cap their own lock waits.
      "start-task": 14,
      "ask-agent": 2,
      assign: 2,
    };
    // Rejected MCP identities publish nothing and do not reach the runtime fence.
    const rejectedMcp =
      (m.flow === "ask-agent" || m.flow === "assign") && m.publication.markerInserts === 0;
    expect(caps, `${m.flow}/${m.run}: exact gate-control cost`).toHaveLength(
      replay || rejectedMcp ? 0 : capPins[m.flow as ProductFlow],
    );
    expect(guardrailCounts(total.queries, overhead)).toMatchObject({
      statements: caps.length,
      transactions: 0,
    });
    const freezeExtra =
      m.flow === "goalie-accept" && opts.teardown ? goalieFreezeConfirmationCost(m) : 0;
    // Mixed normal/service demand requires two ordered table upserts instead of
    // one. Only the extra service INSERT is charged; idle lanes get no allowance.
    const serviceWakeups = new Set<SqlQuery>();
    const wakeupTransactions = new Map<SqlQuery["transaction"], SqlQuery[]>();
    for (const query of total.queries) {
      if (!/^insert into "scheduler_(?:service_)?wakeups"/i.test(query.sql)) continue;
      const rows = wakeupTransactions.get(query.transaction) ?? [];
      rows.push(query);
      wakeupTransactions.set(query.transaction, rows);
    }
    for (const [transaction, writes] of wakeupTransactions) {
      const service = writes.filter((q) =>
        q.sql.startsWith('insert into "scheduler_service_wakeups"'),
      );
      const normal = writes.filter((q) => q.sql.startsWith('insert into "scheduler_wakeups"'));
      // Product fixtures have one runtime; collection writes each demanded lane once.
      expect(service.length).toBeLessThanOrEqual(1);
      expect(normal.length).toBeLessThanOrEqual(1);
      if (service.length && normal.length) {
        expect(transaction).not.toBeNull();
        for (const query of service) serviceWakeups.add(query);
      }
    }
    // Closure arms normal work and service removal in one owner transaction;
    // replay and other product mutations have no mixed-lane surcharge.
    expect(serviceWakeups.size, `${m.flow}/${m.run}: mixed-lane upserts`).toBe(
      !replay &&
        (m.flow.startsWith("accept") || m.flow === "goalie-accept" || m.flow === "cancel-task")
        ? 1
        : 0,
    );
    console.info(
      "PRODUCT_SERVICE_WAKEUPS",
      JSON.stringify({
        flow: m.flow,
        run: m.run,
        extra: Object.fromEntries(
          Object.entries(m.buckets).map(([key, bucket]) => [
            key,
            bucket.queries.filter((query) => serviceWakeups.has(query)).length,
          ]),
        ),
      }),
    );
    const adjusted = Object.fromEntries(
      Object.entries(budgets).map(([key, budget]) => {
        const queries = m.buckets[key]?.queries ?? [];
        const extra = guardrailCounts(queries, overhead);
        const serviceExtra = queries.filter((query) => serviceWakeups.has(query)).length;
        return [
          key,
          budget && {
            ...budget,
            statements:
              budget.statements +
              extra.statements +
              queries.filter((query) => firstStartActorLocks.has(query)).length +
              queries.filter((query) => firstStart.redRearm.has(query)).length +
              serviceExtra +
              (key === "teardown" ? freezeExtra : 0),
            transactions: budget.transactions + extra.transactions,
          },
        ];
      }),
    );
    h.assertBudgets(m, adjusted, {
      teardownEmpty: opts.teardown !== true,
      ...(opts.expectedRollback ? { expectedRollback: opts.expectedRollback } : {}),
    });
    const checkoutPins = PRODUCT_CHECKOUT_BUDGETS[m.flow as ProductFlow]?.[m.run as ProductRun];
    if (checkoutPins)
      for (const key of ["toSettled", "due", "total"] as const) {
        const bucket = must(m.buckets[key], key);
        // The re-armed demand read is autocommit: one pool checkout.
        const redRearmCheckouts = bucket.queries.filter(
          (q) => q.transaction === null && firstStart.redRearm.has(q),
        ).length;
        expect(bucket.checkouts.length, `${m.flow}/${m.run}/${key}: checkouts`).toBeLessThanOrEqual(
          checkoutPins[key] + redRearmCheckouts,
        );
      }
    if (m.flow === "goalie-accept") assertGoalieFence(m);
    if (m.flow === "start-task" && m.run !== "replay")
      assertFirstStartOwners(m, firstStartActorLocks, firstStart);
    // Cancel publishes its list and card notices after the terminal writer returns.
    const lazy = m.flow === "cancel-task" && !replay ? 2 : 0;
    expect(m.publication.lazyInserts, `${m.flow}/${m.run}: lazy publication groups`).toBe(lazy);
  }

  function assertFirstStartOwners(
    m: Measurement,
    actorLocks: ReadonlySet<SqlQuery>,
    order: { signalDispatch: boolean; redRearm: ReadonlySet<SqlQuery> },
  ): void {
    const audit = process.env.UNC_FIRST_START_AUDIT;
    if (audit) writeFileSync(`${audit}.${m.run}.json`, JSON.stringify(m));
    const all = must(m.buckets.toSettled, "first-start settled");
    const overhead = guardrailQueries(must(m.buckets.total, "total").queries);
    const phaseExtra = (label: string) =>
      all.queries.filter(
        (q) => q.label === label && (overhead.has(q) || actorLocks.has(q) || order.redRearm.has(q)),
      ).length;
    const redRearmExtra = all.queries.filter((q) => order.redRearm.has(q)).length;
    const actorLockExtra = all.queries.filter((q) => actorLocks.has(q)).length;
    expect(actorLockExtra).toBe(2);
    const extra = guardrailCounts(all.queries, overhead).statements;
    const spawnOwner = all.queries.filter((q) => q.label === "effect:runtime_spawn");
    expect(
      spawnOwner.filter(isSendLeaseExtension),
      "SpawnAgent extends the effect lease once at the send fence",
    ).toHaveLength(1);
    const firstDelivery = all.queries.filter((q) => q.label === FIRST_START_DELIVERY);
    const policyCuts = (queries: readonly SqlQuery[]) => {
      const policy = queries.filter(
        (q) =>
          q.sql.includes("WITH RECURSIVE applicable") &&
          (q.sql.startsWith("SELECT (") ||
            q.sql.includes('AS "hasReservation"') ||
            (q.transaction === null &&
              (q.sql.includes('from "tasks" left join "task_states"') ||
                (q.label === "effect:runtime_spawn" &&
                  (q.sql.includes('from "tasks" left join "task_effects"') ||
                    q.sql.includes('from "runtimes" left join "tasks"') ||
                    q.sql.includes('from "agents" left join "tasks"')))))),
      );
      return {
        policy: policy.length,
        advisory: policy.filter((q) => q.transaction === null).length,
        readiness: policy.filter((q) => q.sql.startsWith("SELECT ((")).length,
        resumeOwners: queries.filter(
          (q) =>
            q.sql.includes('from "task_agent_resume_owners"') ||
            q.sql.includes('AS locked_first_start left join "task_agent_resume_owners"') ||
            (q.sql.includes('AS "hasReservation"') &&
              q.sql.includes("FROM task_agent_resume_owners WHERE agent_id=")),
        ).length,
      };
    };
    // The accepted ACK sends no input: the spawn owner runs no send fence.
    expect(policyCuts(spawnOwner)).toEqual({
      policy: 8,
      advisory: 3,
      readiness: 0,
      resumeOwners: 4,
    });

    // Pre/postcommit send fences own separate lock-free reads. Do not combine
    // these cuts into a stale shared snapshot or exempt them from SQL accounting.
    // The assignment send runs here once Spawned commits, so its fences join this phase.
    // When the AgentSpawned handler claims the assignment, it owns two readiness fences.
    expect(policyCuts(firstDelivery)).toEqual(
      order.signalDispatch
        ? { policy: 3, advisory: 3, readiness: 2, resumeOwners: 0 }
        : { policy: 5, advisory: 3, readiness: 4, resumeOwners: 0 },
    );
    if (order.signalDispatch)
      expect(policyCuts(all.queries.filter((q) => q.label === "signal:AgentSpawned"))).toEqual({
        policy: 3,
        advisory: 0,
        readiness: 2,
        resumeOwners: 1,
      });

    const labels = [
      "pre-tx",
      "effect:runtime_spawn",
      "delivery:first start spawn and assignment",
      "delivery:first start integration mailbox wake",
      "delivery:first start detached upload purge",
      "auth",
      "runtime/other",
      "signal:AgentStateChanged",
      "signal:AgentSpawned",
    ];
    expect([...new Set(all.queries.map((q) => q.label))].sort()).toEqual([...labels].sort());
    const phases = Object.fromEntries(
      labels.map((label) => [
        label,
        sqlCounts(
          all.queries.filter((q) => q.label === label),
          all.checkouts.filter((c) => c.label === label),
        ),
      ]),
    );
    // Privacy owns one pre-tx checkout; legacy retirement owns one pre-claim checkout.
    const ownedPhasePins = [
      ["pre-tx", 107, 3, 7],
      ["effect:runtime_spawn", 111, 7, 26],
      ["delivery:first start spawn and assignment", 44, 5, 17],
      ["delivery:first start integration mailbox wake", 6, 1, 2],
      ["delivery:first start detached upload purge", 4, 1, 2],
      ["runtime/other", 1, 0, 1],
    ] as const;
    for (const [label, statements, transactions, checkouts] of ownedPhasePins) {
      const phase = must(phases[label], label);
      expect(phase.statements, label).toBeLessThanOrEqual(statements + phaseExtra(label));
      expect(phase.transactions, label).toBeLessThanOrEqual(transactions);
      expect(phase.checkouts, label).toBeLessThanOrEqual(checkouts);
    }
    // Generic runtime-spawn settlement can finish in its handler's continuation
    // or in the calling sweep. Preserve the raw split and gate their combined owner cost.
    const spawnPhases = [
      must(phases["effect:runtime_spawn"], "spawn handler"),
      must(phases["delivery:first start spawn and assignment"], "spawn sweep"),
    ];
    expect(spawnPhases.reduce((n, p) => n + p.statements, 0)).toBeLessThanOrEqual(
      127 +
        phaseExtra("effect:runtime_spawn") +
        phaseExtra("delivery:first start spawn and assignment"),
    );
    expect(spawnPhases.reduce((n, p) => n + p.transactions, 0)).toBeLessThanOrEqual(8);
    // Pre-claim retirement and a separately published red cursor each use one checkout.
    expect(
      spawnPhases.reduce((n, p) => n + must(p.checkouts, "spawn checkouts"), 0),
    ).toBeLessThanOrEqual(39);
    const receipts = sqlCounts(
      all.queries.filter((q) => q.label?.startsWith("signal:")),
      all.checkouts.filter((c) => c.label?.startsWith("signal:")),
    );
    const actual = sqlCounts(all.queries, all.checkouts);
    // Compare warm-owned work even in the cold run; cold authentication adds 7/1/2.
    const cold =
      m.run === "cold"
        ? { statements: 7, transactions: 1, checkouts: 2 }
        : { statements: 0, transactions: 0, checkouts: 0 };
    const owned = {
      statements: actual.statements - receipts.statements - cold.statements,
      transactions: actual.transactions - receipts.transactions - cold.transactions,
      checkouts:
        must(actual.checkouts, "actual checkouts") -
        must(receipts.checkouts, "receipt checkouts") -
        cold.checkouts,
    };
    const ownedExtra =
      guardrailCounts(
        all.queries.filter((q) => !q.label?.startsWith("signal:")),
        overhead,
      ).statements + redRearmExtra;
    const standalone = {
      statements: owned.statements + 100,
      transactions: owned.transactions + 8,
      checkouts: owned.checkouts + 25,
    };
    expect(standalone.statements, "standalone fixed receipt 100/8/25").toBeLessThanOrEqual(
      349 + ownedExtra + actorLockExtra,
    );
    expect(standalone.transactions).toBeLessThanOrEqual(21);
    expect(standalone.checkouts).toBeLessThanOrEqual(79);
    const integratedWarm = {
      statements: actual.statements - cold.statements,
      transactions: actual.transactions - cold.transactions,
      checkouts: must(actual.checkouts, "actual checkouts") - cold.checkouts,
    };
    // +1 slack: the idle signal's unclaimed-input check races the spawn drain's
    // claim; checking first costs it one no-op drain preflight (`select agents`).
    // +2 statements: transaction-local JIT disable at runtime-lock admission.
    const warmBudget = must(SQL_BUDGETS.product["start-task"].warm?.toSettled, "warm Start budget");
    expect(integratedWarm.statements, "integrated warm first-start").toBeLessThanOrEqual(
      warmBudget.statements + extra + actorLockExtra + redRearmExtra,
    );
    expect(integratedWarm.checkouts, "integrated warm first-start").toBeLessThanOrEqual(66);
    console.info(
      "PRODUCT_START_OWNERS",
      JSON.stringify({
        run: m.run,
        signalDispatch: order.signalDispatch,
        redRearm: redRearmExtra,
        actorLocks: actorLockExtra,
        charged: actual.statements - extra - actorLockExtra - redRearmExtra,
        phases,
        actual,
        receipts,
        owned,
        standalone,
        integratedWarm,
        guardrails: {
          statements: extra,
          ownedStatements: ownedExtra,
          integratedWithoutControls: integratedWarm.statements - extra,
        },
        integratedC11Residual: {
          statements: integratedWarm.statements - 248,
          checkouts: integratedWarm.checkouts - 60,
        },
      }),
    );
  }

  function assertGoalieFence(m: Measurement): void {
    const all = must(m.buckets.toSettled, "goalie settled");
    const wrapper = (label: string | undefined) =>
      /\/mcp-io-phase[12](?:$|\/)/.test(label ?? "") &&
      !/\/mcp-(?:handler|journal)(?:$|\/)/.test(label ?? "");
    const phase1 = all.queries.filter((q) => q.label?.endsWith("/mcp-io-phase1"));
    const phase2 = all.queries.filter((q) => q.label?.endsWith("/mcp-io-phase2"));
    const phase2Tx = must(
      phase2.find((q) => q.kind === "begin"),
      "post-IO BEGIN",
    ).transaction;
    const phase2Authority = phase2.filter(
      (q) => q.transaction === phase2Tx && !q.sql.includes("replica_publication_recoveries"),
    );
    const phase2Checkouts = all.checkouts.filter((c) => c.label?.endsWith("/mcp-io-phase2"));
    const authority = {
      statements: phase1.length + phase2Authority.length,
      transactions: [...phase1, ...phase2Authority].filter((q) => q.kind === "begin").length,
      checkouts:
        all.checkouts.filter((c) => c.label?.endsWith("/mcp-io-phase1")).length +
        Math.min(1, phase2Checkouts.length),
    };
    const publication = {
      statements: phase2.filter((q) => q.transaction !== phase2Tx).length,
      transactions: phase2.filter((q) => q.transaction !== phase2Tx && q.kind === "begin").length,
      checkouts: Math.max(0, phase2Checkouts.length - 1),
    };
    const poll = (label: string | undefined) => label?.endsWith("/mcp-poll") ?? false;
    const pollCounts = sqlCounts(
      all.queries.filter((q) => poll(q.label)),
      all.checkouts.filter((c) => poll(c.label)),
    );
    const inclusive = sqlCounts(
      all.queries.filter((q) => wrapper(q.label)),
      all.checkouts.filter((c) => wrapper(c.label)),
    );
    expect(
      inclusive.statements,
      "inclusive IO wrapper, controls + marker + postcommit publication",
    ).toBeLessThanOrEqual(31);
    // Each independently locked I/O phase discovers and rechecks the complete
    // pause scope, locks task/state, and reads applicability. Advisory ingress
    // and post-agent revalidation remain separate race boundaries.
    const pauseQueries = all.queries.filter((q) => wrapper(q.label));
    expect({
      discovery: pauseQueries.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable")).length,
      applicability: pauseQueries.filter(
        (q) => q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable"),
      ).length,
      taskLocks: pauseQueries.filter((q) =>
        q.sql.startsWith('select "id" from "tasks" where "tasks"."id" in'),
      ).length,
      stateLocks: pauseQueries.filter((q) =>
        q.sql.startsWith('select "task_id" from "task_states"'),
      ).length,
    }).toEqual({ discovery: 4, applicability: 4, taskLocks: 2, stateLocks: 2 });
    expect(authority.statements).toBeLessThanOrEqual(20);
    expect(authority.transactions).toBe(2);
    // One ingress applicability probe uses a pool checkout outside either I/O transaction.
    expect(authority.checkouts).toBe(3);
    expect(
      publication.checkouts,
      "publication checkouts independently measured",
    ).toBeLessThanOrEqual(2);
    expect(pollCounts.statements).toBeLessThanOrEqual(5);
    expect(pollCounts.transactions).toBe(1);
    expect(pollCounts.checkouts).toBe(1);
    const journal = sqlCounts(
      all.queries.filter((q) => q.label?.endsWith("/mcp-journal")),
      all.checkouts.filter((c) => c.label?.endsWith("/mcp-journal")),
    );
    expect(journal.statements).toBe(1);
    expect(journal.checkouts).toBe(0);
    const pollHandler = sqlCounts(
      all.queries.filter((q) => q.label?.endsWith("/mcp-poll/mcp-handler")),
      all.checkouts.filter((c) => c.label?.endsWith("/mcp-poll/mcp-handler")),
    );
    const marker = phase2.filter(
      (q) => q.transaction === phase2Tx && q.sql.includes("replica_publication_recoveries"),
    ).length;
    expect(marker).toBe(1);
    const handler = sqlCounts(
      all.queries.filter((q) => /\/mcp-io-phase[12]\/mcp-handler(?:$|\/)/.test(q.label ?? "")),
      all.checkouts.filter((c) => /\/mcp-io-phase[12]\/mcp-handler(?:$|\/)/.test(c.label ?? "")),
    );
    const auth = sqlCounts(
      all.queries.filter((q) => q.label === "auth"),
      all.checkouts.filter((c) => c.label === "auth"),
    );
    const outer = sqlCounts(
      all.queries.filter(
        (q) => !/\/mcp-(?:io-phase[12]|poll)(?:$|\/)/.test(q.label ?? "") && q.label !== "auth",
      ),
      all.checkouts.filter(
        (c) => !/\/mcp-(?:io-phase[12]|poll)(?:$|\/)/.test(c.label ?? "") && c.label !== "auth",
      ),
    );
    const partitions = [inclusive, journal, handler, pollCounts, pollHandler, auth, outer];
    expect(partitions.reduce((n, p) => n + p.statements, 0)).toBe(all.queries.length);
    expect(partitions.reduce((n, p) => n + must(p.checkouts, "partition checkouts"), 0)).toBe(
      all.checkouts.length,
    );
    console.info(
      "PRODUCT_MCP_FENCE",
      JSON.stringify({
        run: m.run,
        inclusive,
        authority,
        publication,
        poll: pollCounts,
        journal,
        phase1: sqlCounts(phase1),
        phase2: sqlCounts(phase2Authority),
        marker: { statements: marker, transactions: 0, checkouts: 0 },
        pollHandler,
        handler,
        auth,
        outer,
        endpoint: sqlCounts(all.queries, all.checkouts),
      }),
    );
  }

  /** Every `effect:`/`signal:` label of the run is acceptance work or teardown. */
  function assertClassified(m: Measurement): void {
    const allowed = FLOW_LABELS[m.flow as ProductFlow];
    const labels = new Set(must(m.buckets.total, "total").queries.map((q) => q.label ?? "-"));
    expect(
      [...labels].filter(
        (l) => /^(effect|signal|service):/.test(l) && !allowed.has(l) && !TEARDOWN_LABELS.has(l),
      ),
      `${m.flow}/${m.run}: unclassified background work`,
    ).toEqual([]);
  }

  function runCommandTypes(run: OpenRun): string[] {
    return [...new Set(h.runFrames(run).map((f) => f.type))].sort();
  }

  /** Domain rows of the given tasks; MCP audit events are counted apart. */
  async function rowCounts(taskIds: string[]) {
    const count = async (query: Promise<{ n: number }[]>) => must((await query)[0], "count").n;
    const n = sql<number>`count(*)::integer`;
    return {
      events: await count(
        h.observer
          .select({ n })
          .from(events)
          .where(and(inArray(events.taskId, taskIds), sql`${events.eventType} <> 'McpToolCall'`)),
      ),
      removals: await count(
        h.observer
          .select({ n })
          .from(agentDataRemovals)
          .innerJoin(agents, eq(agents.id, agentDataRemovals.agentId))
          .where(inArray(agents.taskId, taskIds)),
      ),
      mcpToolCalls: await count(
        h.observer
          .select({ n })
          .from(events)
          .where(and(inArray(events.taskId, taskIds), eq(events.eventType, "McpToolCall"))),
      ),
      inputs: await count(
        h.observer
          .select({ n })
          .from(pendingAgentInputs)
          .where(inArray(pendingAgentInputs.taskId, taskIds)),
      ),
      effects: await count(
        h.observer.select({ n }).from(taskEffects).where(inArray(taskEffects.taskId, taskIds)),
      ),
      agents: await count(
        h.observer.select({ n }).from(agents).where(inArray(agents.taskId, taskIds)),
      ),
      todos: await count(
        h.observer.select({ n }).from(todos).where(inArray(todos.taskId, taskIds)),
      ),
    };
  }

  async function newInputs(taskIds: string[], before: Set<string>) {
    return (
      await h.observer
        .select()
        .from(pendingAgentInputs)
        .where(inArray(pendingAgentInputs.taskId, taskIds))
    ).filter((row) => !before.has(row.id));
  }

  async function inputIds(taskIds: string[]): Promise<Set<string>> {
    return new Set((await newInputs(taskIds, new Set())).map((row) => row.id));
  }

  /** The single SendInput of the run carrying the one input created by the run. */
  async function ownSendInput(run: OpenRun, before: Set<string>, label: string): Promise<SqlMark> {
    const created = await newInputs(run.scope.taskIds, before);
    expect(
      created.map((row) => `${row.kind} target=${String(row.targetAgentId)}`),
      `${label}: one input created`,
    ).toHaveLength(1);
    const input = must(created[0], label);
    return h.sendInputMark(
      run,
      {
        attemptId: must(input.deliveryAttemptId, `${label}: input never claimed`),
        agentId: String(input.targetAgentId),
      },
      label,
    );
  }

  async function freshAccount() {
    resetAuthForTests();
    resetRuntimeConnectionsForTests();
    return h.createAccount();
  }

  async function sql1<T>(query: ReturnType<typeof sql>): Promise<T[]> {
    return (await h.observer.execute(query)).rows as T[];
  }

  const RESULT_APPLY_GOLDEN = new URL("./result-apply-golden.json", import.meta.url);

  /* ── acceptance fixtures ── */

  interface AcceptFixture {
    fixture: LiveTaskFixture;
    resultId: string;
    attemptId: string;
    publicationId?: string;
    roundId?: string;
    findingId?: string;
    memoryStageId?: string;
    /** Descriptions of the staged memories the acceptance applies. */
    memories?: string[];
    /** Every seeded finding of an `accept-sets-N` fixture. */
    findingIds?: string[];
    /** Runs after the pre-measurement drain, for state that drain would consume. */
    beforeMeasure?: () => Promise<void>;
    merge?: ReturnType<typeof vi.fn>;
  }

  /**
   * The heavy fixture: a repository-primary Result with its designated PR
   * publication, one running validation round on a live validator, one open
   * finding waiting for an owner decision, one staged memory change and one
   * document proposal. `memories`/`references`: stage that many new memories,
   * each linking to `references` shared memories seeded beforehand (the
   * per-memory and per-link graph work of memory application).
   */
  async function heavyAcceptFixture(
    opts: { memories: number; references: number; seeds?: number; updates?: number } = {
      memories: 1,
      references: 0,
    },
  ): Promise<AcceptFixture> {
    const { fixture, validatorId } = await liveTaskWithValidator(1, true);
    const s = fixture.scaffold;
    await updateTaskPolicy(h.db, s.taskId, {
      deliveryCode: "required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    const branch = `accept-merge-${s.taskId.slice(-8).toLowerCase()}`;
    const head = "b".repeat(40);
    await h.db.update(agents).set({ branchName: branch }).where(eq(agents.id, s.coordinator.id));
    await h.db.insert(artifacts).values({
      seq: 1,
      id: ulid(),
      projectId: s.projectId,
      taskId: s.taskId,
      agentId: s.coordinator.id,
      type: "commit",
      title: "Result head",
      refData: { sha: head, branch, message: "Result head" },
    });
    const session = buildMcpSession(s, "coordinator", {
      runtimeId: fixture.runtime.runtimeId,
      executionGeneration: 1,
    });
    const proposal = await createDocumentProposal(
      h.db,
      session,
      {
        title: "Release notes",
        kind: "general",
        body: "Apply after the repository merge.",
        rationale: "Ship the reviewed repository and document together.",
      },
      documentProposalMutationCommand(session, "create_document", 1),
    );
    const kindId = ulid();
    await h.db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Knowledge" });
    const links: string[] = [];
    const updates = opts.updates ?? 0;
    const seeds = Math.max(opts.seeds ?? opts.references, updates);
    for (let seq = 1; seq <= seeds; seq++) {
      await h.db.insert(memories).values({
        id: ulid(),
        projectId: s.projectId,
        seq,
        kindId,
        description: `Shared knowledge ${String(seq)}`,
        content: `Shared fact ${String(seq)}`,
      });
      links.push(`[link ${String(seq)}](memory://${String(seq)})`);
    }
    const descriptions =
      opts.memories === 1
        ? ["Accepted knowledge"]
        : Array.from({ length: opts.memories }, (_, i) => `Accepted knowledge ${String(i + 1)}`);
    const destination = await resolveMemoryWriteDestination(h.db, session);
    const stageIds: string[] = [];
    // With `updates`, shared memories 1..updates each get a staged content edit.
    for (let seq = 1; seq <= updates; seq++) {
      const staged = await writeStagedMemory(
        h.db,
        session,
        destination,
        "update_memory",
        { id: seq, content: `Updated fact ${String(seq)}` },
        2,
        new Set(),
      );
      stageIds.push(staged.stageId);
    }
    for (const [k, description] of descriptions.entries()) {
      // With `seeds`, memory k links seeds k, k+3 and k+7 (mod seeds).
      const memoryLinks =
        opts.seeds && opts.references
          ? [k, k + 3, k + 7].map((offset) => must(links[offset % seeds], "seed link"))
          : links;
      const staged = await writeStagedMemory(
        h.db,
        session,
        destination,
        "save_memory",
        {
          kind: "entity",
          description,
          content: ["Applied on acceptance", ...memoryLinks].join("\n"),
        },
        2,
        new Set(),
      );
      stageIds.push(staged.stageId);
    }
    const prId = `provider-pr-${s.taskId}`;
    const prNumber = 4242;
    let state: "open" | "merged" = "open";
    const status = () => ({
      id: prId,
      number: prNumber,
      state,
      webUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
      targetBranch: "main",
      headBranch: branch,
      headSha: head,
      sourceRepositoryId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      targetRepositoryId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      mergeCommitSha: state === "merged" ? MERGE_SHA : null,
      mergeable: true,
    });
    const merge = vi.fn(() => {
      state = "merged";
      return Promise.resolve(status());
    });
    fakeProvider.current = strictProvider({
      getPullRequestStatus: vi.fn(() => Promise.resolve(status())),
      mergePullRequest: merge,
    });
    const f: AcceptFixture = {
      fixture,
      resultId: "",
      attemptId: "",
      memoryStageId: must(stageIds[0], "staged memory"),
      memories: descriptions,
      merge,
    };
    f.beforeMeasure = async () => {
      // Review readiness needs exact CI for this PR. Submit inside the
      // fixture boundary so the measured merge closes the pending notice.
      const attempt = await commitResultSubmission(h.db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 1,
        expectedCycle: 1,
        request: {
          commandId: `submit-${s.taskId}`,
          summary: "Repository Result",
          include: [proposal.result_ref],
        },
        repository: {
          kind: "repository_snapshot",
          branch,
          headSha: head,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: { state: "open" },
        },
      });
      const [item] = await h.db
        .select()
        .from(resultItems)
        .where(
          and(
            eq(resultItems.attemptId, attempt.attemptId),
            eq(resultItems.registeredType, "repository_snapshot"),
          ),
        );
      const primary = must(item, "primary item");
      // Merge measurement begins from a completed, journal-backed publication.
      const publicationId = ulid();
      await seedCompletedResultPublication(h.db, {
        id: publicationId,
        projectId: s.projectId,
        taskId: s.taskId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        primaryItemId: primary.id,
        provider: "github",
        providerPullRequestId: prId,
        providerPullRequestNumber: prNumber,
        providerPullRequestUrl: `https://github.com/o/r/pull/${String(prNumber)}`,
        baseBranch: "main",
        headBranch: branch,
        submittedHeadSha: head,
      });
      f.resultId = attempt.resultId;
      f.attemptId = attempt.attemptId;
      f.publicationId = publicationId;
      const opened = await openRound(h.db, {
        target: {
          kind: "result",
          taskId: s.taskId,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: s.taskId },
        passes: [{ assignment: "Review the repository Result" }],
      });
      const pass = must(opened.validations[0], "validation pass");
      const finding = await seedPendingDecisionFinding(h.db, s, {
        validationId: pass.validationId,
        validatorAgentId: validatorId,
        proposal: "Rename the flag.",
      });
      f.roundId = opened.roundId;
      f.findingId = finding.findingId;
    };
    return f;
  }

  /** A provider whose unlisted methods fail the run. */
  function strictProvider(methods: Record<string, unknown>): TestProvider {
    return new Proxy(methods, {
      get(target, key) {
        if (typeof key === "string" && !(key in target) && key !== "then")
          throw new Error(`unexpected git provider call: ${key}`);
        return Reflect.get(target, key) as unknown;
      },
    }) as TestProvider;
  }

  /** A live fixture whose `count` validators (default one) are live on the fixture runtime. */
  async function liveTaskWithValidator(
    count = 1,
    verifiedGit = false,
  ): Promise<{
    fixture: LiveTaskFixture;
    validatorId: number;
    validatorIds: number[];
    roleIds: string[];
    roleNames: string[];
  }> {
    let validatorIds: number[] = [];
    let roleIds: string[] = [];
    let roleNames: string[] = [];
    const fixture = await h.createLiveTask(await freshAccount(), {
      verifiedGit,
      scaffold: verifiedGit ? undefined : { repository: false },
      beforeConnect: async (scaffold, runtimeId) => {
        const topology = await createValidatorTopology(h.db, scaffold, {
          count,
          runtimeIds: Array.from({ length: count }, () => runtimeId),
        });
        validatorIds = topology.validators.map((validator) => validator.agent.id);
        roleIds = topology.validators.map((validator) => validator.roleId);
        roleNames = topology.validators.map((validator) => validator.roleName);
        return validatorIds;
      },
    });
    return {
      fixture,
      validatorId: must(validatorIds[0], "validator"),
      validatorIds,
      roleIds,
      roleNames,
    };
  }

  /**
   * A plain submitted Result (no repository, memory or document); with
   * `round`, one running validation round on a live validator and a commit
   * (so the coordinator owes its review dream). Without, no commit: no dream
   * is owed, the clean teardown baseline.
   */
  async function plainAcceptFixture(opts: {
    round: boolean;
    /** `accept-sets-N`: N passes on N validators, each pass with 2 pending findings, and N plain queued notices. */
    sets?: number;
  }): Promise<AcceptFixture> {
    const sets = opts.sets ?? 0;
    const { fixture, validatorIds, roleIds, roleNames } = opts.round
      ? await liveTaskWithValidator(Math.max(sets, 1))
      : {
          fixture: await h.createLiveTask(await freshAccount(), {
            scaffold: { repository: false },
          }),
          validatorIds: [],
          roleIds: [],
          roleNames: [],
        };
    const taskId = fixture.scaffold.taskId;
    await updateTaskPolicy(h.db, taskId, {
      deliveryCode: "not_required",
      resultRequirement: "required",
      validationEffort: "off",
    });
    // A task with commits owes the coordinator's review dream. Backdated a
    // second so the commit plainly predates the Result's submission snapshot.
    if (opts.round)
      await h.db.insert(artifacts).values({
        seq: 2,
        id: ulid(),
        projectId: fixture.scaffold.projectId,
        taskId,
        agentId: fixture.scaffold.coordinator.id,
        type: "commit",
        title: "Work",
        refData: { sha: "e".repeat(40), branch: "work", message: "Work" },
        createdAt: sql`date_trunc('milliseconds', now()) - interval '1 second'`,
      });
    fakeProvider.current = strictProvider({});
    if (!opts.round) {
      const result = await seedSubmittedResultV2(h.db, taskId);
      return { fixture, resultId: result.resultId, attemptId: result.attemptId };
    }

    const f: AcceptFixture = { fixture, resultId: "", attemptId: "" };
    // Live validation intentionally delays the review-ready notification.
    // Open it after the required pre-action drain so this run owns that demand.
    f.beforeMeasure = async () => {
      const result = await seedSubmittedResultV2(h.db, taskId);
      f.resultId = result.resultId;
      f.attemptId = result.attemptId;
      const opened = await openRound(h.db, {
        target: { kind: "result", taskId, resultId: result.resultId, attemptId: result.attemptId },
        requester: { kind: "system", validatorOwnerTaskId: taskId },
        passes: Array.from({ length: Math.max(sets, 1) }, (_, i) => ({
          assignment: `Review the Result ${String(i + 1)}`,
          ...(sets > 0 ? { roleSlug: must(roleNames[i], "pass role") } : {}),
        })),
      });
      f.roundId = opened.roundId;
      if (sets === 0) return;
      // `accept-sets-N`: a settled earlier round left one open finding per
      // validator, seeded after the live round opens so the live validators
      // are still never-reviewed and take its passes. The acceptance's
      // target-wide cancellation closes them with the live round's findings.
      const findingIds: string[] = [];
      const prior = await seedValidationRound(h.db, fixture.scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        status: "settled",
        noticeSentAt: new Date(),
        passes: validatorIds.map((validatorAgentId, i) => ({
          kind: "result" as const,
          status: "completed" as const,
          requestedRoleId: must(roleIds[i], "pass role"),
          requestedRoleSlug: must(roleNames[i], "pass role"),
          purpose: "fresh" as const,
          isReverification: false,
          requesterKind: "system" as const,
          validatorAgentId,
          result: "fail",
        })),
      });
      for (const [i, pass] of prior.passes.entries()) {
        const finding = await seedValidationFinding(h.db, fixture.scaffold, {
          validationId: pass.id,
          attemptId: result.attemptId,
          title: `Earlier ${String(i + 1)}`,
        });
        findingIds.push(finding.findingId);
      }
      // Each pass runs on its own live validator.
      for (const [i, pass] of opened.validations.entries()) {
        const validatorAgentId = must(validatorIds[i], "pass validator");
        const [validator] = await h.db
          .select({ executionGeneration: agents.executionGeneration })
          .from(agents)
          .where(eq(agents.id, validatorAgentId));
        await h.db
          .update(validations)
          .set({
            validatorAgentId,
            validatorExecutionGeneration: must(validator, "validator row").executionGeneration,
            status: "running",
          })
          .where(eq(validations.id, pass.validationId));
        for (let k = 0; k < 2; k++) {
          const finding = await seedPendingDecisionFinding(h.db, fixture.scaffold, {
            validationId: pass.validationId,
            validatorAgentId,
            proposal: `Change ${String(i + 1)}.${String(k + 1)}`,
          });
          findingIds.push(finding.findingId);
        }
      }
      f.findingId = findingIds[0];
      f.findingIds = findingIds;
      const now = await h.dbNow();
      await h.db.insert(pendingAgentInputs).values(
        Array.from({ length: sets }, (_, i) => ({
          id: ulid(),
          taskId,
          targetAgentId: fixture.scaffold.coordinator.id,
          payload: `queued notice ${String(i + 1)}`,
          kind: "review_notice" as const,
          createdAt: new Date(now.getTime() + i),
        })),
      );
    };
    return f;
  }

  function reviewResult(
    f: AcceptFixture,
    decision: "accept" | "accept_and_merge",
    commandId: string,
  ) {
    const s = f.fixture.scaffold;
    let action: Awaited<ReturnType<typeof actionCredentials>>["action"] | undefined;
    const prepare = f.beforeMeasure;
    f.beforeMeasure = async () => {
      await prepare?.();
      ({ action } = await actionCredentials(h.db, s.taskId, "accept_deliverable", commandId));
    };
    return () =>
      trpc(f.fixture, (caller) =>
        caller.task.reviewResult({
          projectId: s.projectId,
          taskId: s.taskId,
          resultId: f.resultId,
          attemptId: f.attemptId,
          commandId,
          decision,
          ...(f.publicationId ? { resultPublicationId: f.publicationId } : {}),
          action: must(action, "rendered acceptance action"),
        }),
      );
  }

  async function acceptanceState(f: AcceptFixture) {
    const [row] = await sql1<Record<string, unknown>>(sql`
      SELECT r.state AS result, a.state AS attempt, ts.phase, ts.outcome,
        (SELECT json_agg(json_build_object('id', g.id, 'state', g.state) ORDER BY g.id)
           FROM agents g WHERE g.task_id = r.task_id) AS agents,
        (SELECT status FROM validation_rounds WHERE id = ${f.roundId ?? null}) AS round,
        (SELECT notice_sent_at IS NOT NULL FROM validation_rounds WHERE id = ${f.roundId ?? null})
          AS notice_sent,
        (SELECT count(*)::integer FROM agent_data_removals d JOIN agents g ON g.id = d.agent_id
           WHERE g.task_id = r.task_id) AS removals_pending,
        (SELECT json_build_object('status', status, 'decision', decision_status)
           FROM validation_findings WHERE id = ${f.findingId ?? null}) AS finding,
        (SELECT json_agg(state) FROM document_proposals WHERE task_id = r.task_id) AS proposals,
        (SELECT status FROM memory_stages WHERE id = ${f.memoryStageId ?? null}) AS memory_stage,
        (SELECT json_agg(m.description) FROM memories m JOIN tasks t ON t.project_id = m.project_id
           WHERE t.id = r.task_id) AS memories,
        (SELECT count(*)::integer FROM memory_connections c JOIN memories m ON m.id = c.from_memory
           JOIN tasks t ON t.project_id = m.project_id WHERE t.id = r.task_id) AS links,
        (SELECT state FROM result_member_merge_commands WHERE attempt_id = a.id) AS merge_command,
        (SELECT json_agg(json_build_object('claimed', p.delivery_attempt_id IS NOT NULL))
           FROM pending_agent_inputs p WHERE p.task_id = r.task_id
           AND p.notification_id LIKE 'validation-round:%:settlement') AS settlement_notices,
        (SELECT count(*)::integer FROM validation_findings
           WHERE id = ANY(string_to_array(${(f.findingIds ?? []).join(",")}, ',')::text[]) AND status = 'open') AS open_findings,
        (SELECT count(*)::integer FROM pending_agent_inputs p WHERE p.task_id = r.task_id
           AND p.payload LIKE 'queued notice %') AS queued_notices
      FROM task_results r JOIN result_attempts a ON a.id = ${f.attemptId}
      JOIN task_states ts ON ts.task_id = r.task_id
      WHERE r.id = ${f.resultId}`);
    return must(row, "acceptance state");
  }

  /**
   * The memory and document rows an acceptance writes, with row ids and
   * timestamps stripped and memory references resolved to seqs. Equal to the
   * golden snapshot taken on the goal base: batching changes no written byte.
   */
  async function appliedContentSnapshot(f: AcceptFixture) {
    const projectId = f.fixture.scaffold.projectId;
    const ID =
      /[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
    const normalize = (value: unknown, key = ""): unknown => {
      if (typeof value === "string") return value.replace(ID, "<id>");
      if (Array.isArray(value)) return value.map((v) => normalize(v));
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== "id" && !k.endsWith("_at"))
            .map(([k, v]) => [k, normalize(v, k)]),
        );
      if (key.endsWith("_at")) return null;
      // Agent ids are a serial shared by every test in the file.
      return key.endsWith("agent_id") && typeof value === "number" ? "<agent>" : value;
    };
    const table = async (query: ReturnType<typeof sql>) =>
      (await sql1<{ row: unknown }>(query)).map(({ row }) => JSON.stringify(normalize(row))).sort();
    return {
      memories: await table(
        sql`SELECT row_to_json(m) AS row FROM memories m WHERE m.project_id = ${projectId}`,
      ),
      connections: await table(sql`
        SELECT json_build_object('c', row_to_json(c), 'from_seq', fm.seq, 'to_seq', tm.seq) AS row
        FROM memory_connections c JOIN memories fm ON fm.id = c.from_memory
        JOIN memories tm ON tm.id = c.to_memory WHERE fm.project_id = ${projectId}`),
      chunks: await table(sql`
        SELECT json_build_object('c', row_to_json(c), 'seq', m.seq) AS row
        FROM memory_chunks c JOIN memories m ON m.id = c.memory_id WHERE m.project_id = ${projectId}`),
      stages: await table(
        sql`SELECT row_to_json(s) AS row FROM memory_stages s WHERE s.project_id = ${projectId}`,
      ),
      changelog: await table(
        sql`SELECT row_to_json(l) AS row FROM memory_changelog l WHERE l.project_id = ${projectId}`,
      ),
      graphDirty: await table(
        sql`SELECT row_to_json(g) AS row FROM memory_graph_dirty g WHERE g.project_id = ${projectId}`,
      ),
      documents: await table(
        sql`SELECT row_to_json(d) AS row FROM documents d WHERE d.project_id = ${projectId}`,
      ),
      revisions: await table(
        sql`SELECT row_to_json(r) AS row FROM document_revisions r WHERE r.project_id = ${projectId}`,
      ),
      proposals: await table(
        sql`SELECT row_to_json(p) AS row FROM document_proposals p WHERE p.task_project_id = ${projectId}`,
      ),
      documentChangelog: await table(
        sql`SELECT row_to_json(l) AS row FROM document_changelog l WHERE l.project_id = ${projectId}`,
      ),
      // Refs carry the per-fixture project slug.
      documentApplicationEvents: await table(sql`
        SELECT json_build_object('event_type', e.event_type, 'source', e.source,
          'agent_id', e.agent_id, 'dedupe_key', e.dedupe_key,
          'payload', regexp_replace(e.payload::text, 'unc://[^/"]+/', 'unc://<project>/', 'g')::jsonb)
          AS row
        FROM events e JOIN tasks t ON t.id = e.task_id
        WHERE t.project_id = ${projectId} AND e.event_type = 'ResultDocumentProposalApplied'`),
    };
  }

  /** Compares against (or, with `UNC_RESULT_APPLY_GOLDEN=write`, records) the golden snapshot. */
  async function expectAppliedContentGolden(flow: AcceptanceFlow, f: AcceptFixture) {
    const snapshot = await appliedContentSnapshot(f);
    const golden = JSON.parse(readFileSync(RESULT_APPLY_GOLDEN, "utf8")) as Record<string, unknown>;
    if (process.env.UNC_RESULT_APPLY_GOLDEN === "write") {
      writeFileSync(
        RESULT_APPLY_GOLDEN,
        `${JSON.stringify({ ...golden, [flow]: snapshot }, null, 2)}\n`,
      );
      return;
    }
    expect(
      snapshot,
      `${flow}: applied memories and documents equal the goal-base snapshot`,
    ).toEqual(golden[flow]);
  }

  /* ── acceptance runs ── */

  /** Effects a coordinator review dream hold parks (`holdTeardownForClosureReviewDream`). */
  /** Staged memories of the report-only `accept-merge-memories` variant. */
  const ACCEPT_MERGE_MEMORIES = 10;
  /** Shared memories each of those links to. */
  const MEMORY_REFERENCES = 3;
  /** `accept-merge-memories-200`: staged memories over `MEMORY_SEEDS` shared link targets. */
  const BULK_MEMORIES = 200;
  const MEMORY_SEEDS = 10;

  /**
   * The coordinator's review dream after closure: once its `memory_review`
   * prompt is sent, the fixture runtime plays the dream turn (Working on that
   * delivery, then Idle), so the closure teardown stops waiting for it.
   */
  function dreamTurn(f: AcceptFixture): Pick<RunScope, "afterDrainStep" | "consumedDeliveries"> {
    const coordinatorId = f.fixture.scaffold.coordinator.id;
    const consumed = new Set<string>();
    const afterDrainStep = async () => {
      if (consumed.size > 0) return;
      const [row] = await h.observer
        .select({ agent: agents, deliveryAttemptId: pendingAgentInputs.deliveryAttemptId })
        .from(agents)
        .innerJoin(
          pendingAgentInputs,
          and(
            eq(pendingAgentInputs.targetAgentId, agents.id),
            eq(pendingAgentInputs.kind, "memory_review"),
          ),
        )
        .where(eq(agents.id, coordinatorId))
        .limit(1);
      const sent = row?.deliveryAttemptId;
      if (!row?.agent.dreamingRequestedAt || !sent) return;
      if (
        !h.frames.some(
          (frame) =>
            frame.type === "SendInput" &&
            frame.agentId === String(coordinatorId) &&
            frame.deliveryAttemptId === sent,
        )
      )
        return;
      await h.waitForRuntimeSignals();
      consumed.add(`${String(coordinatorId)}:${sent}`);
      const identity = {
        type: "AgentStateChanged",
        agentId: String(coordinatorId),
        executionGeneration: row.agent.executionGeneration,
        spawnIncarnationId: must(row.agent.turnIncarnationId, "coordinator incarnation"),
        turnEpoch: row.agent.turnEpoch,
      };
      f.fixture.peer.ordered({
        ...identity,
        state: { newState: "working" },
        startedDeliveryId: sent,
      });
      await h.waitForRuntimeSignals();
      f.fixture.peer.ordered({ ...identity, state: { newState: "idle" } });
      await h.waitForRuntimeSignals();
    };
    return { afterDrainStep, consumedDeliveries: () => consumed };
  }

  async function assertTerminalRemovals(
    m: Measurement,
    run: OpenRun,
    taskId: string,
    command: "RemoveCheckout" | "RemoveAgent",
  ): Promise<void> {
    const owners = await h.observer
      .select({
        id: agents.id,
        worktreePath: agents.worktreePath,
        turnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(and(eq(agents.taskId, taskId), isNotNull(agents.runtimeId)))
      .orderBy(agents.id);
    expect(owners.length).toBeGreaterThan(0);
    expect(owners).toMatchObject(
      owners.map(({ id }) => ({ id, worktreePath: "", turnIncarnationId: null })),
    );
    const ownerIds = owners.map(({ id }) => id);
    const frames = h.runFrames(run);
    const removals = frames.filter(
      (frame) => frame.type === "RemoveCheckout" || frame.type === "RemoveAgent",
    );
    expect(removals.map((frame) => Number(frame.agentId)).sort((a, b) => a - b)).toEqual(ownerIds);
    expect(removals.map((frame) => frame.type)).toEqual(ownerIds.map(() => command));
    expect(removals.map((frame) => frame.sqlPhase)).toEqual(
      ownerIds.map(() => AGENT_DATA_REMOVAL_LABEL),
    );
    expect(
      frames.filter(
        (frame) => frame.type === "StopAgent" && frame.command.reason === "task terminal",
      ),
    ).toEqual([]);
    const isRemovalRequest = (q: SqlQuery) =>
      /^INSERT INTO "agent_data_removals" /i.test(q.sql.trim());
    const enqueue = h.commitMarkOf(
      isRemovalRequest,
      "the terminal writer commits one batched removal request",
    );
    expect(
      must(m.buckets.total, "terminal total")
        .queries.filter(isRemovalRequest)
        .map((q) => q.rowCount),
    ).toEqual([ownerIds.length]);
    const service = must(m.buckets.teardown, "terminal teardown").queries.filter(
      (q) => q.label === AGENT_DATA_REMOVAL_LABEL,
    );
    const sends = service.filter(
      (q) =>
        q.sql.startsWith('update "agent_data_removals" set "retry_at"') &&
        q.sql.includes('"attempted_at" ='),
    );
    expect(sends).toHaveLength(ownerIds.length);
    const deletes = service.filter((q) => q.sql.startsWith('delete from "agent_data_removals"'));
    expect(deletes.map((q) => q.rowCount)).toEqual(ownerIds.map(() => 1));
    expect(deletes.every((q) => q.transaction !== null)).toBe(true);
    const waiterWakes = service.filter((q) =>
      /^update "(integration_inbox_deliveries|task_handoffs)" set/.test(q.sql),
    );
    expect(waiterWakes.map((q) => q.sql.split(" ")[1])).toEqual([
      '"integration_inbox_deliveries"',
      '"task_handoffs"',
    ]);
    expect(waiterWakes[0]?.transaction).toBe(waiterWakes[1]?.transaction);
    expect(deletes.some((q) => q.transaction === waiterWakes[0]?.transaction)).toBe(true);

    for (const frame of removals) {
      expect(enqueue.queries).toBeLessThan(frame.mark.queries);
      const fence = must(
        service.find(
          (q) =>
            q.sql.startsWith('select "id" from "agent_data_removals" where') &&
            Number(q.parameters?.[2]) === Number(frame.agentId),
        ),
        "each wire command locks its exact removal row",
      );
      expect(fence.transaction).not.toBeNull();
      const tx = service.filter((q) => q.transaction === fence.transaction);
      const beforeSend = tx.filter((q) => (q.completedAt ?? Infinity) <= frame.sentAt);
      expect(beforeSend.map((q) => q.sql)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/from "runtime_authority_gates".*for share/),
          expect.stringMatching(/from "agent_data_removals".*for update/),
          expect.stringMatching(
            /from "scheduler_service_wakeups".*"lease_token".*for (?:share|update)/,
          ),
        ]),
      );
      expect(beforeSend.some((q) => sends.includes(q))).toBe(true);
      expect(must(tx.at(-1), "socket fence commit")).toMatchObject({ kind: "commit" });
      expect(must(tx.at(-1), "socket fence commit").issuedAt).toBeGreaterThanOrEqual(frame.sentAt);
    }
    expect(
      await h.observer
        .select({ id: agentDataRemovals.id })
        .from(agentDataRemovals)
        .where(inArray(agentDataRemovals.agentId, ownerIds)),
    ).toEqual([]);
  }

  async function acceptRun(
    flow: AcceptanceFlow,
    run: ProductRun,
    f: AcceptFixture,
    invoke: () => Promise<unknown>,
  ) {
    let from: SqlMark | null = null;
    // Result memory application, wherever its effect run lands (a subset of `accepted`).
    const memoryApply = (): SqlSlice => {
      const slice = sqlSlice(h.trace, must(from, "run start"));
      const queries = slice.queries.filter((q) => q.label === MEMORY_APPLY_LABEL);
      expect(queries.length, `${flow}: observed real memory application`).toBeGreaterThan(0);
      // Graph discovery and rewrites belong to the background refresh lane.
      expect(
        queries.some(
          (q) =>
            q.sql.includes("<=>") ||
            /(?:INSERT INTO|DELETE FROM) memory_chunk_neighbors/i.test(q.sql),
        ),
      ).toBe(false);
      expect(queries.some((q) => /UPDATE\s+"?memory_stages\b/i.test(q.sql))).toBe(true);
      expect(
        queries.some((q) =>
          /(?:INSERT INTO|UPDATE|DELETE FROM)\s+"?(?:documents|document_revisions)\b/i.test(q.sql),
        ),
      ).toBe(false);
      const checkouts = slice.checkouts.filter((c) => c.label === MEMORY_APPLY_LABEL);
      const budget = must(
        SQL_BUDGETS.product[flow][run]?.memoryApply,
        `${flow}/${run}: exact memory budget`,
      );
      expect(sqlCounts(queries, checkouts), `${flow}/${run}: memory-only subtotal`).toMatchObject(
        budget,
      );
      return { queries, checkouts };
    };
    const reviewNotice = async () => {
      const taskId = f.fixture.scaffold.taskId;
      const [row] = await h.observer
        .select({
          dueAt: tasks.reviewNotifyDueAt,
          token: tasks.reviewNotifyClaimToken,
          notifiedAt: tasks.ciGreenNotifiedAt,
          roundStatus: validationRounds.status,
          roundNoticeSentAt: validationRounds.noticeSentAt,
        })
        .from(tasks)
        .innerJoin(
          validationRounds,
          and(
            eq(validationRounds.taskId, tasks.id),
            eq(validationRounds.id, must(f.roundId, "the live validation round")),
            eq(validationRounds.attemptId, f.attemptId),
          ),
        )
        .where(eq(tasks.id, taskId));
      return must(row, "notice for the exact task and validation round");
    };
    const {
      m,
      response,
      run: measured,
    } = await measure({
      flow,
      run,
      fixture: f.fixture,
      scope: { ...h.scopeOf(f.fixture), ...dreamTurn(f), exactRuntimeSignals: true },
      before: async (opening) => {
        await f.beforeMeasure?.();
        if (f.roundId) {
          const roundId = f.roundId;
          const assignments = () =>
            h.observer
              .select({
                agentId: pendingAgentInputs.targetAgentId,
                attemptId: pendingAgentInputs.deliveryAttemptId,
              })
              .from(pendingAgentInputs)
              .innerJoin(
                validations,
                and(
                  eq(validations.taskId, pendingAgentInputs.taskId),
                  eq(validations.roundId, roundId),
                  eq(validations.assignmentTodoId, pendingAgentInputs.refId),
                  eq(validations.validatorAgentId, pendingAgentInputs.targetAgentId),
                ),
              )
              .where(eq(pendingAgentInputs.kind, "question"));
          // Finish the fixture's exact assignment handoffs, not a catalog lap:
          // the still-pending review notification belongs to measured acceptance.
          for (const agentId of new Set((await assignments()).map((row) => row.agentId))) {
            await dispatchPendingInputsForAgent(h.db, agentId);
          }
          await h.waitForRuntimeSignals();
          await h.settle(opening.scope.sockets);
          const initial = await assignments();
          expect(initial.length).toBeGreaterThan(0);
          expect(
            h
              .runFrames(opening)
              .filter((frame) => frame.type === "SendInput")
              .map((frame) => `${frame.agentId ?? ""}:${frame.deliveryAttemptId ?? ""}`)
              .sort(),
          ).toEqual(
            initial
              .map((row) => `${String(row.agentId)}:${must(row.attemptId, "assignment delivered")}`)
              .sort(),
          );
          opening.framesBefore = h.frames.length;
          expect(await reviewNotice()).toMatchObject({
            dueAt: expect.any(Date) as unknown,
            token: null,
            notifiedAt: null,
            roundStatus: "running",
            roundNoticeSentAt: null,
          });
        }
      },
      extra: (): Record<string, SqlSlice> => (f.memories ? { memoryApply: memoryApply() } : {}),
      invoke: () => {
        from = sqlMark(h.trace);
        return invoke();
      },
      cut:
        ({ responseMark, settled }) =>
        () => ({
          requestPath: { admission: responseMark },
          cumulative: {
            accepted: h.commitMarkOf(isAttemptAcceptance, `${flow}/${run}: Result acceptance`),
          },
          settledFrom: responseMark,
          settled,
        }),
    });
    if (f.roundId) {
      expect(await reviewNotice()).toMatchObject({
        dueAt: null,
        token: null,
        notifiedAt: null,
        roundStatus: "cancelled",
        roundNoticeSentAt: expect.any(Date) as unknown,
      });
    }
    await assertTerminalRemovals(m, measured, f.fixture.scaffold.taskId, "RemoveCheckout");
    assertClassified(m);
    if (f.merge) {
      // A local provider_merge_unresolved continuation is not an external failure.
      // A successful merge must not seed either registered operation's ledger key.
      const episodes = await h.observer.execute(sql`SELECT work_kind, first_failed_at, failure_count
        FROM external_failure_causes WHERE account_id = ${f.fixture.scaffold.accountId}`);
      expect(episodes.rows, `${flow}/${run}: local continuation creates no shared failure`).toEqual(
        [],
      );
    }
    return { m, response };
  }

  async function acceptReplay(
    flow: AcceptanceFlow,
    f: AcceptFixture,
    invoke: () => Promise<unknown>,
    taskIds: string[],
  ) {
    const counts = await rowCounts(taskIds);
    const { m, response, run } = await measure({
      flow,
      run: "replay",
      fixture: f.fixture,
      scope: {
        ...h.scopeOf(
          f.fixture,
          taskIds.filter((id) => id !== f.fixture.scaffold.taskId),
        ),
      },
      invoke,
      cut: responseCut,
    });
    expect(runCommandTypes(run), "replay wrote no runtime command").toEqual([]);
    return { m, response, counts, after: await rowCounts(taskIds) };
  }

  interface AcceptCase {
    fixture: () => Promise<AcceptFixture>;
    decision: "accept" | "accept_and_merge";
    /** Measured runs (default cold and warm, then the warm run's replay). */
    runs?: readonly ("cold" | "warm")[];
    /** The settled acceptance state. */
    expected: Record<string, unknown>;
  }

  const ACCEPTED = {
    result: "accepted",
    attempt: "accepted",
    phase: "closed",
    outcome: "success",
    // Every agent stopped by the closure teardown.
    agents: expect.not.arrayContaining([
      expect.objectContaining({ state: expect.not.stringMatching(/^unknown$/) as unknown }),
    ]) as unknown,
  };
  /**
   * The cancelled round's settlement notice resolves without a pending input
   * to the closed coordinator, so the closure teardown runs without waiting on
   * a review dream.
   */
  const RESOLVED_NOTICE = {
    round: "cancelled",
    notice_sent: true,
    settlement_notices: null,
    removals_pending: 0,
  };

  const ACCEPT_CASES: [AcceptanceFlow, AcceptCase][] = [
    [
      "accept-merge",
      {
        fixture: heavyAcceptFixture,
        decision: "accept_and_merge",
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          finding: { status: "closed", decision: "resolved" },
          proposals: ["applied"],
          memories: ["Accepted knowledge"],
          links: 0,
          memory_stage: "applied",
          merge_command: "committed",
        },
      },
    ],
    [
      // Report-only: how memory application grows per memory and per link.
      "accept-merge-memories",
      {
        fixture: () =>
          heavyAcceptFixture({ memories: ACCEPT_MERGE_MEMORIES, references: MEMORY_REFERENCES }),
        decision: "accept_and_merge",
        runs: ["warm"],
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          finding: { status: "closed", decision: "resolved" },
          proposals: ["applied"],
          memories: expect.arrayContaining(
            Array.from(
              { length: ACCEPT_MERGE_MEMORIES },
              (_, i) => `Accepted knowledge ${String(i + 1)}`,
            ),
          ) as unknown,
          links: ACCEPT_MERGE_MEMORIES * MEMORY_REFERENCES,
          memory_stage: "applied",
          merge_command: "committed",
        },
      },
    ],
    [
      // memoryApply only: 200 creates, each linking 3 of 10 seeded memories (13 units).
      "accept-merge-memories-200",
      {
        fixture: () =>
          heavyAcceptFixture({
            memories: BULK_MEMORIES,
            references: MEMORY_REFERENCES,
            seeds: MEMORY_SEEDS,
          }),
        decision: "accept_and_merge",
        runs: ["warm"],
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          finding: { status: "closed", decision: "resolved" },
          proposals: ["applied"],
          memories: expect.arrayContaining([
            "Accepted knowledge 1",
            `Accepted knowledge ${String(BULK_MEMORIES)}`,
          ]) as unknown,
          links: BULK_MEMORIES * MEMORY_REFERENCES,
          memory_stage: "applied",
          merge_command: "committed",
        },
      },
    ],
    [
      // memoryApply only: 16 staged edits of existing shared memories (one update unit).
      "accept-merge-updates-16",
      {
        fixture: () => heavyAcceptFixture({ memories: 0, references: 0, updates: 16 }),
        decision: "accept_and_merge",
        runs: ["warm"],
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          finding: { status: "closed", decision: "resolved" },
          proposals: ["applied"],
          memories: expect.arrayContaining([
            "Shared knowledge 1",
            "Shared knowledge 16",
          ]) as unknown,
          links: 0,
          memory_stage: "applied",
          merge_command: "committed",
        },
      },
    ],
    [
      // memoryApply only: 200 staged edits of existing shared memories (13 update units).
      "accept-merge-updates-200",
      {
        fixture: () => heavyAcceptFixture({ memories: 0, references: 0, updates: BULK_MEMORIES }),
        decision: "accept_and_merge",
        runs: ["warm"],
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          finding: { status: "closed", decision: "resolved" },
          proposals: ["applied"],
          memories: expect.arrayContaining([
            "Shared knowledge 1",
            `Shared knowledge ${String(BULK_MEMORIES)}`,
          ]) as unknown,
          links: 0,
          memory_stage: "applied",
          merge_command: "committed",
        },
      },
    ],
    ...([1, 3] as const).map((sets): [AcceptanceFlow, AcceptCase] => [
      sets === 1 ? "accept-sets-1" : "accept-sets-3",
      {
        fixture: () => plainAcceptFixture({ round: true, sets }),
        decision: "accept",
        runs: ["warm"],
        expected: {
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          open_findings: 0,
          queued_notices: 0,
        },
      },
    ]),
    [
      "accept",
      {
        fixture: () => plainAcceptFixture({ round: true }),
        decision: "accept",
        expected: { ...ACCEPTED, ...RESOLVED_NOTICE },
      },
    ],
    [
      "accept-no-round",
      {
        fixture: () => plainAcceptFixture({ round: false }),
        decision: "accept",
        expected: {
          ...ACCEPTED,
          round: null,
          notice_sent: null,
          settlement_notices: null,
          removals_pending: 0,
        },
      },
    ],
  ];

  it("groups advisory reads on one released connection without a transaction", async () => {
    const measure = async (run: () => Promise<void>) => {
      h.trace.start();
      const before = sqlMark(h.trace);
      try {
        await run();
      } finally {
        h.trace.stop();
      }
      return sqlCounts(
        h.trace.queries.slice(before.queries),
        h.trace.checkouts.slice(before.checkouts),
      );
    };
    const grouped = await measure(async () => {
      await withReadConnection(h.db, async (reader) => {
        await reader.execute(sql`select 1`);
        await reader.execute(sql`select 2`);
      });
    });
    expect(grouped).toMatchObject({ statements: 2, transactions: 0, checkouts: 1 });
    const nested = await measure(async () => {
      await h.db.transaction(async (tx) => {
        // The helper must keep the caller's exact transaction handle.
        await withReadConnection(tx, async (reader) => {
          expect(reader).toBe(tx);
          await reader.execute(sql`select 1`);
        });
      });
    });
    expect(nested).toMatchObject({ statements: 3, transactions: 1, checkouts: 1 });
    await expect(
      withReadConnection(h.db, async (reader) => {
        await reader.execute(sql`select 1`);
        throw new Error("advisory read failure");
      }),
    ).rejects.toThrow("advisory read failure");
    // The harness has a one-client pool: this cannot proceed if the failed scope leaked it.
    await h.db.execute(sql`select 1`);
  });

  it("joins an exact runtime predecessor before admitting a successor tick", async () => {
    const f = await h.createLiveTask(await h.createAccount());
    const [owner] = await h.observer
      .select()
      .from(agents)
      .where(eq(agents.id, f.scaffold.coordinator.id));
    if (!owner) throw new Error("missing predecessor owner");
    let entered!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((r) => {
      entered = r;
    });
    const held = new Promise<void>((r) => {
      release = r;
    });
    afterRuntimeSignal = (signal) => {
      if (signal.type === "AgentStateChanged" && signal.agentId === String(owner.id)) {
        entered();
        return held;
      }
      return Promise.resolve();
    };
    let advanced = false;
    try {
      f.peer.ordered({
        type: "AgentStateChanged",
        agentId: String(owner.id),
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: must(owner.turnIncarnationId, "predecessor incarnation"),
        turnEpoch: owner.turnEpoch,
        state: { newState: "idle" },
      });
      const successor = h.waitForRuntimeSignals().then(() => {
        advanced = true;
      });
      await reached;
      expect(advanced).toBe(false);
      release();
      await successor;
      expect(advanced).toBe(true);
    } finally {
      release();
      afterRuntimeSignal = undefined;
      await h.settle(h.scopeOf(f).sockets);
      await h.drainDue(h.scopeOf(f), new Set());
    }
  });

  it("orders copied claims by effective due time and id without changing evidence", () => {
    const leaseExpiresAt = new Date(100);
    const row = (id: string, available: number, retry: number | null) =>
      Object.freeze({
        id,
        availableAt: new Date(available),
        retryNotBefore: retry === null ? null : new Date(retry),
        leaseToken: `lease:${id}`,
        leaseExpiresAt,
      });
    const expected = [row("a", 10, null), row("b", 5, 10), row("c", 20, null), row("d", 1, 30)];
    for (const input of [[...expected], [...expected].reverse()]) {
      Object.freeze(input);
      const before = [...input];
      const ordered = orderClaimedEffects(input);
      expect(ordered).not.toBe(input);
      expect(ordered).toEqual(expected);
      expect(input).toEqual(before);
      for (const [index, item] of ordered.entries()) {
        expect(item).toBe(expected[index]);
        expect(item.leaseExpiresAt).toBe(leaseExpiresAt);
        expect(item.leaseToken).toBe(`lease:${item.id}`);
      }
    }
  });

  it("scopes one claim before awaiting and releases background and failed contexts", async () => {
    const driver = createCatalogDriver();
    const rows = [
      { id: "later", availableAt: new Date(20), retryNotBefore: null },
      { id: "earlier", availableAt: new Date(10), retryNotBefore: null },
    ];
    const original = vi.fn(() => Promise.resolve(rows));
    expect(await driver.claim(original)).toBe(rows);
    await driver.lap(new Date(0))("other", async () => {
      expect(await driver.claim(original)).toBe(rows);
    });
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let descendant: typeof rows | undefined;
    const batch = driver.lap(new Date(0))("socket-free-effects", async () => {
      const ordered = await driver.claim(async () => {
        entered();
        descendant = await driver.claim(original);
        await held;
        return rows;
      });
      expect(ordered).toEqual([...rows].reverse());
      expect(await driver.claim(original)).toBe(rows);
    });
    await reached;
    try {
      // An unrelated async chain must not inherit the active batch's slot.
      expect(await driver.claim(original)).toBe(rows);
    } finally {
      release();
    }
    await batch;
    expect(descendant).toBe(rows);
    let resume!: () => void;
    const resumeBackground = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let background!: Promise<typeof rows>;
    await expect(
      driver.lap(new Date(0))("socket-free-effects", () => {
        background = resumeBackground.then(() => driver.claim(original));
        return Promise.reject(new Error("failed catalog batch"));
      }),
    ).rejects.toThrow("failed catalog batch");
    resume();
    expect(await background).toBe(rows);
    expect(await driver.claim(original)).toBe(rows);
    await driver.lap(new Date(0))("socket-free-effects", async () => {
      expect(await driver.claim(original)).toEqual([...rows].reverse());
    });
  });

  it("orders real registered socket-free claims only inside the catalog driver", async () => {
    const fixture = await h.createLiveTask(await h.createAccount());
    const ids = [ulid(), ulid()];
    await h.observer.insert(taskEffects).values(
      ids.map((id, index) => ({
        id,
        taskId: fixture.scaffold.taskId,
        effectKind: "queue_hint" as const,
        originCycle: 1,
        target: `catalog-order:${id}`,
        availableAt: new Date(index === 0 ? 1 : 20),
        retryNotBefore: index === 0 ? new Date(30) : null,
      })),
    );
    const claim = h.catalogDriver.claim;
    const rawBatches: { id: string; availableAt: Date; retryNotBefore: Date | null }[][] = [];
    const driverClaim: typeof claim = (run) =>
      claim(async () => {
        const rows = [...(await run())].sort(
          (a, b) => a.availableAt.getTime() - b.availableAt.getTime(),
        );
        // Raw available-at/id order puts the delayed retry before earlier productive work.
        rawBatches.push(rows);
        return rows;
      });
    const claimSpy = vi.spyOn(h.catalogDriver, "claim").mockImplementation(driverClaim);
    const executed: effectClaims.ClaimedTaskEffect[] = [];
    const dispatchSpy = vi
      .spyOn(effectDispatcher, "runSocketFreeEffects")
      .mockImplementation((_db, options) => {
        executed.push(...(options?.claimedEffects ?? []));
        return Promise.resolve({
          claimed: 1,
          completed: 1,
          failed: 0,
          ambiguous: 0,
          notImplemented: 0,
          lostLease: 0,
        });
      });
    try {
      const frontier = new Date(100);
      expect(await h.catalogLap(frontier)("socket-free-effects")).toMatchObject({
        claimed: 2,
        failed: 0,
      });
      expect(frontier.getTime()).toBe(100);
      expect(executed.map((row) => row.id)).toEqual([ids[1], ids[0]]);
      const raw = must(rawBatches[0], "original claimed batch");
      expect(raw.map((row) => row.id)).toEqual(ids);
      for (const row of executed) {
        expect(row).toBe(raw.find((item) => item.id === row.id));
        expect(row).toMatchObject({
          state: "leased",
          attemptState: "claimed",
        });
        expect(typeof row.leaseToken).toBe("string");
        expect(row.leaseToken.length).toBeGreaterThan(0);
        expect(row.leaseExpiresAt).toBeInstanceOf(Date);
      }
      const persisted = await h.observer
        .select()
        .from(taskEffects)
        .where(inArray(taskEffects.id, ids));
      for (const row of executed) {
        const stored = must(
          persisted.find((item) => item.id === row.id),
          "persisted leased row",
        );
        expect(row.leaseToken).toBe(stored.leaseToken);
        expect(row.leaseExpiresAt).toEqual(stored.leaseExpiresAt);
        expect(row.availableAt).toEqual(stored.availableAt);
        expect(row.retryNotBefore).toEqual(stored.retryNotBefore);
      }
      expect(vi.mocked(effectClaims.claimEffects).mock.lastCall?.[1]).toMatchObject({
        lane: "db",
        limit: 4,
        now: new Date(100),
      });
      await h.observer
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(inArray(taskEffects.id, ids));
      executed.length = 0;
      expect(
        await runDueWorkJobBatch(h.db, "socket-free-effects", { now: new Date(100) }),
      ).toMatchObject({ claimed: 2, failed: 0 });
      // Outside drainDue's explicit driver, preserve the original returned order.
      expect(executed.map((row) => row.id)).toEqual(ids);
      expect(rawBatches[1]?.every((row, index) => row === executed[index])).toBe(true);
    } finally {
      claimSpy.mockRestore();
      dispatchSpy.mockRestore();
      await h.observer.delete(taskEffects).where(inArray(taskEffects.id, ids));
      await h.drainDue(h.scopeOf(fixture), new Set());
    }
  });

  it("preserves earlier productive timers when later work re-arms their owner", async () => {
    const ledger: string[] = [];
    const due = { a: 10 as number | null, b: 20 as number | null };
    let version = 1;
    let wallClock = 0;
    const observed: { name: string; tick: number }[] = [];
    const register = (name: "a" | "b") =>
      registerDueWorkJob({
        planCases: () => [],
        name: `ci7-frontier-${name}`,
        pollMs: 1,
        concurrency: 1,
        claim: (_db, { now }) => {
          observed.push({ name, tick: must(now, "catalog tick").getTime() });
          return Promise.resolve(
            due[name] !== null && now && due[name] <= now.getTime() ? [{ id: name }] : [],
          );
        },
        run: () => {
          if (name === "b") {
            ledger.push("B");
            version = 2;
            due.a = 30;
          } else ledger.push(`A:${String(version)}`);
          return Promise.resolve({ next: null });
        },
        complete: () => {
          due[name] = null;
          return Promise.resolve();
        },
      });
    const dispose = [
      registerDueWorkJob({
        planCases: () => [],
        name: "ci7-frontier-clock",
        pollMs: 1,
        concurrency: 1,
        claim: (_db, { now }) => {
          must(now, "clock fixture tick").setTime(999);
          wallClock = 25;
          return Promise.resolve([]);
        },
        run: () => Promise.resolve({ next: null }),
        complete: () => Promise.resolve(),
      }),
      register("b"),
      register("a"),
    ];
    try {
      expect(() => admissibleDueFrontier(new Date(0), [10, 20], 1)).toThrow("unresolved");
      for (let wave = 0; wave < 3; wave++) {
        const frontier = admissibleDueFrontier(
          new Date(wallClock),
          [due.a, due.b].filter((t): t is number => t !== null),
          0,
        );
        // The wall clock crosses B's deadline during the first lap; all jobs
        // still receive fresh Date objects at that lap's immutable horizon.
        const runCatalogJob = h.catalogLap(frontier);
        await runCatalogJob("ci7-frontier-clock");
        for (const name of ["b", "a"]) await runCatalogJob(`ci7-frontier-${name}`);
        expect(frontier.getTime()).toBe(wave === 0 ? 10 : wave === 1 ? 25 : 30);
      }
      expect(ledger).toEqual(["A:1", "B", "A:2"]);
      expect(observed).toEqual([
        { name: "b", tick: 10 },
        { name: "a", tick: 10 },
        { name: "b", tick: 25 },
        { name: "a", tick: 25 },
        { name: "b", tick: 30 },
        { name: "a", tick: 30 },
      ]);
      const empty = {
        claims: 0,
        effects: 0,
        receipts: 0,
        writes: 0,
        unresolved: 0,
        crossedEarlierBoundary: false,
      };
      expect(provenPollingOnly(empty)).toBe(true);
      for (const key of ["claims", "effects", "receipts", "writes", "unresolved"] as const)
        expect(provenPollingOnly({ ...empty, [key]: 1 })).toBe(false);
      expect(provenPollingOnly({ ...empty, crossedEarlierBoundary: true })).toBe(false);
    } finally {
      for (const unregister of dispose) unregister();
    }
  });

  /** Shape-specific policy costs stay counted at their actual ownership cuts. */
  function assertAcceptancePauseFamilies(m: Measurement): void {
    if (m.run === "replay" || m.run === "retry") return;
    const goalie = m.flow === "goalie-accept";
    if (!goalie && !m.flow.startsWith("accept")) return;
    const policy = (q: SqlQuery) =>
      q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable");
    const accepted = must(m.buckets.accepted, "acceptance pause owner").queries;
    const scopes = accepted.filter((q) =>
      q.sql.startsWith('delete from "task_agent_pause_scopes"'),
    );
    const owners = accepted.filter((q) => q.sql.includes('from "task_agent_resume_owners"'));
    expect(scopes).toHaveLength(1);
    expect(owners).toHaveLength(1);
    expect(scopes[0]?.transaction).not.toBeNull();
    expect(owners[0]?.transaction).toBe(scopes[0]?.transaction);
    const noRound = m.flow === "accept-no-round";
    const validators = noRound ? 0 : m.flow === "accept-sets-3" ? 3 : 1;
    const acceptedPolicy = accepted.filter(policy);
    expect(acceptedPolicy).toHaveLength(goalie ? 4 : validators);
    expect(acceptedPolicy.filter((q) => q.transaction === null)).toHaveLength(goalie ? 2 : 0);
    expect(accepted.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable"))).toHaveLength(
      goalie ? 2 : 0,
    );
    const due = must(m.buckets.due, "acceptance due owner").queries;
    // A round's review dream checks pause authority at quiescence and on both
    // state signals. The goalie's child notice uses its own wake transaction.
    const closedNoticeWake = goalie ? 4 : 0;
    expect(due.filter(policy)).toHaveLength(noRound ? 0 : (goalie ? 3 : 5) + closedNoticeWake);
    expect(due.filter((q) => policy(q) && q.transaction === null)).toHaveLength(noRound ? 0 : 2);
    expect(due.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable"))).toHaveLength(
      noRound ? 0 : 2,
    );
    const duePolicy = due.filter(policy);
    expect(duePolicy.filter((q) => q.label === "due:task-quiescence")).toHaveLength(
      noRound ? 0 : 3,
    );
    expect(duePolicy.filter((q) => q.label === "delivery:child-status-wake")).toHaveLength(
      closedNoticeWake,
    );
    expect(duePolicy.filter((q) => q.label === "signal:AgentStateChanged")).toHaveLength(
      goalie || noRound ? 0 : 2,
    );
    const tail = must(m.buckets.teardown, "acceptance terminal owner").queries;
    const probes = (label: string) => tail.filter((q) => q.label === label && policy(q));
    expect(probes("effect:runtime_stop")).toHaveLength(0);
    expect(probes(AGENT_DATA_REMOVAL_LABEL)).toHaveLength(goalie || noRound ? 0 : 3);
    expect(probes("effect:db_repair:runtime_agent_exit")).toHaveLength(goalie ? 2 : 0);
    expect(probes("signal:AgentExited")).toHaveLength(goalie ? 1 : validators);
    expect(tail.filter((q) => policy(q) && q.transaction === null)).toHaveLength(goalie ? 1 : 0);
  }

  /**
   * Two removal acknowledgements can close under one publication group or
   * split it. A split costs exactly one additional marker, eight statements
   * and one checkout, but no transaction. It is independent of recycle order.
   */
  function assertRemovalServiceCost(m: Measurement): number {
    const service = must(m.buckets.removalService, "agent data removal service");
    const merge = m.flow.startsWith("accept-merge");
    const threeValidators = m.flow === "accept-sets-3";
    const baseMarkers = threeValidators ? 5 : 3;
    const markers = service.queries.filter((q) =>
      q.sql.startsWith('insert into "replica_publication_recoveries"'),
    ).length;
    const split = markers - baseMarkers;
    expect([0, 1]).toContain(split);
    expect(sqlCounts(service.queries, service.checkouts)).toMatchObject({
      statements: (threeValidators ? 397 : merge ? 293 : 288) + 8 * split,
      transactions: threeValidators ? 33 : 25,
      checkouts: (threeValidators ? 124 : merge ? 106 : 101) + split,
    });
    return split;
  }

  /** Bounded pause authority is owned work, never an idle-poll exemption. */
  function assertTerminalPauseAuthority(m: Measurement): void {
    const paused = (q: SqlQuery) =>
      q.sql.startsWith("SELECT (") && q.sql.includes("WITH RECURSIVE applicable");
    const accepted = must(m.buckets.accepted, "terminal acceptance").queries;
    expect({
      validatorApplicability: accepted.filter(paused).length,
      scopeCleanup: accepted.filter((q) =>
        q.sql.startsWith('delete from "task_agent_pause_scopes"'),
      ).length,
      resumeOwners: accepted.filter((q) => q.sql.includes('from "task_agent_resume_owners"'))
        .length,
    }).toEqual({ validatorApplicability: 3, scopeCleanup: 1, resumeOwners: 1 });
    const due = must(m.buckets.due, "terminal due").queries;
    const quiescence = due.filter((q) => q.label === "due:task-quiescence");
    expect({
      discovery: quiescence.filter((q) => q.sql.startsWith("WITH RECURSIVE applicable")).length,
      applicability: quiescence.filter(paused).length,
      tasks: quiescence.filter((q) =>
        q.sql.startsWith('select "id" from "tasks" where "tasks"."id" in'),
      ).length,
      states: quiescence.filter((q) => q.sql.startsWith('select "task_id" from "task_states"'))
        .length,
    }).toEqual({ discovery: 2, applicability: 3, tasks: 1, states: 1 });
    const signals = due.filter((q) => q.label === "signal:AgentStateChanged");
    // The two receipts reuse their locked task/state/agent rows in the pause
    // savepoint. Pause-stop and applicability reads still run for each signal.
    expect({
      savepoints: signals.filter((q) => q.kind === "savepoint").length,
      releases: signals.filter((q) => q.kind === "release").length,
      tasks: signals.filter((q) => q.sql.startsWith('select "id", "project_id", "created_by"'))
        .length,
      agents: signals.filter((q) => q.sql.startsWith('select "id", "process_unconfirmed_at"'))
        .length,
      stops: signals.filter((q) => q.sql.includes("->'taskPause' IS NOT NULL")).length,
      applicability: signals.filter(paused).length,
    }).toEqual({ savepoints: 4, releases: 4, tasks: 0, agents: 3, stops: 2, applicability: 2 });
    const teardown = must(m.buckets.teardown, "terminal teardown").queries;
    const probes = (label: string) => teardown.filter((q) => q.label === label && paused(q)).length;
    expect({
      recycle: probes("effect:runtime_stop"),
      removal: probes(AGENT_DATA_REMOVAL_LABEL),
      exitRepair: probes("effect:db_repair:runtime_agent_exit"),
      exit: probes("signal:AgentExited"),
      // Each recycled validator retains its exit receipt and its pause check.
    }).toEqual({ recycle: 0, removal: 3, exitRepair: 0, exit: 3 });
  }

  function assertTerminalValidatorRecycles(f: AcceptFixture, exitFirst: number) {
    const peer = f.fixture.peer;
    const ids = [...new Set(peer.validatorRecycleActions.map((a) => a.commandId))];
    expect(ids).toHaveLength(3);
    expect(new Set(ids)).toEqual(
      new Set(peer.commands.filter((c) => c.type === "StopAgent").map((c) => c.commandId)),
    );
    for (const [index, id] of ids.entries())
      expect(
        peer.validatorRecycleActions.filter((a) => a.commandId === id).map((a) => a.stage),
      ).toEqual(
        index < exitFirst
          ? ["exit", "exit-completed", "ack"]
          : ["ack", "effect-completed", "exit", "exit-completed"],
      );
  }

  function signalRecycleConfirmations(m: Measurement): number {
    return must(m.buckets.total, "terminal total").queries.filter(
      (q) =>
        q.label === "signal:AgentExited" &&
        q.sql.startsWith('update "agents" set') &&
        q.sql.includes('"validator_recycle_stop_confirmed_at" ='),
    ).length;
  }

  function unscopedPublicationFinals(m: Measurement): SqlQuery[][] {
    const queries = must(m.buckets.due, "terminal due").queries;
    const deletes = queries.filter(
      (q) =>
        q.label === "runtime/other" &&
        q.sql.startsWith('delete from "replica_publication_recoveries"'),
    );
    return deletes.map((del) => {
      expect(del.transaction).not.toBeNull();
      const tx = queries.filter((q) => q.transaction === del.transaction);
      expect(tx.map((q) => q.kind)).toEqual(["begin", "statement", "statement", "commit"]);
      expect(tx[1]?.sql).toMatch(/^SELECT request.ordinal, request.kind/);
      expect(tx.every((q) => q.label === "runtime/other")).toBe(true);
      return tx;
    });
  }

  it("keeps the closed owner's terminal costs independent of the validator recycle order", async () => {
    const finals: number[] = [];
    for (const recycleOrder of ["ack-first", "exit-first-once"] as const) {
      const f = await plainAcceptFixture({ round: true, sets: 3 });
      f.fixture.peer.validatorRecycleOrder = recycleOrder;
      const invoke = reviewResult(f, "accept", ulid());
      const { m } = await acceptRun("accept-sets-3", "warm", f, invoke);
      assertBudgets(m, { teardown: true });
      assertTerminalPauseAuthority(m);
      assertTerminalValidatorRecycles(f, recycleOrder === "ack-first" ? 0 : 1);
      // The closed owner's teardown supersedes every recycle in either order.
      expect(signalRecycleConfirmations(m)).toBe(0);
      const due = must(m.buckets.due, "terminal due");
      expect(sqlCounts(due.queries, due.checkouts)).toMatchObject({
        statements: 265,
        transactions: 30,
        savepoints: 4,
        releases: 4,
        checkouts: 76,
      });
      const total = must(m.buckets.total, "terminal total");
      const split = assertRemovalServiceCost(m);
      expect(sqlCounts(total.queries, total.checkouts)).toMatchObject({
        statements: 1041 + 8 * split,
        transactions: 86,
        savepoints: 11,
        releases: 11,
        checkouts: 267 + split,
      });
      finals.push(unscopedPublicationFinals(m).length);
    }
    // No recycle confirmation publishes a frame, so no finalization moves into due.
    expect(finals[1]).toBe(must(finals[0], "ACK-first finalizations"));
  }, 120_000);

  it.each([
    ["accept", "ack-first", "cold/warm", ["cold", "warm"]],
    ["accept", "exit-first", "cold/warm", ["cold", "warm"]],
    ...(["ack-first", "exit-first"] as const).flatMap((order) =>
      (["cold", "warm"] as const).map((run) => ["accept-merge", order, run, [run]] as const),
    ),
  ] as const)(
    "socket validator recycle %s / %s / %s converges with one publication and exact closed costs",
    async (flow, order, _runName, runs) => {
      for (const run of runs) {
        const f =
          flow === "accept-merge"
            ? await heavyAcceptFixture()
            : await plainAcceptFixture({ round: true });
        f.fixture.peer.validatorRecycleOrder = order;
        const invoke = reviewResult(
          f,
          flow === "accept-merge" ? "accept_and_merge" : "accept",
          ulid(),
        );
        const { m, response } = await acceptRun(flow, run, f, invoke);
        const merging = flow === "accept-merge";
        const audit = process.env.UNC_SQL_BUDGET_AUDIT;
        if (audit)
          writeFileSync(
            `${audit}.validator-${order}.${flow}.${run}.json`,
            readFileSync(`${audit}.${flow}.${run}.json`),
          );
        if (!merging) assertBudgets(m, { teardown: true });
        const total = must(m.buckets.total, "recycle closed total");
        const due = must(m.buckets.due, "recycle due");
        // Empty integration-change-event and runtime-effect inventory polls are
        // counted independently as idle overhead, not as acceptance work.
        const idle = must(m.buckets.idle, "recycle idle polls");
        const changeLabel = "idle:remote-hook-change-consumer";
        const changes = idle.queries.filter((q) => q.label === changeLabel);
        // An idle change-consumer tick is its discovery select alone: no transaction.
        const ticks = changes.length;
        expect(ticks).toBeGreaterThanOrEqual(1);
        // The harness admits at most twelve deadline frontiers, one poll per job.
        expect(ticks).toBeLessThanOrEqual(12);
        const inventory = idle.queries.filter((q) => q.label === "idle:runtime-effects");
        expect(inventory.length).toBeGreaterThanOrEqual(1);
        expect(inventory.length).toBeLessThanOrEqual(ticks);
        expect(
          sqlCounts(
            inventory,
            idle.checkouts.filter((c) => c.label === "idle:runtime-effects"),
          ),
        ).toMatchObject({
          statements: inventory.length,
          transactions: 0,
          checkouts: inventory.length,
        });
        expect(
          sqlCounts(
            changes,
            idle.checkouts.filter((c) => c.label === changeLabel),
          ),
        ).toMatchObject({
          statements: ticks,
          transactions: 0,
          checkouts: ticks,
        });
        // The closed owner settles the validator's exit at its frozen generation
        // in either order, without a recycle confirmation or card publication.
        // Notification snapshots skip unchanged mutations; retained state signals
        // reuse their locked owner facts. Refresh discovery shares its lock query.
        const cold = run === "cold";
        expect(sqlCounts(due.queries, due.checkouts)).toMatchObject({
          statements: merging ? 472 : 263,
          transactions: merging ? 47 : 30,
          checkouts: merging ? 103 : 74,
          savepoints: merging ? 5 : 4,
          releases: merging ? 5 : 4,
          rollbacks: 0,
        });
        const actions = f.fixture.peer.validatorRecycleActions;
        expect(actions.map((a) => a.stage)).toEqual(
          order === "ack-first"
            ? ["ack", "effect-completed", "exit", "exit-completed"]
            : ["exit", "exit-completed", "ack"],
        );
        const effectId = must(actions[0], "ordered validator stop").commandId;
        const [stop] = await h.observer
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.id, effectId));
        expect(stop).toMatchObject({
          taskId: f.fixture.scaffold.taskId,
          effectKind: "runtime_stop",
          state: "succeeded",
        });
        const exactStop = must(stop, "exact recycle stop");
        const [owner] = await h.observer
          .select()
          .from(agents)
          .where(eq(agents.id, Number(exactStop.agentId)));
        // Superseded by the closed owner's teardown: the generation stays frozen.
        expect(owner).toMatchObject({
          executionGeneration: exactStop.executionGeneration,
          turnIncarnationId: null,
          state: "unknown",
          pid: null,
          validatorRecycleStopConfirmedAt: null,
        });
        expect(
          await h.observer
            .select()
            .from(taskEffectOrigins)
            .where(
              and(
                eq(taskEffectOrigins.taskId, exactStop.taskId),
                eq(taskEffectOrigins.originKey, `projection:${effectId}:recycle-confirm`),
              ),
            ),
        ).toHaveLength(0);
        const signalId = must(
          actions.find((a) => a.stage === "exit")?.signalId,
          "exact exit receipt",
        );
        expect(
          await h.observer
            .select()
            .from(runtimeSignalReceipts)
            .where(eq(runtimeSignalReceipts.signalId, signalId)),
        ).toMatchObject([
          {
            result: "completed",
            executionGeneration: exactStop.executionGeneration,
            spawnIncarnationId: exactStop.spawnIncarnationId,
          },
        ]);
        expect(
          total.queries.filter(
            (q) =>
              (q.label === "effect:runtime_stop" || q.label === "signal:AgentExited") &&
              q.sql.startsWith('update "agents" set') &&
              q.sql.includes('"execution_generation" =') &&
              q.sql.includes('"validator_recycle_stop_confirmed_at" ='),
          ),
          "no terminal generation projection",
        ).toHaveLength(0);
        expect(
          total.queries.filter(
            (q) =>
              q.label === "signal:AgentExited" &&
              q.sql.includes("INSERT INTO project_task_card_counters"),
          ),
        ).toHaveLength(0);
        const effects = await h.observer
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, exactStop.taskId));
        expect(
          effects.filter(
            (e) =>
              e.effectKind === "db_repair" &&
              e.target === exactStop.agentId &&
              JSON.stringify(e.payload).includes("runtime_agent_exit"),
          ),
        ).toHaveLength(0);
        expect(response).toMatchObject({
          commandOutcome: {
            replayed: false,
            state: expect.stringMatching(/^accepted/) as unknown,
          },
        });
        expect(await acceptanceState(f)).toMatchObject({
          ...ACCEPTED,
          ...RESOLVED_NOTICE,
          ...(merging ? { merge_command: "committed" } : {}),
        });
        const merge = merging ? must(f.merge, "provider merge") : undefined;
        if (merge) expect(merge).toHaveBeenCalledTimes(1);
        const replay = await acceptReplay(flow, f, invoke, [f.fixture.scaffold.taskId]);
        expect(replay.response).toMatchObject({ commandOutcome: { replayed: true } });
        expect(replay.after, "replay created nothing").toEqual(replay.counts);
        if (merge) expect(merge, "replay did not merge again").toHaveBeenCalledTimes(1);
        assertBudgets(replay.m);
        console.log(
          `VALIDATOR_ORDER_PROOF ${JSON.stringify({ flow, run, order, total: sqlCounts(total.queries, total.checkouts), due: sqlCounts(due.queries, due.checkouts), actions })}`,
        );
        if (merging) assertBudgets(m, { teardown: true });
        const split = assertRemovalServiceCost(m);
        expect(sqlCounts(total.queries, total.checkouts)).toMatchObject({
          statements: (merging ? (cold ? 1251 : 1244) : cold ? 783 : 776) + 8 * split,
          transactions: merging ? (cold ? 103 : 102) : cold ? 67 : 66,
          checkouts: (merging ? (cold ? 298 : 296) : cold ? 206 : 204) + split,
          savepoints: merging ? 8 : 7,
          releases: merging ? 8 : 7,
          rollbacks: 0,
        });
      }
    },
    180_000,
  );

  it("inventories every registered due-work queue, background refresh included", async () => {
    await h.assertInventoryCoverage(SQL_BUDGETS.idleSweepBackgroundRefresh);
  });

  it("keeps a safety heartbeat due mid-measurement outside owned assign costs", async () => {
    const samples = [];
    for (const forceDue of [false, true]) {
      const fixture = await h.createLiveTask(await freshAccount(), { liveWorker: true });
      const s = fixture.scaffold;
      const worker = must(s.worker, "worker");
      const token = await h.mcpToken(s, s.coordinator, "coordinator");
      const { m, response } = await measure({
        flow: "assign",
        run: "cold",
        fixture,
        scope: h.scopeOf(fixture),
        record: false,
        invoke: () =>
          h.callMcpTool(token, "assign", { agent_id: worker.wireName, content: "Check safety." }),
        cut: async (c) => {
          // The request has settled; force only its periodic heartbeat across
          // the deadline before the measured due drain, using database time.
          await h.observer
            .update(runtimes)
            .set({
              safetyCheckAt: forceDue
                ? sql`date_trunc('milliseconds', now()) - interval '1 second'`
                : sql`date_trunc('milliseconds', now()) + interval '1 hour'`,
            })
            .where(eq(runtimes.id, fixture.runtime.runtimeId));
          return responseCut(c);
        },
      });
      expect(response.result).toMatchObject(mcpCreated(1));
      expect(await mcpState(s.taskId)).toEqual({
        todos: [{ kind: "assignment", target: worker.id, completed: false }],
        inputs: [{ kind: "assignment", claimed: true }],
      });
      const due = must(m.buckets.due, "owned due");
      const periodic = must(m.buckets.periodic, "periodic accounting");
      const counts = sqlCounts(due.queries, due.checkouts);
      // An unchanged notification condition uses only the advisory read and
      // completion; empty cutover and runtime inventory polls belong to idle.
      expect(counts).toMatchObject({ statements: 22, transactions: 4, checkouts: 8 });
      expect(due.queries.some((q) => q.label === "due:task-notification-conditions")).toBe(true);
      expect(due.queries.some((q) => q.label?.includes("runtime-safety-check"))).toBe(false);
      if (forceDue) {
        expect(periodic.queries.length).toBeGreaterThanOrEqual(13);
        expect(periodic.queries.every((q) => q.label === "periodic:runtime-safety-check")).toBe(
          true,
        );
        const [owner] = await h.observer
          .select({ deadline: runtimes.safetyCheckAt })
          .from(runtimes)
          .where(eq(runtimes.id, fixture.runtime.runtimeId));
        expect(must(owner?.deadline, "rearmed safety deadline").getTime()).toBeGreaterThan(
          (await h.dbNow()).getTime(),
        );
      }
      for (const key of ["queries", "checkouts"] as const) {
        const recorded = ["total", "idle", "periodic"].flatMap<SqlCheckout>(
          (bucket) => must(m.buckets[bucket], bucket)[key],
        );
        expect(new Set(recorded)).toEqual(new Set<SqlCheckout>(h.trace[key]));
        expect(recorded).toHaveLength(h.trace[key].length);
      }
      samples.push({ due: counts, periodic: sqlCounts(periodic.queries, periodic.checkouts) });
    }
    expect(samples[1]?.due).toEqual(samples[0]?.due);
    console.log(`PERIODIC_SQL_PROOF ${JSON.stringify(samples)}`);
  }, 120_000);

  it.each(ACCEPT_CASES)(
    "%s: cold, warm and replay",
    async (flow, c) => {
      for (const run of c.runs ?? (["cold", "warm"] as const)) {
        const f = await c.fixture();
        const invoke = reviewResult(f, c.decision, ulid());
        const { m, response } = await acceptRun(flow, run, f, invoke);
        expect(response).toMatchObject({
          commandOutcome: { replayed: false, state: expect.stringMatching(/^accepted/) as unknown },
        });
        expect(await acceptanceState(f), `${flow}/${run}: accepted state`).toMatchObject(
          c.expected,
        );
        if (f.merge) expect(f.merge, "one provider merge").toHaveBeenCalledTimes(1);
        if (run === "warm" && c.decision === "accept_and_merge")
          await expectAppliedContentGolden(flow, f);
        assertBudgets(m, { teardown: true });
        if (run === "warm" && !c.runs) {
          const replay = await acceptReplay(flow, f, invoke, [f.fixture.scaffold.taskId]);
          expect(replay.response).toMatchObject({ commandOutcome: { replayed: true } });
          expect(replay.after, "replay created nothing").toEqual(replay.counts);
          if (f.merge) expect(f.merge, "replay merged nothing").toHaveBeenCalledTimes(1);
          assertBudgets(replay.m);
        }
      }
    },
    300_000,
  );

  /* ── goalie accept ── */

  interface GoalieFixture {
    fixture: LiveTaskFixture;
    childId: string;
    childCoordinatorId: number;
    resultId: string;
    attemptId: string;
    attemptRef: string;
    token: string;
  }

  /**
   * A goal whose live goalie accepts a child's submitted Result over MCP: the
   * child is in review with a live coordinator and a settled validation round;
   * the runtime answers the goal-branch head and merge-lineage probes.
   */
  async function goalieAcceptFixture(): Promise<GoalieFixture> {
    let childId = "";
    let childCoordinatorId = 0;
    const fixture = await h.createLiveTask(await freshAccount(), {
      verifiedGit: true,
      beforeConnect: async (scaffold, runtimeId) => {
        childId = ulid();
        const [owner] = await h.db
          .select({ remoteId: tasks.remoteId, baseBranch: tasks.baseBranch })
          .from(tasks)
          .where(eq(tasks.id, scaffold.taskId));
        if (!owner?.remoteId || !owner.baseBranch) throw new Error("Missing goalie repository pin");
        await createTaskWithLifecycle(h.db, {
          task: withTaskExecutionPolicy({
            id: childId,
            projectId: scaffold.projectId,
            number: scaffold.taskNumber + 1,
            kind: "regular",
            deliveryCode: "required",
            resultRequirement: "required",
            workflowId: scaffold.workflowId,
            goalTaskId: scaffold.taskId,
            parentTaskId: scaffold.taskId,
            relatedTaskId: scaffold.taskId,
            runtimeId,
            remoteId: owner.remoteId,
            baseBranch: owner.baseBranch,
            slug: `c-${childId.slice(-8).toLowerCase()}`,
            title: "Goal child",
            content: "Finish the child",
            requirePlanApproval: false,
            createdBy: scaffold.userId,
          }),
          commandId: `fixture:goalie-accept-child:${childId}`,
          ingress: "mcp_agent",
          receipt: { scope: "project", scopeId: scaffold.projectId },
        });
        await installLegacyTaskStatusPreset(h.db, childId, "review");
        const [coordinator] = await h.db
          .insert(agents)
          .values({
            taskId: childId,
            ...verifiedGitExecution(scaffold.projectId),
            runtimeId,
            roleId: scaffold.coordinatorRoleId,
            state: "unknown",
            agentConfig: { type: "claude", model: "sonnet" },
            worktreePath: `/worktrees/${childId}`,
            branchName: "child-branch",
            wireName: "coordinator",
            instanceIndex: 1,
          })
          .returning();
        childCoordinatorId = must(coordinator, "child coordinator").id;
        return [childCoordinatorId];
      },
    });
    const s = fixture.scaffold;
    await updateTaskPolicy(h.db, s.taskId, { kind: "goal" });
    await h.db.update(taskStates).set({ phase: "execute" }).where(eq(taskStates.taskId, s.taskId));
    await h.db
      .update(agents)
      .set({ branchName: "goal-branch" })
      .where(eq(agents.id, s.coordinator.id));

    const result = await seedSubmittedGoalChildResult(h.db, childId);
    const roundId = ulid();
    const serial = await allocateTaskOwnedProjectSerial(h.db, childId, "validation");
    await h.db.insert(validationRounds).values({
      id: roundId,
      projectId: s.projectId,
      taskId: childId,
      targetKind: "result",
      resultId: result.result_id,
      attemptId: result.attempt_id,
      status: "settled",
      settlementReason: "goalie accept fixture",
      settledAt: new Date(),
    });
    await h.db.insert(validations).values({
      id: ulid(),
      projectId: serial.projectId,
      number: serial.number,
      taskId: childId,
      roundId,
      attemptId: result.attempt_id,
      kind: "result",
      status: "completed",
      result: "goalie accept fixture complete",
      requesterKind: "goalie",
      requesterTaskId: s.taskId,
      completedAt: new Date(),
    });
    fixture.peer.responders.set("WorktreeStatus", {
      ackResult: () => ({
        gitBacked: true,
        branch: "goal-branch",
        head: MERGE_SHA,
        dirty: false,
        changedPaths: [],
        changedCount: 0,
      }),
    });
    fixture.peer.responders.set("InspectGitMerge", {
      ackResult: () => ({
        submittedSha: CHILD_HEAD,
        acceptedHeadSha: CHILD_HEAD,
        mergeCommitSha: MERGE_SHA,
        parentShas: ["d".repeat(40), CHILD_HEAD],
        submittedIsAncestor: true,
        acceptedIsAncestorOfMerge: true,
        canonicalHeadSha: MERGE_SHA,
        mergeIsOnCanonicalFirstParent: true,
      }),
    });
    fakeProvider.current = strictProvider({});
    return {
      fixture,
      childId,
      childCoordinatorId,
      resultId: result.result_id,
      attemptId: result.attempt_id,
      attemptRef: result.attempt_ref,
      token: await h.mcpToken(s, s.coordinator, "coordinator"),
    };
  }

  async function goalieState(g: GoalieFixture) {
    const [row] = await sql1<Record<string, unknown>>(sql`
      SELECT r.state AS result, a.state AS attempt, ts.phase, ts.outcome,
        (SELECT json_agg(json_build_object('id', x.id, 'state', x.state) ORDER BY x.id)
           FROM agents x WHERE x.task_id = r.task_id) AS agents,
        (SELECT json_agg(json_build_object('kind', p.kind, 'claimed', p.delivery_attempt_id IS NOT NULL))
           FROM pending_agent_inputs p WHERE p.task_id = ${g.fixture.scaffold.taskId}) AS goal_inputs
      FROM task_results r JOIN result_attempts a ON a.id = ${g.attemptId}
      JOIN task_states ts ON ts.task_id = r.task_id
      WHERE r.id = ${g.resultId}`);
    return must(row, "goalie accept state");
  }

  it("cancel-task commits removal before the ACK and replays without another command", async () => {
    const f = await h.createLiveTask(await freshAccount());
    const { taskId, projectId, coordinator } = f.scaffold;
    const worktreePath = "/tmp/cancel-task-checkout";
    await h.observer.update(agents).set({ worktreePath }).where(eq(agents.id, coordinator.id));
    const input = {
      projectId,
      id: taskId,
      commandId: ulid(),
      action: { kind: "abandon", ownerKind: "task", ownerId: null } as const,
    };
    const invoke = () =>
      trpc(f, (caller) => {
        h.markProcedureEntry();
        return caller.task.updateStatus(input);
      });
    const requested = Promise.withResolvers<undefined>();
    f.peer.hold = (command) => {
      if (command.type !== "RemoveCheckout") return false;
      requested.resolve(undefined);
      return true;
    };
    const scope = h.scopeOf(f);
    const fresh = measure({
      flow: "cancel-task",
      run: "warm",
      fixture: f,
      scope,
      invoke,
      cut: responseCut,
    });
    try {
      await Promise.race([
        requested.promise,
        fresh.then(() => {
          throw new Error("cancel did not send its checkout removal");
        }),
      ]);
      await h.waitForSqlPoolIdle();
      const pending = await h.observer
        .select({
          worktreePath: agents.worktreePath,
          attemptedAt: agentDataRemovals.attemptedAt,
          scope: agentDataRemovals.scope,
        })
        .from(agentDataRemovals)
        .innerJoin(agents, eq(agents.id, agentDataRemovals.agentId))
        .where(eq(agents.id, coordinator.id));
      expect(pending).toEqual([
        { worktreePath, scope: "checkout", attemptedAt: expect.any(Date) as unknown },
      ]);
    } finally {
      f.peer.hold = null;
      for (const id of f.peer.held) f.peer.ack(id);
      await fresh.catch(() => undefined);
    }
    const { m, response, run } = await fresh;
    expect(response.outcome).toBe("abandoned");
    await assertTerminalRemovals(m, run, taskId, "RemoveCheckout");
    assertClassified(m);
    assertBudgets(m, { teardown: true });

    const counts = await rowCounts([taskId]);
    const replay = await measure({
      flow: "cancel-task",
      run: "replay",
      fixture: f,
      scope,
      invoke,
      cut: responseCut,
    });
    expect(replay.response.outcome).toBe("abandoned");
    expect(runCommandTypes(replay.run)).toEqual([]);
    expect(await rowCounts([taskId])).toEqual(counts);
    assertBudgets(replay.m);
  }, 120_000);

  it("goalie-accept: cold, warm and replay", async () => {
    for (const run of ["cold", "warm"] as const) {
      const g = await goalieAcceptFixture();
      g.fixture.peer.freezeStopAgentId = g.childCoordinatorId;
      const requestId = `goalie-accept-${ulid()}`;
      const invoke = () => h.callMcpTool(g.token, "accept", { ref: g.attemptRef }, requestId);
      const taskIds = [g.fixture.scaffold.taskId, g.childId];
      const {
        m,
        response,
        run: measured,
      } = await measure({
        flow: "goalie-accept",
        run,
        fixture: g.fixture,
        scope: h.scopeOf(g.fixture, [g.childId]),
        invoke,
        cut:
          ({ responseMark, settled }) =>
          () => ({
            requestPath: { admission: responseMark },
            cumulative: {
              accepted: h.commitMarkOf(
                isAttemptAcceptance,
                `goalie-accept/${run}: Result acceptance`,
              ),
            },
            settledFrom: responseMark,
            settled,
          }),
      });
      assertClassified(m);
      await assertTerminalRemovals(m, measured, g.childId, "RemoveCheckout");
      expect(response.result, JSON.stringify(response)).toMatchObject(ACCEPT_OK);
      // The child's Result is accepted, the child closed and its coordinator
      // stopped; the goal coordinator took the child's closed notice.
      expect(await goalieState(g), `goalie-accept/${run}: accepted state`).toMatchObject({
        ...ACCEPTED,
        goal_inputs: [{ kind: "child_status_notice", claimed: true }],
      });
      expect(g.fixture.peer.freezeStopActions.map((action) => action.stage)).toEqual([
        "exit",
        "exit-completed",
        "ack",
      ]);
      assertBudgets(m, { teardown: true });
      if (run === "warm") {
        const counts = await rowCounts(taskIds);
        const replay = await measure({
          flow: "goalie-accept",
          run: "replay",
          fixture: g.fixture,
          scope: h.scopeOf(g.fixture, [g.childId]),
          invoke,
          cut: responseCut,
        });
        expect(replay.response.result, "replay answers the receipt").toMatchObject(ACCEPT_OK);
        // The runtime-I/O phase re-probes the goal branch head before the
        // receipt answers; no delivery, stop or spawn.
        expect(runCommandTypes(replay.run), "replay sends only the head probe").toEqual([
          "WorktreeStatus",
        ]);
        // Domain rows unchanged; a successful tools/call appends its McpToolCall audit event.
        expect(await rowCounts(taskIds), "replay created only its audit event").toEqual({
          ...counts,
          mcpToolCalls: counts.mcpToolCalls + 1,
        });
        assertBudgets(replay.m);
        const queries = must(replay.m.buckets.toSettled, "replay settled slice").queries;
        const audits = queries.filter((query) => /^insert into "events"/i.test(query.sql));
        expect(audits).toHaveLength(1);
        const journalTx = must(audits[0], "successful audit").transaction;
        expect(journalTx).not.toBeNull();
        const phase2 = queries.filter((query) => query.transaction === journalTx);
        expect(phase2.some((query) => /from "agents"[\s\S]*for update/i.test(query.sql))).toBe(
          true,
        );
        expect(
          phase2.some((query) => /from "tasks"[\s\S]*for no key update/i.test(query.sql)),
        ).toBe(true);
      }
    }
  }, 300_000);

  it.each(["missing", "wrong repository"] as const)(
    "goalie accept rejects a %s pin without sending InspectGitMerge",
    async (kind) => {
      const g = await goalieAcceptFixture();
      const s = g.fixture.scaffold;
      g.fixture.peer.freezeStopAgentId = g.childCoordinatorId;
      await h.openRun(h.scopeOf(g.fixture, [g.childId]));
      const remote =
        kind === "wrong repository"
          ? await attachFixtureRepository(
              h.db,
              { accountId: s.accountId, projectId: s.projectId },
              {
                repoUrl: "https://github.com/o/other",
                forgeRepoId: "999",
                name: "other",
              },
            )
          : null;
      await h.db
        .update(tasks)
        .set({ remoteId: remote?.id ?? null, baseBranch: remote?.defaultBranch ?? null })
        .where(eq(tasks.id, s.taskId));
      const response = await h.callMcpTool(g.token, "accept", { ref: g.attemptRef }, ulid());
      expect(response.result).toMatchObject({
        isError: true,
        content: [
          {
            text: expect.stringContaining(
              "goal worktree repository pin could not be verified",
            ) as unknown,
          },
        ],
      });
      const types = g.fixture.peer.commands.map((command) => command.type);
      expect(types).toContain("WorktreeStatus");
      expect(types).not.toContain("InspectGitMerge");
      expect(await goalieState(g)).toMatchObject({ result: "open", attempt: "submitted" });
      await h.openRun(h.scopeOf(g.fixture, [g.childId]));
    },
  );

  it("goalie accept replays durable acceptance after a pre-journal process restart", async () => {
    const g = await goalieAcceptFixture();
    const requestId = `goalie-restart-${ulid()}`;
    const pool = h.db.$client;
    if (!(pool instanceof Pool)) throw new Error("restart fixture requires PostgreSQL");
    const [database] = await sql1<{ name: string }>(sql`SELECT current_database() AS name`);
    const url = new URL(must(process.env.UNC_TEST_POSTGRES_URL, "PostgreSQL base URL"));
    url.pathname = `/${must(database, "fixture database").name}`;
    const directory = mkdtempSync(join(tmpdir(), "unc-accept-restart-"));
    const commands: string[] = [];
    const bridge = createServer((request, response) => {
      void (async () => {
        try {
          const relay = JSON.parse((await buffer(request)).toString()) as Omit<
            RuntimeRelayRequest,
            "beforeDispatch" | "dispatchFence"
          > & { before?: DispatchPolicy; fence?: DispatchPolicy };
          const owner =
            relay.authority ??
            must(
              localRuntimePresence().find((presence) => presence.runtimeId === relay.runtimeId),
              "relay session",
            );
          const authority = sessionAuthority(
            owner.runtimeId,
            owner.connectionId,
            owner.activeConnectionSeq,
          );
          const context = { db: h.db, authority, command: relay.message.command };
          const { before, fence } = relay;
          if (before) validateDispatchPolicy(before);
          if (fence) validateDispatchPolicy(fence);
          if (relay.message.command.type === "InspectGitMerge")
            expect(fence?.kind).toBe("repo-runtime");
          commands.push(relay.message.command.type);
          const ack = await sendCommandWithAckLocal(
            relay.runtimeId,
            relay.message,
            relay.timeoutMs,
            relay.requiredCapabilities,
            authority,
            before
              ? async () => {
                  await executeDispatchPolicy(context, before);
                }
              : undefined,
            fence
              ? Object.assign(
                  async (dispatch: () => void) => {
                    await executeDispatchPolicy(context, fence, dispatch);
                  },
                  { policy: fence },
                )
              : undefined,
          );
          response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(ack));
        } catch (error) {
          response.writeHead(500).end(String(error));
        }
      })();
    });
    await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    const address = bridge.address();
    if (!address || typeof address === "string") throw new Error("runtime bridge did not bind");
    const responseFile = join(directory, "response.json");
    const runChild = (crash: boolean) =>
      new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "node_modules/vitest/vitest.mjs",
            "run",
            "tests/concurrency/product-sql-budget.postgres.test.ts",
            "-t",
            "subprocess accept journal worker",
            "--maxWorkers=1",
          ],
          {
            env: {
              ...process.env,
              UNC_ACCEPT_RESTART_BRIDGE: `http://127.0.0.1:${address.port}`,
              UNC_ACCEPT_RESTART_FIXTURE: JSON.stringify({
                url: url.toString(),
                runtime: must(
                  localRuntimePresence().find(
                    (presence) =>
                      presence.runtimeId === g.fixture.runtime.runtimeId && presence.ready,
                  ),
                  "ready runtime on the socket owner",
                ),
                token: g.token,
                ref: g.attemptRef,
                requestId,
                crash,
                responseFile,
              }),
            },
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let output = "";
        const timer = setTimeout(() => {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
          reject(new Error(`accept subprocess timed out: ${output}`));
        }, 210_000);
        child.stdout.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.stderr.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve({ code, output });
        });
      });
    let failed = false;
    // Keep the real socket lease alive while fresh workers load independently.
    const ws = g.fixture.peer.ws;
    const heartbeat = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, 30_000).unref();
    try {
      const runWithRuntimeOwner = async (crash: boolean) => {
        const stop = new AbortController();
        const pump = (async () => {
          while (!stop.signal.aborted) {
            await runEffectSweep(h.db, {
              lane: "runtime",
              runtimeId: g.fixture.runtime.runtimeId,
              localSessions: localReadySessions(),
              limit: 10,
            });
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        })();
        try {
          return await runChild(crash);
        } finally {
          stop.abort();
          await pump;
        }
      };
      const first = await runWithRuntimeOwner(true);
      expect(first.code, first.output).not.toBe(0);
      expect(first.output).toContain("Worker exited unexpectedly");
      expect(commands).toContain("InspectGitMerge");
      // This observer is independent of both dead/request processes.
      expect(await goalieState(g)).toMatchObject(ACCEPTED);
      const ids = [g.fixture.scaffold.taskId, g.childId];
      const committed = await rowCounts(ids);
      expect(committed.mcpToolCalls).toBe(0);
      commands.length = 0;
      const replay = await runWithRuntimeOwner(false);
      expect(replay.code, replay.output).toBe(0);
      expect(JSON.parse(readFileSync(responseFile, "utf8"))).toMatchObject({ result: ACCEPT_OK });
      expect(commands).toEqual(["WorktreeStatus"]);
      expect(await rowCounts(ids)).toEqual({ ...committed, mcpToolCalls: 1 });
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      clearInterval(heartbeat);
      try {
        // Settle fixture demand while its runtime is connected; openRun also
        // asserts the shared inventory before another fixture resets connections.
        await h.openRun(h.scopeOf(g.fixture, [g.childId]));
      } catch (cleanup) {
        // A failed body leaves its demand behind; report the body's failure,
        // not the inventory it left.
        if (!failed) throw cleanup;
        console.error("accept restart cleanup failed after the test failed", cleanup);
      } finally {
        try {
          await new Promise<void>((resolve, reject) =>
            bridge.close((error) => {
              if (error) reject(error);
              else resolve();
            }),
          );
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    }
  }, 480_000);

  /* ── MCP: ask_agent, assign ── */

  const MCP_TOOLS: Record<McpFlow, "ask_agent" | "assign"> = {
    "ask-agent": "ask_agent",
    assign: "assign",
  };

  const TODO_KINDS: Record<McpFlow, string> = { "ask-agent": "question", assign: "assignment" };
  const mcpCreated = (id: number) => ({
    content: [{ type: "text", text: `#${String(id)}\tqueued` }],
  });

  async function mcpState(taskId: string) {
    const [row] = await sql1<Record<string, unknown>>(sql`
      SELECT
        (SELECT json_agg(json_build_object('kind', t.kind, 'target', t.target_agent_id, 'completed', t.completed) ORDER BY t.seq)
           FROM todos t WHERE t.task_id = ${taskId}) AS todos,
        (SELECT json_agg(json_build_object('kind', p.kind, 'claimed', p.delivery_attempt_id IS NOT NULL) ORDER BY p.id)
           FROM pending_agent_inputs p WHERE p.task_id = ${taskId}) AS inputs`);
    return must(row, "mcp state");
  }

  it.each(["ask-agent", "assign"] as const)(
    "%s: cold, warm and retry",
    async (flow) => {
      for (const run of ["cold", "warm"] as const) {
        const fixture = await h.createLiveTask(await freshAccount(), { liveWorker: true });
        const s = fixture.scaffold;
        const worker = must(s.worker, "worker");
        const token = await h.mcpToken(s, s.coordinator, "coordinator");
        const requestId = `${flow}-${ulid()}`;
        const invoke = () =>
          h.callMcpTool(
            token,
            MCP_TOOLS[flow],
            { agent_id: worker.wireName, content: "Check the migration." },
            requestId,
          );
        const scope = h.scopeOf(fixture);
        const mcpRun = (name: ProductRun) => {
          let before = new Set<string>();
          return measure({
            flow,
            run: name,
            fixture,
            scope,
            before: async () => {
              before = await inputIds(scope.taskIds);
            },
            invoke,
            cut: async (c) => {
              const frame = await ownSendInput(c.run, before, `${flow}/${name}`);
              return {
                cumulative: { response: c.responseMark, frame },
                settledFrom: h.later(frame, c.responseMark),
                settled: c.settled,
              };
            },
          });
        };
        const { m, response } = await mcpRun(run);
        assertClassified(m);
        expect(response.result, JSON.stringify(response)).toMatchObject(mcpCreated(1));
        expect(await mcpState(s.taskId), `${flow}/${run}: one todo delivered`).toEqual({
          todos: [{ kind: TODO_KINDS[flow], target: worker.id, completed: false }],
          inputs: [{ kind: TODO_KINDS[flow], claimed: true }],
        });
        assertBudgets(m);
        if (run !== "warm") continue;
        const counts = await rowCounts(scope.taskIds);
        const retry = await measure({
          flow,
          run: "retry",
          fixture,
          scope,
          invoke,
          cut: responseCut,
        });
        expect(retry.response.result).toMatchObject(mcpCreated(1));
        expect(runCommandTypes(retry.run), "same invocation sends no second input").toEqual([]);
        expect(await rowCounts(scope.taskIds), "same invocation creates no todo or audit").toEqual(
          counts,
        );
        assertBudgets(retry.m);
        const [receipt] = await h.observer
          .select({ key: events.dedupeKey })
          .from(events)
          .where(
            and(eq(events.taskId, s.taskId), sql`${events.dedupeKey} LIKE 'mcp-invocation:%'`),
          );
        const key = must(must(receipt, "invocation receipt").key, "receipt key");
        const [otherTask] = await h.observer
          .select({ id: tasks.id })
          .from(tasks)
          .where(sql`${tasks.id} <> ${s.taskId}`)
          .limit(1);
        const otherTaskId = must(otherTask, "independent journal task").id;
        const prefix = ulid();
        await h.observer
          .execute(sql`INSERT INTO events (id, task_id, event_type, source, payload, dedupe_key)
          SELECT left(${prefix}, 20) || lpad(n::text, 6, '0'),
            CASE WHEN n % 2 = 0 THEN ${s.taskId} ELSE ${otherTaskId} END, 'McpToolCall', 'agent',
            '{"type":"McpToolCall","tool":"list_todos","args":"{}"}'::jsonb,
            ${prefix} || '-' || n FROM generate_series(1, 100000) n`);
        await h.observer.execute(sql`ANALYZE events`);
        const plan =
          await sql1(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT payload FROM events
          WHERE task_id = ${s.taskId} AND dedupe_key = ${key} LIMIT 1`);
        const explained = JSON.stringify(plan);
        expect(explained).toContain("events_task_id_dedupe_key_uidx");
        expect(explained).not.toContain('"Seq Scan"');
        expect(explained).not.toContain('"Filter"');
        const { "QUERY PLAN": queryPlan } = must(plan[0], "EXPLAIN result") as {
          "QUERY PLAN": { Plan: { "Actual Rows": number; "Shared Hit Blocks": number } }[];
        };
        const root = must(must(queryPlan, "query plan")[0], "plan root").Plan;
        expect(root["Actual Rows"]).toBe(1);
        expect(root["Shared Hit Blocks"]).toBeLessThanOrEqual(5);
        const large = await measure({
          flow,
          run: "retry",
          fixture,
          scope,
          invoke,
          cut: responseCut,
        });
        expect(large.response.result).toMatchObject(mcpCreated(1));
        expect(runCommandTypes(large.run)).toEqual([]);
        assertBudgets(large.m);
        const conflict = await h.callMcpTool(
          token,
          MCP_TOOLS[flow],
          { agent_id: worker.wireName, content: "Changed payload." },
          requestId,
        );
        expect(conflict.result).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: "error: MCP invocation reused with different input",
            },
          ],
        });
        expect(await mcpState(s.taskId)).toEqual({
          todos: [{ kind: TODO_KINDS[flow], target: worker.id, completed: false }],
          inputs: [{ kind: TODO_KINDS[flow], claimed: true }],
        });
        const next = await measure({
          flow,
          run: "warm",
          fixture,
          scope,
          cut: responseCut,
          invoke: () =>
            h.callMcpTool(
              token,
              MCP_TOOLS[flow],
              { agent_id: worker.wireName, content: "Independent invocation." },
              `${requestId}-next`,
            ),
        });
        if (flow === "assign") expect(next.response.result).toMatchObject(mcpCreated(2));
        else {
          expect(next.response.result).toMatchObject({ isError: true });
          expect(JSON.stringify(next.response.result)).not.toContain("invocation reused");
        }
      }
    },
    300_000,
  );

  /* ── product mutations ── */

  async function userName(fixture: LiveTaskFixture): Promise<string> {
    const [row] = await h.observer
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, fixture.account.userId));
    return must(row, "user").name;
  }

  function coordinatorSession(fixture: LiveTaskFixture) {
    return buildMcpSession(fixture.scaffold, "coordinator", {
      runtimeId: fixture.runtime.runtimeId,
      executionGeneration: 1,
    });
  }

  interface MutationFixture {
    fixture: LiveTaskFixture;
    scope: RunScope;
    taskId: string;
    request: (commandId: string) => Promise<() => Promise<unknown>>;
    afterResponse?: () => Promise<void>;
    /** The task state once the run settled. */
    expected: Record<string, unknown>;
    /** The run's own runtime command (default: the SendInput of the one input it created). */
    frame?: (run: OpenRun) => SqlMark;
    startPin?: { remoteId: string; baseBranch: string };
  }

  async function approvePlanFixture(): Promise<MutationFixture> {
    const fixture = await h.createLiveTask(await freshAccount(), {
      scaffold: { taskStatus: "planning", requirePlanApproval: true },
    });
    const s = fixture.scaffold;
    const planId = ulid();
    await installExactCurrentPlanSnapshot(h.db, {
      taskId: s.taskId,
      planId,
      content: "# Plan\n\n1. Do the work.",
    });
    return {
      fixture,
      scope: h.scopeOf(fixture),
      taskId: s.taskId,
      // Execution started: the coordinator got its one plan-approved notice.
      expected: {
        phase: "execute",
        outcome: null,
        plan_gate: "none",
        plans: ["approved"],
        inputs: [{ kind: "plan_verdict", claimed: true }],
      },
      request: async (commandId) => {
        const { action } = await actionCredentials(h.db, s.taskId, "approve_plan", commandId);
        return () =>
          trpc(fixture, (caller) =>
            caller.task.approvePlan({
              projectId: s.projectId,
              taskId: s.taskId,
              action,
              commandId,
            }),
          );
      },
    };
  }

  it.each(["ask-agent", "assign", "approve-plan"] as const)(
    "%s settles without waking the registered staged inbox timer",
    async (flow) => {
      const approval = flow === "approve-plan" ? await approvePlanFixture() : undefined;
      const fixture =
        approval?.fixture ?? (await h.createLiveTask(await freshAccount(), { liveWorker: true }));
      const s = fixture.scaffold;
      const kind = flow === "approve-plan" ? "plan_verdict" : TODO_KINDS[flow];
      const invoke = async () => {
        if (approval) {
          await (
            await approval.request(ulid())
          )();
        } else if (flow !== "approve-plan") {
          const token = await h.mcpToken(s, s.coordinator, "coordinator");
          const result = await h.callMcpTool(
            token,
            MCP_TOOLS[flow],
            { agent_id: must(s.worker, "worker").wireName, content: "Check the migration." },
            `${flow}-${ulid()}`,
          );
          expect(result.result).toMatchObject(mcpCreated(1));
        }
      };
      const run = await h.openRun(approval?.scope ?? h.scopeOf(fixture));
      const before = await inputIds(run.scope.taskIds);
      await h.withReplicaPort(() =>
        h.observeStagedDelivery(async (worker) => {
          await expectIndependentStagedDelivery(worker, async () => {
            await invoke();
            await h.settle(run.scope.sockets);
            await h.waitForRuntimeSignals();
            await ownSendInput(run, before, flow);
            const [input] = await newInputs(run.scope.taskIds, before);
            expect(input).toMatchObject({ kind, integrationDeliveryId: null });
            if (approval) expect(await mutationState(approval)).toMatchObject(approval.expected);
          });
          console.info("LIVE_STAGED_INBOX", flow, JSON.stringify(worker.turns));
        }),
      );
      await h.openRun(run.scope);
    },
  );

  async function answerQuestionFixture(): Promise<MutationFixture> {
    const fixture = await h.createLiveTask(await freshAccount());
    const s = fixture.scaffold;
    const question = await mcpAskUser(h.db, coordinatorSession(fixture), {
      user: await userName(fixture),
      questions: [{ content: "Which option?", choices: ["yes", "no"] }],
    });
    return {
      fixture,
      scope: h.scopeOf(fixture),
      taskId: s.taskId,
      // The question is closed with the answer, delivered to the coordinator once.
      expected: {
        phase: "execute",
        outcome: null,
        todos: [{ completed: true, resolution: "yes" }],
        inputs: [{ kind: "question_answered", claimed: true }],
      },
      request: async (commandId) => {
        const { action } = await actionCredentials(h.db, s.taskId, "answer_question", commandId);
        return () =>
          trpc(fixture, (caller) =>
            caller.task.answerUserQuestion({
              projectId: s.projectId,
              taskId: s.taskId,
              todoSeq: question.id,
              action,
              answers: ["yes"],
              commandId,
            }),
          );
      },
    };
  }

  let nextStartInstallation = 870;

  /** A second, never-started task in a live fixture's project: its first start spawns the coordinator. */
  async function startTaskFixture(
    unrelatedOwners = 0,
    withRepositoryId = true,
    competitors: ("retained-app" | "unrelated-pat")[] = [],
  ): Promise<MutationFixture> {
    const fixture = await h.createLiveTask(await freshAccount(), {
      extraCapabilities: [
        ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
        PINNED_START_BRANCH_CHECK_CAPABILITY,
      ],
    });
    const s = fixture.scaffold;
    if (competitors.includes("retained-app")) {
      const previousE2E = process.env.E2E_DB;
      vi.stubEnv("E2E_DB", "postgres");
      try {
        await seedGithubAppInstallationFixture(h.db, s.userId, {
          accountId: s.accountId,
          installationId: nextStartInstallation++,
          targetLogin: "unrelated",
          targetType: "User",
          repositorySelection: "selected",
          repositories: [{ fullName: "unrelated/remote", repoId: "870" }],
          state: "uninstalled",
          pushReady: true,
        });
      } finally {
        vi.stubEnv("E2E_DB", previousE2E);
      }
    }
    if (competitors.includes("unrelated-pat"))
      await h.db.transaction(async (tx) => {
        await lockAccountDeletionAuthority(tx, s.accountId);
        await lockGitCoverageChange(tx, s.accountId);
        await seedTestGitPat(tx, {
          accountId: s.accountId,
          gitProvider: "github",
          origin: "https://github.com",
          repositories: [
            {
              repoUrl: "https://github.com/unrelated/remote",
              repoUrlKey: "github.com/unrelated/remote",
              forgeRepoId: "870",
            },
          ],
        });
      });
    const [existingOwner] = await h.db
      .select({ remoteId: tasks.remoteId, baseBranch: tasks.baseBranch })
      .from(tasks)
      .where(eq(tasks.id, s.taskId));
    const owner = must(existingOwner, "live fixture owner");
    const pin = {
      remoteId: must(owner.remoteId, "saved start remote"),
      baseBranch: must(owner.baseBranch, "saved start base"),
    };
    fixture.peer.responders.set("ProviderOp", {
      ackResult: (wire) => {
        const command = runtimeCommandBodySchema.parse(wire);
        if (command.type !== "ProviderOp") throw new Error("expected a provider command");
        expect(command).toMatchObject({
          repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
          provider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
        });
        switch (command.op.type) {
          case "checkStartBranch":
            expect(command.op).toMatchObject({
              branch: pin.baseBranch,
              expectedRepositoryId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
            });
            return {
              ok: true,
              value: {
                signing: { ok: true, value: { requiresSignedCommits: false } },
                existence: { ok: true, value: { exists: true } },
              },
            };
          case "probe":
            return {
              ok: true,
              value: {
                gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
                repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
                defaultBranch: pin.baseBranch,
              },
            };
          default:
            throw new Error(`Unexpected Start provider operation: ${command.op.type}`);
        }
      },
    });
    const unrelatedTaskIds: string[] = [];
    for (let index = 0; index < unrelatedOwners; index++) {
      const id = ulid();
      unrelatedTaskIds.push(id);
      await createTaskWithLifecycle(h.db, {
        task: withTaskExecutionPolicy({
          ...pin,
          id,
          projectId: s.projectId,
          number: s.taskNumber + 2 + index,
          workflowId: s.workflowId,
          slug: `unrelated-${id.slice(-8).toLowerCase()}`,
          title: "Unrelated setup owner",
          content: "Not started",
          createdBy: s.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: `unrelated-fixture:${id}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
    }
    if (unrelatedTaskIds.length) {
      // Size-only fixture: these unrelated owners are quiescent, not background load.
      // Active competing work is covered by the independent N100 workload.
      await h.db
        .update(tasks)
        .set({
          reviewNotifyDueAt: null,
          quiescenceDueAt: null,
          conditionCheckDueAt: null,
          taskDataRetentionDueAt: null,
          conversationRetentionDueAt: null,
        })
        .where(inArray(tasks.id, unrelatedTaskIds));
    }
    const taskId = ulid();
    await createTaskWithLifecycle(h.db, {
      task: withTaskExecutionPolicy({
        ...pin,
        id: taskId,
        projectId: s.projectId,
        number: s.taskNumber + 1,
        workflowId: s.workflowId,
        slug: `start-${taskId.slice(-8).toLowerCase()}`,
        title: "Start me",
        content: "Do the work.",
        requirePlanApproval: false,
        createdBy: s.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `start-fixture:${taskId}`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: s.projectId },
    });
    if (!withRepositoryId) {
      // Converted unavailable evidence keeps the saved task pin but cannot authorize Start.
      await h.db
        .update(projectGitRemotes)
        .set({ state: "quarantined", isDefault: false, forgeRepoId: null })
        .where(eq(projectGitRemotes.id, pin.remoteId));
    }
    const ui = await h.openBrowserSocket(`/ws/ui?taskId=${taskId}`, fixture.cookie);
    return {
      fixture,
      scope: {
        taskIds: [taskId],
        runtimeIds: [fixture.runtime.runtimeId],
        sockets: [ui.ws, fixture.user],
      },
      taskId,
      startPin: pin,
      // Planning started: the coordinator is spawned (the runtime's pid) and got its start notice.
      expected: {
        phase: "plan",
        outcome: null,
        plan_gate: "authoring",
        agents: expect.arrayContaining([
          { role: "coordinator", state: "idle", pid: 4242 },
        ]) as unknown,
        inputs: [{ kind: "task_assignment", claimed: true }],
      },
      request: async (commandId) => {
        const { action } = await actionCredentials(h.db, taskId, "start_task", commandId);
        const [editor] = await h.observer
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        const expectedCardChangeSeq = must(editor?.cardChangeSeq, "Task Setup editor version");
        return () =>
          trpc(fixture, (caller) =>
            caller.task.startTask({
              projectId: s.projectId,
              taskId,
              adapterType: "claude",
              model: "opus",
              expectedCardChangeSeq,
              action,
              commandId,
            }),
          );
      },
      frame: (run) => {
        const spawns = h.runFrames(run).filter((f) => f.type === "SpawnAgent");
        expect(
          spawns.map((f) => f.agentId),
          "start-task: one SpawnAgent",
        ).toHaveLength(1);
        return must(spawns[0], "SpawnAgent").mark;
      },
    };
  }

  async function mutationState(f: MutationFixture) {
    const [row] = await sql1<Record<string, unknown>>(sql`
      SELECT ts.phase, ts.outcome, ts.plan_gate,
        (SELECT json_agg(json_build_object('role', r.name, 'state', a.state, 'pid', a.pid) ORDER BY a.id)
           FROM agents a JOIN roles r ON r.id = a.role_id WHERE a.task_id = ts.task_id) AS agents,
        (SELECT json_agg(json_build_object('kind', p.kind, 'claimed', p.delivery_attempt_id IS NOT NULL) ORDER BY p.id)
           FROM pending_agent_inputs p WHERE p.task_id = ts.task_id) AS inputs,
        (SELECT json_agg(pl.approval_status ORDER BY pl.id)
           FROM plans pl WHERE pl.task_id = ts.task_id) AS plans,
        (SELECT json_agg(json_build_object('completed', t.completed, 'resolution', t.resolution) ORDER BY t.id)
           FROM todos t WHERE t.task_id = ts.task_id) AS todos
      FROM task_states ts WHERE ts.task_id = ${f.taskId}`);
    return must(row, "task state");
  }

  async function assertGitOwnershipProbe(
    m: Measurement,
    f: MutationFixture,
    probe: RuntimeFrame,
    spawn: RuntimeFrame,
  ): Promise<Measurement> {
    const settled = must(m.buckets.toSettled, "first-start settlement");
    const audit = process.env.UNC_FIRST_START_AUDIT;
    if (audit) writeFileSync(`${audit}.${m.run}.raw.json`, JSON.stringify(m));
    const pin = must(f.startPin, "saved Start repository and branch");
    expect(probe.sqlPhase).toBe("pre-tx");
    expect(probe.command).toMatchObject({
      repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
      provider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
      op: {
        type: "checkStartBranch",
        branch: pin.baseBranch,
        expectedRepositoryId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
      },
    });

    const one = (queries: readonly SqlQuery[], pattern: RegExp, name: string, rows = 1) => {
      const matches = queries.filter((q) => pattern.test(q.sql));
      expect(matches, name).toHaveLength(1);
      const query = must(matches[0], name);
      expect(query.rowCount, name).toBe(rows);
      return query;
    };
    const completed = (q: SqlQuery) => must(q.completedAt, "SQL completed");
    const inTx = (anchor: SqlQuery) => {
      expect(anchor.transaction, "physical transaction").not.toBeNull();
      const queries = settled.queries.filter((q) => q.transaction === anchor.transaction);
      const begin = must(queries[0], "transaction begin");
      const commit = must(queries.at(-1), "transaction commit");
      expect(begin.kind).toBe("begin");
      expect(commit.kind).toBe("commit");
      expect(queries.map((q) => q.label)).toEqual(queries.map(() => anchor.label));
      return { queries, begin, commit };
    };
    const socketTx = (queries: readonly SqlQuery[], frame: RuntimeFrame) => {
      const gates = queries.filter(
        (q) =>
          q.sql.includes('from "runtime_authority_gates"') &&
          /for share/i.test(q.sql) &&
          completed(q) <= frame.sentAt &&
          settled.queries.some(
            (c) =>
              c.kind === "commit" && c.transaction === q.transaction && c.issuedAt >= frame.sentAt,
          ),
      );
      expect(gates.length, `${frame.type}: locked socket authority`).toBeGreaterThan(0);
      expect(new Set(gates.map((q) => q.transaction)).size).toBe(1);
      for (const gate of gates) expect(gate.rowCount).toBe(1);
      const tx = inTx(must(gates[0], "socket gate"));
      expect(completed(must(tx.queries.at(-2), "last socket-fence query"))).toBeLessThanOrEqual(
        frame.sentAt,
      );
      one(
        tx.queries,
        /join "runtime_state_stream_cursors".*"active_connection_seq"/,
        "live session",
      );
      return { ...tx, gates };
    };

    const pre = settled.queries.filter((q) => q.label === "pre-tx");
    const coverage = (queries: readonly SqlQuery[]) =>
      queries.filter((q) => q.sql.includes("WITH targets AS") && q.rowCount === 1);
    const revision = (queries: readonly SqlQuery[]) =>
      one(queries, /access_revision IS DISTINCT FROM/, "unchanged access revision", 0);
    const write = one(
      pre,
      /^insert into "project_branch_rules"[\s\S]*on conflict \("remote_id","branch"\) do update/,
      "reserve exact branch rules",
    );
    const reserve = inTx(write);
    expect(write.sql).toMatch(/greatest\(.*"project_branch_rules"\."checked_at" \+/);
    expect(write.sql).toMatch(/returning to_char\("checked_at"[\s\S]*"requires_signed_commits"/);
    expect(coverage(reserve.queries)).toHaveLength(1);
    expect(revision(reserve.queries).issuedAt).toBeGreaterThan(completed(write));

    const send = socketTx(pre, probe);
    expect(completed(reserve.commit)).toBeLessThan(send.begin.issuedAt);
    expect(send.gates).toHaveLength(1);
    expect(guardrailQueries(send.queries).size).toBe(2);
    one(
      send.queries,
      /from "tasks" where .*"tasks"\."id".*"project_id".*"remote_id".*"base_branch".*"runtime_id".*for share nowait/,
      "exact task/project/remote/branch eligibility",
    );
    one(
      send.queries,
      /'connected'.*"connection_lease_at".*from "runtimes" where .*for share skip locked/,
      "live predicate on the locked runtime",
    );
    for (const { queries } of [reserve, send]) {
      const locks = one(queries, /^WITH start_pat_competitors AS MATERIALIZED/, "credential locks");
      const target = one(
        queries,
        /^\s*SELECT .* AS project FROM projects p\s[\s\S]*FOR SHARE NOWAIT$/,
        "target lock",
      );
      expect(
        queries.filter(
          (q) =>
            q.sql.includes("project_git_remotes") && /\bfor (?:share|update|no key)/i.test(q.sql),
        ),
        "no lock on the Git remote",
      ).toEqual([]);
      const fresh = must(coverage(queries)[0], "fresh locked authority");
      expect(fresh.sql).toContain('"disjointGitDefinitions"');
      expect(fresh.sql).toContain('"gitDefinitions"');
      expect(locks.sql).toMatch(/ORDER BY i\.id FOR SHARE NOWAIT/);
      expect(locks.sql).toContain("jsonb_array_length(definitions) FROM start_pat_inventory");
      expect(completed(locks)).toBeLessThan(target.issuedAt);
      expect(completed(target)).toBeLessThan(fresh.issuedAt);
    }
    one(
      send.queries,
      /from "account_keys" where .*"account_keys"\."account_id"/,
      "send credential authority",
    );
    expect(coverage(send.queries)).toHaveLength(2);
    revision(send.queries);

    const lockCompetitors = one(
      pre,
      /^SELECT pg_try_advisory_lock_shared\(hashtextextended/,
      "exclude competing definitions before the CAS snapshot",
    );
    const update = one(
      pre,
      /^WITH start_pat_account AS MATERIALIZED [\s\S]*UPDATE project_branch_rules b SET requires_signed_commits=[\s\S]*b\.remote_id=\(SELECT remote_id FROM start_pat_rule\) AND b\.project_id=[\s\S]*b\.branch=[\s\S]*b\.checked_at=\$\d+::timestamptz\s+RETURNING /,
      "apply signing result only for the reserved stamp",
    );
    const unlockCompetitors = one(
      pre,
      /^SELECT pg_advisory_unlock_shared\(hashtextextended/,
      "release the competitor barrier",
    );
    expect(update.sql).toMatch(/i\.access_revision=\$\d+ AND i\.version=\$\d+::jsonb/);
    expect(update.sql).toMatch(/i\.provider IN \('github_app','gitlab_bot','git_pat'\)/);
    expect(update.sql).toMatch(/ORDER BY i\.id FOR SHARE NOWAIT/);
    expect(update.sql).toMatch(/definitions FROM start_pat_inventory\)=\$\d+::jsonb/);
    expect(update.sql).toMatch(/FROM account_integration_projects g\s+[\s\S]*FOR SHARE NOWAIT/);
    expect(update.sql).toMatch(
      /FROM project_branch_rules b\s+[\s\S]*b\.checked_at=[\s\S]*FOR NO KEY UPDATE NOWAIT/,
    );
    const cas = [lockCompetitors, update, unlockCompetitors];
    expect(cas.every((q) => q.transaction === null)).toBe(true);
    expect(new Set(cas.map((q) => q.client)).size).toBe(1);
    expect(completed(send.commit)).toBeLessThan(lockCompetitors.issuedAt);
    expect(completed(lockCompetitors)).toBeLessThan(update.issuedAt);
    expect(completed(update)).toBeLessThan(unlockCompetitors.issuedAt);
    const [actor, member] = firstStartActorLockQueries(m, pre);
    const admission = inTx(must(actor, "Start runtime actor lock"));
    expect(actor?.rowCount).toBe(1);
    expect(member?.rowCount).toBe(1);
    one(admission.queries, /with "armed_start" as \(insert into "task_effects"/, "arm spawn");
    expect(completed(unlockCompetitors)).toBeLessThan(admission.begin.issuedAt);
    expect(completed(admission.commit)).toBeLessThan(spawn.sentAt);
    expect(
      await h.observer
        .select()
        .from(projectBranchRules)
        .where(
          and(
            eq(projectBranchRules.projectId, f.fixture.scaffold.projectId),
            eq(projectBranchRules.remoteId, pin.remoteId),
            eq(projectBranchRules.branch, pin.baseBranch),
          ),
        ),
    ).toMatchObject([
      {
        remoteId: pin.remoteId,
        branch: pin.baseBranch,
        repoUrl: FIXTURE_GIT_ROUTE.repoUrl,
        requiresSignedCommits: false,
        readError: null,
      },
    ]);

    expect(spawn.sqlPhase).toBe("effect:runtime_spawn");
    const owner = settled.queries.filter((q) => q.label === spawn.sqlPhase);
    const dispatch = socketTx(owner, spawn);
    const witness = one(
      owner,
      /^insert into "spawn_credential_witnesses"/,
      "persist spawn witness",
    );
    expect(completed(admission.commit)).toBeLessThan(inTx(witness).begin.issuedAt);
    expect(completed(inTx(witness).commit)).toBeLessThan(dispatch.begin.issuedAt);
    one(
      dispatch.queries,
      /from "task_effects" where "task_effects"\."id" = \$\d+ for update/,
      "exact spawn effect",
    );
    one(dispatch.queries, /from "spawn_credential_witnesses".*for share/, "exact spawn witness");
    expect(
      owner.some((q) =>
        q.sql.startsWith('update "task_effects" set "provider_dispatch_started_at"'),
      ),
    ).toBe(false);

    const command = runtimeCommandBodySchema.parse(spawn.command);
    if (command.type !== "SpawnAgent") throw new Error("expected SpawnAgent");
    expect(command.taskId).toBe(f.taskId);
    expect(command.gitConfig).toMatchObject(FIXTURE_GIT_ROUTE);
    const wire = f.fixture.peer.commands.filter(
      (c) => c.type === "SpawnAgent" && c.command.agentId === command.agentId,
    );
    expect(wire).toHaveLength(1);
    const commandId = must(wire[0], "received SpawnAgent").commandId;
    expect(
      await h.observer
        .select({
          witness: spawnCredentialWitnesses,
          effect: { effectKind: taskEffects.effectKind, state: taskEffects.state },
        })
        .from(spawnCredentialWitnesses)
        .innerJoin(taskEffects, eq(taskEffects.id, spawnCredentialWitnesses.effectId))
        .where(eq(spawnCredentialWitnesses.commandId, commandId)),
    ).toMatchObject([
      {
        witness: {
          rootCommandId: commandId,
          taskId: f.taskId,
          agentId: Number(command.agentId),
          runtimeId: f.fixture.runtime.runtimeId,
          generation: command.executionGeneration,
          incarnation: command.spawnIncarnationId,
          reissued: false,
          kind: "start",
        },
        effect: { effectKind: "runtime_spawn", state: "succeeded" },
      },
    ]);

    const reads = pre.filter(
      (q) => q.issuedAt > completed(reserve.commit) && q.issuedAt < send.begin.issuedAt,
    );
    expect(reads.map((q) => q.sql)).toEqual([
      expect.stringContaining('from "runtimes"'),
      expect.stringContaining("WITH targets AS"),
      expect.stringContaining('from "account_keys"'),
      expect.stringContaining('from "account_keys"'),
    ]);
    expect(reads.every((q) => q.transaction === null)).toBe(true);
    const checkouts = settled.checkouts.filter((c) => c.label === "pre-tx");
    const cuts = Object.fromEntries(
      Object.entries({
        reserve: reserve.queries,
        credentialReads: reads,
        send: send.queries,
        cas,
      }).map(([name, queries]) => {
        const first = pre.indexOf(must(queries[0], name));
        const previous = must(pre[first - 1], "preceding pre-admission query");
        const last = must(queries.at(-1), "last pre-admission query");
        return [
          name,
          {
            queries,
            checkouts: checkouts.filter(
              (c) => c.issuedAt > completed(previous) && c.issuedAt <= last.issuedAt,
            ),
          },
        ];
      }),
    );
    const proofQueries = new Set(Object.values(cuts).flatMap((cut) => cut.queries));
    const proofCheckouts = new Set(Object.values(cuts).flatMap((cut) => cut.checkouts));
    expect(pre.slice(pre.indexOf(reserve.begin), pre.indexOf(unlockCompetitors) + 1)).toEqual([
      ...proofQueries,
    ]);
    const probeCost = sqlCounts([...proofQueries], [...proofCheckouts]);

    // The operation and the rest of Start each keep their own strict gate.
    // Charge every observation once; a gate in the branch check earns no
    // ordinary Start guardrail credit.
    const buckets = Object.fromEntries(
      Object.entries(m.buckets).map(([name, bucket]) => [
        name,
        {
          queries: bucket.queries.filter((q) => !proofQueries.has(q)),
          checkouts: bucket.checkouts.filter((c) => !proofCheckouts.has(c)),
        },
      ]),
    );
    const total = must(buckets.total, "total outside branch check");
    console.info(
      "PRODUCT_START_GIT_PROBE",
      m.run,
      JSON.stringify({
        cuts: Object.fromEntries(
          Object.entries(cuts).map(([name, cut]) => [name, sqlCounts(cut.queries, cut.checkouts)]),
        ),
        probe: probeCost,
        raw: Object.fromEntries(
          Object.entries(m.buckets).map(([name, bucket]) => [
            name,
            sqlCounts(bucket.queries, bucket.checkouts),
          ]),
        ),
        remaining: Object.fromEntries(
          Object.entries(buckets).map(([name, bucket]) => [
            name,
            sqlCounts(bucket.queries, bucket.checkouts),
          ]),
        ),
      }),
    );
    expect(probeCost.rollbacks).toBe(0);
    // Keep reporting settlement/replay and the ordinary Start ceiling even if
    // the separately charged pre-admission work fails its original gate.
    expect.soft(probeCost, `${m.run}: pre-admission branch-check SQL budget`).toMatchObject({
      statements: 31,
      transactions: 2,
      commits: 2,
      checkouts: 5,
    });
    return { ...m, buckets, checkouts: total.checkouts.length };
  }

  async function mutationRun(
    flow: MutationFlow,
    run: ProductRun,
    f: MutationFixture,
    invoke: () => Promise<unknown>,
  ) {
    let before = new Set<string>();
    const measured = await measure({
      flow,
      run,
      fixture: f.fixture,
      scope: f.scope,
      before: async () => {
        before = await inputIds(f.scope.taskIds);
      },
      invoke,
      afterResponse: f.afterResponse,
      cut: async (c) => {
        const frame = f.frame
          ? f.frame(c.run)
          : await ownSendInput(c.run, before, `${flow}/${run}`);
        return {
          cumulative: { frame },
          settledFrom: h.later(frame, c.responseMark),
          settled: c.settled,
        };
      },
    });
    assertClassified(measured.m);
    if (flow !== "start-task" || run === "replay") return measured;
    const frames = h.runFrames(measured.run);
    const probes = frames.filter((frame) => frame.type === "ProviderOp");
    const spawns = frames.filter((frame) => frame.type === "SpawnAgent");
    expect(probes, "one Start branch check").toHaveLength(1);
    expect(spawns, "one independent SpawnAgent").toHaveLength(1);
    return {
      ...measured,
      m: await assertGitOwnershipProbe(
        measured.m,
        f,
        must(probes[0], "Start branch check"),
        must(spawns[0], "SpawnAgent"),
      ),
    };
  }

  const MUTATIONS: [MutationFlow, () => Promise<MutationFixture>][] = [
    ["approve-plan", approvePlanFixture],
    ["answer-question", answerQuestionFixture],
  ];

  async function withOrderedStart<T>(
    f: MutationFixture,
    spawnFirst: boolean,
    start: () => Promise<T>,
  ) {
    const peer = f.fixture.peer;
    const responder = must(peer.responders.get("SpawnAgent"), "default SpawnAgent responder");
    const emitReceipts = must(responder.after, "default Spawned receipts");
    const emitted = Promise.withResolvers<() => undefined>();
    const processed = Promise.withResolvers<undefined>();
    let agentId: string | undefined;
    let settlement: string | undefined;
    const priorSignal = afterRuntimeSignal;
    afterRuntimeSignal = async (signal) => {
      await priorSignal?.(signal);
      if (signal.type === "AgentSpawned" && signal.agentId === agentId)
        processed.resolve(undefined);
    };
    peer.responders.set("SpawnAgent", {
      ...responder,
      after(command, runtime) {
        agentId = String(command.agentId);
        if (spawnFirst) {
          const identity = {
            agentId,
            executionGeneration: command.executionGeneration,
            spawnIncarnationId: command.spawnIncarnationId,
            turnEpoch: 0,
          };
          runtime.ordered({ type: "AgentSpawned", ...identity, pid: 4242 });
          emitted.resolve(() => undefined);
        } else {
          emitted.resolve(() => {
            emitReceipts(command, runtime);
          });
        }
      },
    });
    const settle = effectSettlement.settleEffectOwnerMutation;
    const spy = vi
      .spyOn(effectSettlement, "settleEffectOwnerMutation")
      .mockImplementation(async (db, effect, mutate) => {
        if (effect.taskId !== f.taskId || effect.effectKind !== "runtime_spawn")
          return settle(db, effect, mutate);
        const emit = await emitted.promise;
        // The settlement takes the task lock. Wait before it opens its
        // transaction, not inside its markAmbiguous callback.
        if (spawnFirst) await processed.promise;
        const result = await settle(db, effect, mutate);
        settlement = result.outcome;
        emit();
        return result;
      });
    try {
      const result = await start();
      expect(settlement).toBe(spawnFirst ? "lost_lease" : "applied");
      expect(await mutationState(f)).toMatchObject(f.expected);
      const spawn = await h.observer
        .select({ state: taskEffects.state })
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
      expect(spawn).toEqual([{ state: "succeeded" }]);
      return result;
    } finally {
      spy.mockRestore();
      peer.responders.set("SpawnAgent", responder);
      afterRuntimeSignal = priorSignal;
    }
  }

  it.each([false, true])(
    "start-task: unrelated owner scaling stays flat (signal first: %s)",
    async (signalFirst) => {
      // Order the two post-commit continuations, leaving both drain calls and
      // all publication work intact. Observe the actual claimant in the SQL.
      let firstPass = Promise.withResolvers<undefined>();
      // Compare the same committed Spawned projection at both cardinalities.
      // Its in-transaction effect update alone does not establish that order:
      // the fallback can race local installation of the task entity.
      let spawnReceipt:
        | { agentId: string; configured: PromiseWithResolvers<undefined> }
        | undefined;
      const queueConfig = liveConfig.queueAgentMcpConfig;
      const configSpy = vi
        .spyOn(liveConfig, "queueAgentMcpConfig")
        .mockImplementation(async (...args) => {
          await queueConfig(...args);
          if (String(args[1]) === spawnReceipt?.agentId) {
            spawnReceipt.configured.resolve(undefined);
            if (!signalFirst) await firstPass.promise;
          }
        });
      const counts = [];
      const activePasses = new Map<number, number>();
      const starts = new Set<number>();
      const priorStart = drainLaneTestHooks.onPassStart;
      const priorExit = drainLaneTestHooks.beforeLaneExit;
      drainLaneTestHooks.onPassStart = (agentId, kind) => {
        priorStart?.(agentId, kind);
        if (String(agentId) === spawnReceipt?.agentId) firstPass.resolve(undefined);
        starts.add(agentId);
        activePasses.set(agentId, (activePasses.get(agentId) ?? 0) + 1);
      };
      drainLaneTestHooks.beforeLaneExit = async (agentId) => {
        await priorExit?.(agentId);
        activePasses.set(agentId, (activePasses.get(agentId) ?? 0) - 1);
      };
      const settle = effectSettlement.settleEffectOwnerMutation;
      const settlementSpy = vi
        .spyOn(effectSettlement, "settleEffectOwnerMutation")
        .mockImplementation(async (root, effect, mutate) => {
          if (
            effect.effectKind === "runtime_spawn" &&
            String(effect.agentId) === spawnReceipt?.agentId
          ) {
            await spawnReceipt.configured.promise;
            const result = await settle(root, effect, mutate);
            if (signalFirst) await firstPass.promise;
            return result;
          }
          return settle(root, effect, mutate);
        });
      try {
        for (const unrelatedOwners of [0, 100]) {
          const fixture = await startTaskFixture(unrelatedOwners);
          // Compare owner cardinality at a fixed runtime ordering. The independent
          // cold/warm case exercises the eager startup signals and drain races.
          const peer = fixture.fixture.peer;
          let identity: Record<string, unknown> | undefined;
          let sendsBeforeSpawned: number | undefined;
          const spawnedComplete = Promise.withResolvers<undefined>();
          spawnReceipt = undefined;
          firstPass = Promise.withResolvers<undefined>();
          afterRuntimeSignal = (signal) => {
            if (signal.type === "AgentSpawned" && signal.agentId === identity?.agentId)
              spawnedComplete.resolve(undefined);
          };
          peer.responders.set("SpawnAgent", {
            after: (command) => {
              identity = {
                agentId: String(command.agentId),
                executionGeneration: command.executionGeneration,
                spawnIncarnationId: command.spawnIncarnationId,
              };
              // The accepted ACK admits no input; Spawned's committed drain sends the assignment.
              sendsBeforeSpawned = peer.commands.filter(
                (c) => c.type === "SendInput" && c.command.agentId === identity?.agentId,
              ).length;
              spawnReceipt = {
                agentId: String(command.agentId),
                configured: Promise.withResolvers<undefined>(),
              };
              peer.ordered({ type: "AgentSpawned", ...identity, turnEpoch: 0, pid: 4242 });
            },
          });
          fixture.afterResponse = async () => {
            // Complete the controlled Spawned/owner passes before the next Idle
            // turn. The real response checkpoint stays fixed.
            await spawnedComplete.promise;
            await h.settle(fixture.scope.sockets);
            if (!identity) throw new Error("first assignment requires a spawned owner");
            const spawned = identity;
            expect(sendsBeforeSpawned).toBe(0);
            expect(starts.has(Number(spawned.agentId))).toBe(true);
            expect(activePasses.get(Number(spawned.agentId))).toBe(0);
            expect(
              peer.commands.filter(
                (c) => c.type === "SendInput" && c.command.agentId === spawned.agentId,
              ),
            ).toHaveLength(1);
            peer.ordered({ type: "AgentStateChanged", ...spawned, state: { newState: "idle" } });
          };
          await h.settle(fixture.scope.sockets);
          const invoke = await fixture.request(ulid());
          const { m } = await mutationRun("start-task", "warm", fixture, invoke);
          assertBudgets(m);
          expect(await mutationState(fixture)).toMatchObject(fixture.expected);
          const all = must(m.buckets.toSettled, "scaled first-start");
          expect(firstStartOrder(m, all.queries).signalDispatch).toBe(signalFirst);
          expect(
            peer.commands.filter(
              (c) => c.type === "SendInput" && c.command.agentId === identity?.agentId,
            ),
          ).toHaveLength(1);
          expect(activePasses.get(Number(identity?.agentId))).toBe(0);
          counts.push(sqlCounts(all.queries, all.checkouts));
          const audit = process.env.UNC_FIRST_START_AUDIT;
          if (audit)
            writeFileSync(
              `${audit}.${signalFirst ? "signal-" : ""}owners-${String(unrelatedOwners)}.json`,
              JSON.stringify(m),
            );
        }
        expect(counts[1]).toEqual(counts[0]);
      } finally {
        firstPass.resolve(undefined);
        configSpy.mockRestore();
        settlementSpy.mockRestore();
        afterRuntimeSignal = undefined;
        drainLaneTestHooks.onPassStart = priorStart;
        drainLaneTestHooks.beforeLaneExit = priorExit;
      }
    },
    300_000,
  );

  it.each(MUTATIONS)(
    "%s: cold, warm and replay",
    async (flow, create) => {
      for (const run of ["cold", "warm"] as const) {
        const f = await create();
        const commandId = ulid();
        const invoke = await f.request(commandId);
        const { m } = await mutationRun(flow, run, f, invoke);
        expect(await mutationState(f), `${flow}/${run}: settled state`).toMatchObject(f.expected);
        if (flow === "approve-plan") {
          const frame = must(m.buckets.frame, "approved plan input");
          const reads = frame.queries.filter((q) =>
            /^select .* from "agent_data_removals" where/.test(q.sql),
          );
          expect(reads).toHaveLength(1);
          const read = must(reads[0], "removal check");
          expect(read.transaction).not.toBeNull();
          expect(
            frame.queries.some(
              (q) =>
                q.transaction === read.transaction &&
                q.issuedAt < read.issuedAt &&
                /from "agents".*for update/.test(q.sql),
            ),
          ).toBe(true);
        }
        assertBudgets(m);
        if (run === "warm") {
          const taskIds = f.scope.taskIds;
          const counts = await rowCounts(taskIds);
          const replay = await measure({
            flow,
            run: "replay",
            fixture: f.fixture,
            scope: f.scope,
            invoke,
            cut: responseCut,
          });
          expect(runCommandTypes(replay.run), "replay wrote no runtime command").toEqual([]);
          expect(replay.response).toMatchObject({ commandOutcome: { replayed: true } });
          expect(await rowCounts(taskIds), "replay created nothing").toEqual(counts);
          assertBudgets(replay.m);
        }
      }
    },
    300_000,
  );
  it.each(["cold", "warm"] as const)(
    "start-task: %s checks the pinned branch once before admission and spawn",
    async (run) => {
      const f = await startTaskFixture();
      const invoke = await f.request(ulid());
      const { m } = await withOrderedStart(f, false, () =>
        mutationRun("start-task", run, f, invoke),
      );
      if (run === "warm") {
        const taskIds = f.scope.taskIds;
        const counts = await rowCounts(taskIds);
        const replay = await measure({
          flow: "start-task",
          run: "replay",
          fixture: f.fixture,
          scope: f.scope,
          invoke,
          cut: responseCut,
        });
        expect(runCommandTypes(replay.run), "replay wrote no runtime command").toEqual([]);
        expect(replay.response).toMatchObject({ commandOutcome: { replayed: true } });
        expect(await rowCounts(taskIds), "replay created nothing").toEqual(counts);
        assertBudgets(replay.m);
      }
      assertBudgets(m);
    },
    300_000,
  );

  it("start-task: Spawned can settle before the accepted ACK's fallback", async () => {
    const f = await startTaskFixture();
    const invoke = await f.request(ulid());
    await withOrderedStart(f, true, async () => {
      await measure({
        flow: "start-task",
        run: "cold",
        fixture: f.fixture,
        scope: f.scope,
        invoke,
        cut: responseCut,
        record: false,
      });
      const peer = f.fixture.peer;
      const { command } = must(
        peer.commands.findLast((entry) => entry.type === "SpawnAgent"),
        "Start sent SpawnAgent",
      );
      // The first assignment opens turn 1; the spawn's turn 0 Idle is stale.
      peer.ordered({
        type: "AgentStateChanged",
        agentId: command.agentId,
        executionGeneration: command.executionGeneration,
        spawnIncarnationId: command.spawnIncarnationId,
        state: { newState: "idle" },
        turnEpoch: 1,
      });
      await h.waitForRuntimeSignals();
      await h.settle(f.scope.sockets);
    });
  }, 300_000);

  it.each([
    ["cold", "retained App", ["retained-app"]],
    ["warm", "retained App", ["retained-app"]],
    ["cold", "enabled unrelated PAT", ["unrelated-pat"]],
    ["warm", "enabled unrelated PAT", ["unrelated-pat"]],
    ["cold", "retained App and enabled unrelated PAT", ["retained-app", "unrelated-pat"]],
    ["warm", "retained App and enabled unrelated PAT", ["retained-app", "unrelated-pat"]],
  ] as const)(
    "start-task: %s checks the pinned branch once with %s",
    async (run, _competition, competitors) => {
      const fixture = await startTaskFixture(0, true, [...competitors]);
      const invoke = await fixture.request(ulid());
      const { m } = await withOrderedStart(fixture, false, () =>
        mutationRun("start-task", run, fixture, invoke),
      );
      assertBudgets(m);
    },
    300_000,
  );

  it("start-task: no repository identity stops Start before dispatch", async () => {
    const f = await startTaskFixture(0, false);
    const run = await h.openRun(f.scope);
    const invoke = await f.request(ulid());
    await expect(invoke()).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: "Task repository or base branch is unavailable",
    });
    await h.settle(f.scope.sockets);
    expect(runCommandTypes(run)).toEqual([]);
    expect(await mutationState(f)).toMatchObject({ phase: "setup", agents: null, inputs: null });
  });
});

describePostgres("registered Forge integration change claim", () => {
  it("consumes all and only pending Forge integration changes", async () => {
    const env = await createPostgresTestEnv({
      label: "remote-hook-change-inventory",
      schema: { kind: "app" },
    });
    let disposeJobs: (() => void) | undefined;
    try {
      const session = await env.session("worker");
      const observer = await env.session("observer");
      const { accountId } = await seedProjectFixture(session);
      disposeJobs = registerSchedulerDueWorkJobs(session.db);
      const consumedAt = new Date(0);
      const seeded = await session.db
        .insert(integrationChangeEvents)
        .values(
          (
            [
              { provider: "github_app" },
              { provider: "gitlab_bot" },
              { provider: "git_pat" },
              { provider: "slack" },
              { provider: "github_app", consumedAt },
            ] as const
          ).map((event) => ({
            accountId,
            integrationId: ulid(),
            kind: "lifecycle" as const,
            lifecycleRevision: 1,
            ...event,
          })),
        )
        .returning();
      const ids = seeded.map(({ id }) => id);
      await runDueWorkJobBatch(session.db, "remote-hook-change-consumer", { limit: seeded.length });
      const observed = await observer.db
        .select({ id: integrationChangeEvents.id, consumedAt: integrationChangeEvents.consumedAt })
        .from(integrationChangeEvents)
        .where(inArray(integrationChangeEvents.id, ids))
        .orderBy(integrationChangeEvents.id);
      expect(observed.map(({ id }) => id)).toEqual(ids);
      for (const row of observed.slice(0, 3)) {
        expect(row.consumedAt).toBeInstanceOf(Date);
      }
      expect(observed.slice(3).map((row) => row.consumedAt)).toEqual([null, consumedAt]);
      await expect(
        idleDueWorkPollForTests(session.db, "remote-hook-change-consumer", new Date()),
      ).resolves.toBe(false);
    } finally {
      disposeJobs?.();
      await env.destroy();
    }
  });
});

// Production FIFO builders must bound demand before the shared-source windows.
describePostgres("runtime FIFO SQL work budgets", () => {
  it("bounds finite admission/wake at 21k starts and default-ceiling wake at 1k despite 50k historic agents", async () => {
    const env = await createPostgresTestEnv({
      label: "runtime-fifo-budget",
      schema: { kind: "app" },
    });
    try {
      const session = await env.session("explain");
      const fixture = await seedProjectFixture(session);
      const taskId = await insertTaskWithBaselineState(session, fixture, { number: 1 });
      const runtimeId = ulid();
      await session.db.insert(runtimes).values({
        id: runtimeId,
        accountId: fixture.accountId,
        name: "FIFO budget",
        apiKeyHash: "0".repeat(64),
        maxAgents: 1,
        status: "connected",
      });
      await session.query(
        `INSERT INTO agents(task_id,runtime_id,role_id,state,agent_config,worktree_path,branch_name,wire_name)
        SELECT $1,$2,$3,'unknown','{"type":"claude","model":"sonnet"}'::jsonb,'','','history-'||n
        FROM generate_series(1,50000)n`,
        [taskId, runtimeId, fixture.roleId],
      );
      const eventId = await loadBaselineLifecycleEvent(session, taskId);
      await session.query(
        `INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count)
        VALUES($1,'lifecycle:'||$2,repeat('a',64),21000)`,
        [taskId, eventId],
      );
      async function seedWaiters(count: number) {
        await session.query(
          `INSERT INTO task_effects(id,origin_key,task_id,effect_kind,target,state,runtime_id,agent_id,execution_generation,origin_cycle,payload,capacity_waiting_since,available_at)
          SELECT 'wait-'||id,'lifecycle:'||$1,$2,'runtime_spawn',id::text,'pending',$3,id::text,execution_generation,1,'{}'::jsonb,now(),now()+interval '1 hour'
          FROM agents WHERE runtime_id=$3 ORDER BY id LIMIT $4 ON CONFLICT DO NOTHING`,
          [eventId, taskId, runtimeId, count],
        );
        await session.query("ANALYZE agents");
        await session.query("ANALYZE task_effects");
      }
      async function explainBounded(query: SQL, prefix: number, selectedRows = prefix) {
        const result = await session.db.execute<ExplainRow>(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`,
        );
        const root = planRoot(result.rows);
        expect(root["Actual Rows"]).toBe(selectedRows);
        for (const node of nodes(root)) {
          if (["Sort", "Incremental Sort", "WindowAgg"].includes(node["Node Type"])) {
            expect(node["Actual Rows"], JSON.stringify(node)).toBeLessThanOrEqual(prefix * 3);
            for (const child of node.Plans ?? []) {
              expect(child["Actual Rows"], JSON.stringify(child)).toBeLessThanOrEqual(prefix * 3);
            }
          }
          if (node["Relation Name"] === "agents") expect(node["Node Type"]).not.toBe("Seq Scan");
        }
        expectBoundedScans(root, ["agents", "task_effects"], prefix * 8 + 32);
        expect(root["Shared Hit Blocks"] + root["Shared Read Blocks"]).toBeLessThan(
          2000 + prefix * 100,
        );
      }
      await seedWaiters(1000);
      const now = new Date();
      await explainBounded(
        // An unset host limit is the default ceiling with every slot free.
        runtimeSlotWakeCandidatesSql({
          runtimeId,
          now,
          limit: MAX_RUNTIME_AGENTS,
          free: MAX_RUNTIME_AGENTS,
        }),
        64,
      );
      await seedWaiters(21000);
      await explainBounded(
        sql`SELECT ${runtimeReservationCountSql({
          runtimeId,
          dbNow: now,
          capacity: 1,
          candidateKey: { demandAt: new Date(now.getTime() + 60_000), demandOrderId: "z" },
        })}`,
        1,
      );
      await explainBounded(
        runtimeSlotWakeCandidatesSql({ runtimeId, now, limit: 1, free: 1 }),
        64,
        1,
      );
      // The oldest candidate must stop at its index cutoff, not inspect younger demand.
      await explainBounded(
        sql`SELECT ${runtimeReservationCountSql({
          runtimeId,
          dbNow: now,
          capacity: 1,
          candidateKey: { demandAt: new Date(now.getTime() - 60_000), demandOrderId: "a" },
        })}`,
        1,
      );
    } finally {
      await env.destroy();
    }
  });
});
