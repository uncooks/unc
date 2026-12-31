import type { UncoverToolMetadata } from "@/lib/uncover-types";
import { redactUncoverArgs } from "@/server/uncover/journal";
import { registerRequestChannelAttachmentTool } from "./tools/channel-attachment";
import {
  agentMemoryReadLedger,
  agentSaveReflectionGate,
} from "@/server/engine/memory/agent-guards";
import { hasManagerAuthority } from "@/lib/manager-authority";
import { composeManagerCoordinatorTools } from "./composed-manager-tools";
import { CallToolRequestSchema, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { renderToolResult } from "./render";
import type { McpPresentationMode, ToolPresentation } from "./render/types";
import { normalizeMcpToolError } from "./tool-errors";
import { registerChannelComposerTool } from "./composer-tools";
import { registerChannelTools } from "./channel-tools";
import { OutboxError, outboxCallerBoundary } from "@/server/integrations/outbound/errors";
import {
  isRuntimeMaterialization,
  RUNTIME_MATERIALIZATION_KEY,
  type RuntimeMaterializationResult,
  type RuntimeMaterialization,
} from "./runtime-materialization";
import { planGateError } from "@/server/mcp/plan-gate";
import { mcpPauseToolPolicy, mcpToolBlockedByPause, taskPausedToolError } from "./pause-gate";
import { gateToolDiagrams } from "./diagram-gate";
import { withRootCommitObserver } from "@/server/scheduler/dispatch-collection";
import { readTaskExecutionPaused } from "@/server/task-state/pause-policy";
import { publicErrorMessage, reportPublicFailure } from "@/server/public-error";
import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import * as z from "zod";
import { and, eq } from "drizzle-orm";
import { canonicalJson } from "@/server/task-state/effective-launch";
import { withDeferredSpawnDispatch } from "@/server/engine/spawn-repair";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { AppDb } from "@/server/db/client";
import { events, projects, tasks } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import {
  appendTaskEvent,
  insertTaskEventRow,
  insertTaskEventRowIfAbsent,
  collectTaskEventPublication,
} from "@/server/engine/events";
import { memoryCallRows, recordMemoryCalls } from "@/server/engine/memory/memory-calls";
import type { Tx } from "@/server/task-state/tx";
import {
  captureMcpTaskReferences,
  mergeMcpTaskReferences,
} from "@/server/engine/handoff-authority";
import { carryResolvedRefOwners, referenceCaptureMemo } from "@/server/engine/linked-child-content";
import { isMcpToolError, McpToolError } from "@/server/engine/delivery";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { tracer, recordError, recordRejection } from "@/server/tracing";
import { SpanStatusCode } from "@opentelemetry/api";
import type { JsonValue } from "@/lib/json-value";
import type {
  ChannelPostJson,
  EntityRefJson,
  MemorySearchResultHit,
  ToolRowTargetJson,
} from "@/server/db/json-types";
import { parseDocumentTaskRefSource, parseUncRef } from "@/lib/unc-ref";
import { maybePollLoopNudge } from "./poll-loop";
import { registerCoordinatorTools } from "./tools/coordinator";
import { registerDevServerTools } from "./tools/dev-server";
import {
  registerDocumentReadTools,
  registerDocumentHybridTools,
  registerDocumentProposalTools,
  registerDocumentWriteTools,
  registerManagerDocumentTools,
} from "./tools/documents";
import { registerReadTool } from "./tools/read";
import { registerUncoverTools } from "./tools/uncover";
import { registerWireframeTools } from "./tools/wireframes";
import { registerManagerTools } from "./tools/manager";
import { registerManagerLoopTools } from "./tools/loops";
import { registerManagerProjectConfigTools } from "./tools/project-config";
import { registerManagerModelTools } from "./tools/models";
import { registerAskUserTool } from "./tools/ask-user";
import {
  mayRequestDocumentAccess,
  registerRequestDocumentAccessTool,
} from "./tools/document-access";
import {
  registerMemoryTools,
  registerMemoryChangelogTool,
  registerMemoryKindsTool,
  registerMemoryProjectsTool,
} from "./tools/memory";
import { registerTodoTools } from "./tools/todos";
import { registerValidatorTools } from "./tools/validator";
import { registerGoalieTools } from "./tools/goalie";
import {
  assertCurrentAgentGeneration,
  loadActiveValidatorAuthority,
  validatorRequestAuthority,
} from "./validator-authority";
import {
  loadRuntimeMcpIoAuthoritySnapshot,
  type FencedMutation,
  type RuntimeIoMcpMutationTool,
  type RuntimeMcpIoAuthoritySnapshot,
  type RuntimeMcpMemoryMutationTool,
  type RuntimeMcpMemoryPreparation,
  type SetRuntimeMcpIoPhase2Expectation,
  type RuntimeBackedMcpMutationTool,
  type RuntimeMcpMutationFenceOptions,
  type RuntimeResultMcpMutationTool,
  withRuntimeMcpIoMutationPhases,
  withRuntimeMcpMemoryMutationFence,
  withRuntimeMcpMutationFence,
  unfencedMutation,
} from "./mutation-authority";

/* ————————————————————————————————————————————————————————————————————————— */
/*  Closed tool schemas                                                     */
/* ————————————————————————————————————————————————————————————————————————— */

/** An object schema that rejects keys it does not name — `z.strictObject(…)`. */
type StrictToolSchema = z.ZodObject<z.core.$ZodLooseShape, z.core.$strict>;
type ClosedToolSchema = z.ZodType<Record<string, JsonValue>>;
export type ToolCallExtra = Parameters<ToolCallback<ClosedToolSchema>>[1];

/**
 * What every tool module registers through, in place of `McpServer` itself.
 *
 * `McpServer.registerTool` builds a plain `z.object()` from the raw shape it is
 * given, and zod's default mode DISCARDS keys the shape does not name. A model
 * that guesses `content` for a parameter actually called `body` therefore gets
 * a successful call with the content silently discarded. Closing the schema
 * prevents that mismatch from creating a document with a title but no body.
 *
 * `closeToolSchemas` re-registers each raw shape as `z.strictObject`, so an
 * unrecognised key is a validation error naming the key — the same shape of
 * error a missing required field already produced — and the advertised JSON
 * Schema carries `additionalProperties: false`, which lets a client refuse the
 * call before it is made.
 *
 * A module may also hand over a schema it built itself, when it needs `z.infer`
 * on the shape. That one is not rebuilt — it may carry object-level refinements
 * a rebuild would drop — but it IS probed, because zod v4 spells `$strict` and
 * `$strip` as the same type and the compiler cannot tell a closed object from
 * an open one. See `assertRejectsUnknownKeys`.
 */
export interface ToolRegistrar {
  registerTool<InputArgs extends undefined | ZodRawShapeCompat | ClosedToolSchema = undefined>(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      /** The committed creation boundary owns list publication, including replay suppression. */
      taskListPublication?: "committed_creation";
    },
    cb: ToolCallback<InputArgs>,
  ): void;
}

/** A zod schema instance carries `_zod`; a raw shape is a bare record of them. */
function isSchemaInstance(
  schema: ZodRawShapeCompat | ClosedToolSchema,
): schema is ClosedToolSchema {
  return "_zod" in schema;
}

/** A key no real schema names, so its rejection is the proof we're after. */
const UNKNOWN_KEY_PROBE = "__unc_unknown_key_probe__";

/**
 * Registration-time proof that a pre-built schema rejects unknown keys.
 *
 * Only a parse can answer this — `$strict` and `$strip` are the same type in
 * zod v4 — so probe once per tool while the server is being built, which turns
 * a loose schema into a startup failure instead of silent per-call data loss.
 * The probe carries nothing else, so required fields are missing too; those
 * issues are ignored and only `unrecognized_keys` counts.
 */
function assertRejectsUnknownKeys(toolName: string, schema: ClosedToolSchema): void {
  const result = schema.safeParse({ [UNKNOWN_KEY_PROBE]: true });
  const closed =
    !result.success && JSON.stringify(result.error.issues).includes('"code":"unrecognized_keys"');
  if (!closed) {
    throw new Error(
      `MCP tool ${toolName}: inputSchema must reject unknown keys — build it with z.strictObject, not z.object`,
    );
  }
}

const COORDINATION_CLI_TOOLS = {
  workers: new Set(["add_worker", "fork_agent", "get_agent", "list_agents", "stop_agent"]),
  todos: new Set([
    "answer_question",
    "ask_agent",
    "assign",
    "complete_todo",
    "create_todo",
    "finish_assignment",
    "get_todo",
    "list_todos",
    "raise_blocker",
    "resolve_blocker",
  ]),
};
type CoordinationClient = keyof typeof COORDINATION_CLI_TOOLS;

function coordinationClientForTool(name: string): CoordinationClient | null {
  if (COORDINATION_CLI_TOOLS.todos.has(name)) return "todos";
  if (COORDINATION_CLI_TOOLS.workers.has(name)) return "workers";
  return null;
}

function isDeliberateRefusal(error: Error): error is McpToolError {
  return isMcpToolError(error) && !error.failure;
}

function refusalText(message: string, presentation: McpPresentationMode, mark: boolean) {
  const result = errText(message, presentation);
  return mark ? { ...result, _meta: { "unc/refusal": true } } : result;
}

export function closeToolSchemas(
  server: McpServer,
  taskListPublicationPolicies = new Map<string, "committed_creation">(),
  presentation: McpPresentationMode = "machine",
  {
    coordinationClient = null,
    runtimeSession = false,
  }: { coordinationClient?: CoordinationClient | null; runtimeSession?: boolean } = {},
): ToolRegistrar {
  const schemas = new Map<string, ClosedToolSchema | undefined>();
  if (presentation === "text" && "server" in server) {
    // SDK schema validation precedes our callbacks. Wrap public handler
    // registration so SDK refusals also cross the agent text boundary.
    const setRequestHandler = server.server.setRequestHandler.bind(server.server);
    server.server.setRequestHandler = (schema, handler) => {
      setRequestHandler(schema, async (request, extra) => {
        const result = await handler(request, extra);
        const call = CallToolRequestSchema.safeParse(request);
        const toolResult = CallToolResultSchema.safeParse(result);
        if (!call.success || !toolResult.success || !toolResult.data.isError) return result;
        const name = call.data.params.name;
        if (!schemas.has(name)) {
          const requiredClient = runtimeSession ? coordinationClientForTool(name) : null;
          if (requiredClient !== null && requiredClient !== coordinationClient) {
            return refusalText(
              `Tool ${name} is available through the \`${requiredClient}\` CLI. Run \`${requiredClient} --help\` for syntax.`,
              presentation,
              coordinationClient !== null,
            );
          }
          return refusalText(
            `invalid arguments for ${name}\ntool: Tool ${name} not found`,
            presentation,
            coordinationClient !== null,
          );
        }
        const inputSchema = schemas.get(name);
        const parsed = await inputSchema?.safeParseAsync(call.data.params.arguments ?? {});
        if (parsed && !parsed.success) {
          const issues = parsed.error.issues.map(
            (issue) => `${issue.path.map(String).join(".") || "arguments"}: ${issue.message}`,
          );
          return refusalText(
            `invalid arguments for ${name}\n${issues.join("\n")}`,
            presentation,
            coordinationClient !== null,
          );
        }
        return result;
      });
    };
  }
  const invoke = async (name: string, fn: () => ReturnType<ToolCallback>) => {
    try {
      return await fn();
    } catch (error) {
      const normalized = error instanceof Error ? normalizeMcpToolError(error) : error;
      return tracer.startActiveSpan("mcp.callback.failure", (span) => {
        try {
          const refused = normalized instanceof Error && isDeliberateRefusal(normalized);
          if (refused) {
            recordRejection(span, "mcp_tool_refusal", { "mcp.tool.error": normalized.message });
          } else {
            recordError(span, normalized as Error, "mcp callback failed before tool execution");
          }
          return refusalText(
            publicErrorMessage(normalized),
            presentation,
            refused &&
              coordinationClient !== null &&
              coordinationClient === coordinationClientForTool(name),
          );
        } finally {
          span.end();
        }
      });
    }
  };
  return {
    registerTool: (name, config, cb) => {
      const { inputSchema, taskListPublication, ...sdkConfig } = config;
      if (taskListPublication !== undefined)
        taskListPublicationPolicies.set(name, taskListPublication);
      if (inputSchema === undefined) {
        schemas.set(name, undefined);
        server.registerTool(name, { ...sdkConfig, inputSchema: undefined }, (extra) =>
          invoke(name, () => (cb as ToolCallback)(extra)),
        );
        return;
      }
      let closed: ClosedToolSchema;
      if (isSchemaInstance(inputSchema)) {
        assertRejectsUnknownKeys(name, inputSchema);
        closed = inputSchema;
      } else {
        closed = z.strictObject(inputSchema) as ClosedToolSchema;
      }
      schemas.set(name, closed);
      server.registerTool(name, { ...sdkConfig, inputSchema: closed }, (input, extra) =>
        invoke(name, () => (cb as ToolCallback<StrictToolSchema>)(input, extra)),
      );
    },
  };
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Shared helpers                                                          */
/* ————————————————————————————————————————————————————————————————————————— */

/** MCP tool results are JSON-stringified for the model; shape varies by tool. */
export interface McpToolResult {
  [key: string]: object | string | boolean | undefined;
  content: { type: "text"; text: string }[];
  isError?: boolean;
  _meta?: { [RUNTIME_MATERIALIZATION_KEY]: RuntimeMaterialization };
}
export function okJson(data: JsonValue): McpToolResult {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

export function errText(message: string, presentation: McpPresentationMode = "machine") {
  return {
    content: [
      {
        type: "text" as const,
        text: presentation === "machine" ? JSON.stringify({ error: message }) : `error: ${message}`,
      },
    ],
    isError: true as const,
  };
}

/**
 * Sentinel for tools that need to return raw plain text (not JSON-encoded).
 * Use when the response includes multi-line content that agents may need to
 * reproduce verbatim — JSON encoding would turn real newlines into \n escape
 * sequences which agents sometimes transcribe literally.
 */
const PLAIN_TEXT_BRAND = "__unc_plain_text__" as const;
interface PlainText {
  _brand: typeof PLAIN_TEXT_BRAND;
  text: string;
}
export function plainText(text: string): PlainText {
  return { _brand: PLAIN_TEXT_BRAND, text };
}
/** Guard requires caller to first check `typeof v === "object" && v !== null`. */
function isPlainText(v: object): v is PlainText {
  return (v as Record<string, string>)._brand === PLAIN_TEXT_BRAND;
}

/**
 * Sentinel for tools that need to attach extra metadata to the McpToolCall
 * event payload beyond what's derivable from input/output. Two carriers:
 *   - `entityRef`: explicit UUID for the event journal when the wire response
 *     no longer carries the entity's internal UUID (name-keyed manager tools).
 *   - `resultSeqs`: rank-ordered memory seqs returned by `memory_search`;
 *     consumed by the dreaming-phase zero-result query loader.
 * Handler wraps the wire payload via `withMcpMeta(data, meta)`; runTool unwraps
 * to `data` for okJson and folds `meta` into the event payload.
 */
const WITH_META_BRAND = "__unc_with_meta__" as const;
interface McpToolMeta {
  channelPost?: ChannelPostJson;
  uncover?: UncoverToolMetadata;
  /** Renderer-only facts; not part of raw results or invocation receipts. */
  presentation?: ToolPresentation;
  entityRef?: McpEntityRef;
  /** What the transcript row shows and opens when the arguments do not say it. */
  rowTarget?: ToolRowTargetJson;
  resultSeqs?: number[];
  /**
   * The exact `memory_search` page with each hit's owning project, recorded
   * whenever the search read anything but the host alone.
   */
  resultHits?: MemorySearchResultHit[];
  /** Stage provenance of `resultHits`, index-aligned; see `McpToolCall.resultHitStageIds`. */
  resultHitStageIds?: (string | null)[];
  /** Row id `get_memory` read; durable evidence for the get-before-write guard. */
  readMemoryId?: string;
  /**
   * Projects whose memories a memory read covered (`memory_calls` attribution);
   * absent means the session's project.
   */
  memoryProjectIds?: string[];
  /**
   * A per-item failure the tool absorbed so its other items could complete
   * (a worker that did not spawn). The call still answers the agent, but the
   * span ends `ERROR` with this error's Postgres cause attached, so a partial
   * failure never reads as a success in traces.
   */
  failure?: { message: string; error: Error };
}
interface WithMcpMeta {
  _brand: typeof WITH_META_BRAND;
  data: JsonValue | PlainText | RuntimeMaterializationResult;
  meta: McpToolMeta;
}
export function withMcpMeta(
  data: JsonValue | PlainText | RuntimeMaterializationResult,
  meta: McpToolMeta,
): WithMcpMeta {
  return { _brand: WITH_META_BRAND, data, meta };
}
/**
 * Backwards-compat alias for the original `withEntityRef` sentinel — kept so
 * existing call sites in tools/manager, tools/coordinator, and plan handlers
 * continue compiling unchanged.
 */
export function withEntityRef(data: JsonValue, entityRef: McpEntityRef): WithMcpMeta {
  return withMcpMeta(data, { entityRef });
}
function isWithMcpMeta(v: object): v is WithMcpMeta {
  return (v as Record<string, string>)._brand === WITH_META_BRAND;
}

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- tool responses have independent generic types; JSON serialization is the boundary.
function safeStringify(input: unknown): string {
  try {
    return JSON.stringify(input);
  } catch {
    return "{}";
  }
}

interface JournalReceipt {
  key: string;
  canonicalInput: string;
}
// eslint-disable-next-line @typescript-eslint/no-restricted-types -- the shared journal normalizes heterogeneous typed tool responses.
type SuccessfulJournal = (writer: AppDb, data: unknown, receipt?: JournalReceipt) => Promise<void>;

// eslint-disable-next-line @typescript-eslint/no-restricted-types -- narrow heterogeneous tool responses before encoding them.
function describeToolResult(data: unknown) {
  const isMeta = typeof data === "object" && data !== null && isWithMcpMeta(data);
  const output = isMeta ? data.data : data;
  const isObj = typeof output === "object" && output !== null;
  const isPlain = isObj && isPlainText(output);
  const materialization = isObj && isRuntimeMaterialization(output) ? output : undefined;
  return {
    wireData: materialization?.data ?? (isPlain ? {} : (output as JsonValue)),
    plainText: isPlain ? output.text : undefined,
    materialization,
    meta: isMeta ? data.meta : undefined,
  };
}

export type RunTool = <T>(
  toolName: string,
  input: object,
  fn: (journal?: SuccessfulJournal) => Promise<T>,
  journalOwned?: boolean,
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

export type RunMutationTool = <T>(
  toolName: RuntimeBackedMcpMutationTool,
  input: object,
  fn: (toolDb: AppDb) => Promise<T>,
  /** Rows the body locks ahead of the task row; see `RuntimeMcpMutationPrelock`. */
  options?: RuntimeMcpMutationFenceOptions & { invocationId?: string },
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

/**
 * A mutation whose body runs on the root handle and opens fenced transactions
 * itself, so it can await runtime I/O between them with no transaction open.
 */
export type RunPhasedMutationTool = <T>(
  toolName: RuntimeBackedMcpMutationTool,
  input: object,
  fn: (rootDb: AppDb, fence: FencedMutation) => Promise<T>,
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

export type RunResultMutationTool = <T>(
  toolName: RuntimeResultMcpMutationTool,
  input: object,
  fn: (rootDb: AppDb) => Promise<T>,
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

export interface MemoryMutationPostCommit<C, A, R> {
  advise: (rootDb: AppDb, committed: C) => Promise<A>;
  present: (committed: C, advice: A | null) => R;
}

export type RunMemoryMutationTool = <P, C, A, R>(
  toolName: RuntimeMcpMemoryMutationTool,
  input: object,
  prepare: (db: AppDb) => Promise<RuntimeMcpMemoryPreparation<P>>,
  commit: (db: AppDb, prepared: P) => Promise<C>,
  postCommit: MemoryMutationPostCommit<C, A, R>,
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

async function runMemoryPostCommit<C, A, R>(
  rootDb: AppDb,
  committed: C,
  postCommit: MemoryMutationPostCommit<C, A, R>,
): Promise<R> {
  let advice = null;
  try {
    advice = await postCommit.advise(rootDb, committed);
  } catch (error) {
    console.error("[memory] post-commit advice failed", error);
  }
  return postCommit.present(committed, advice);
}

export type RunRuntimeIoMutationTool = <T>(
  toolName: RuntimeIoMcpMutationTool,
  input: object,
  fn: (
    ioDb: AppDb,
    authority: RuntimeMcpIoAuthoritySnapshot,
    setPhase2Expectation: SetRuntimeMcpIoPhase2Expectation,
  ) => Promise<T>,
) => Promise<ReturnType<typeof okJson> | ReturnType<typeof errText>>;

/** Compatibility path for direct tool-registration tests. Production passes
 * the fenced runner built by registerMcpTools. */
export function unfencedMutationRunner(db: AppDb, runTool: RunTool): RunMutationTool {
  return (toolName, input, fn, options) =>
    runTool(toolName, input, async () => {
      const committed = await fn(db);
      await options?.postCommit?.(db);
      return committed;
    });
}

/** Direct-registration counterpart of the phased runner: no execution-generation fence. */
export function unfencedPhasedMutationRunner(db: AppDb, runTool: RunTool): RunPhasedMutationTool {
  return (toolName, input, fn) => runTool(toolName, input, () => fn(db, unfencedMutation(db)));
}

export function unfencedResultMutationRunner(db: AppDb, runTool: RunTool): RunResultMutationTool {
  return (toolName, input, fn) => runTool(toolName, input, () => fn(db));
}

/** Direct/PGlite compatibility runner. The inner memory transaction owns locks. */
export function unfencedMemoryMutationRunner(db: AppDb, runTool: RunTool): RunMemoryMutationTool {
  return (toolName, input, prepare, commit, postCommit) =>
    runTool(toolName, input, async () => {
      const prepared = await prepare(db);
      const committed = await commit(db, prepared.value);
      return runMemoryPostCommit(db, committed, postCommit);
    });
}

export function unfencedRuntimeIoMutationRunner(
  db: AppDb,
  session: ResolvedMcpSession,
  runTool: RunTool,
): RunRuntimeIoMutationTool {
  return (toolName, input, fn) =>
    runTool(toolName, input, async () =>
      fn(db, await loadRuntimeMcpIoAuthoritySnapshot(db, session), () => undefined),
    );
}

export interface RegisterMcpToolsOptions {
  presentation?: McpPresentationMode;
  client?: "mem";
  /**
   * True only for the authenticated shell-native `doc` CLI request
   * (`x-unc-client: doc` on a runtime session). Gates the document tool family
   * for non-manager tasks; the manager's document tools ignore it.
   */
  documentClient?: boolean;
  /** Show the requested CLI family to an authenticated runtime. */
  coordinationClient?: CoordinationClient | null;
  /**
   * This process's positive cache of agent ids that already passed the
   * first-`save_memory` reflection gate; the durable claim is
   * `agents.memory_save_reflected_at`. Supplied by the MCP handler; omitted in
   * tests that don't exercise the gate (the gate is then inert).
   */
  saveReflected?: Set<number>;
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Entity reference derivation (for event sourcing)                        */
/* ————————————————————————————————————————————————————————————————————————— */

type McpEntityRef = EntityRefJson;

/** Ref-bearing argument names whose project the transcript row links to. */
const TARGET_ARGUMENT_KEYS = ["ref", "current_plan", "base_ref", "task_id"] as const;

/** Same-account project id for a ref slug; the call already authorized it. */
/** Linked slug → project id, resolved at most once per slug for one journal entry. */
type ProjectSlugResolver = (slug: string) => Promise<string | undefined>;

function journalSlugResolver(db: AppDb, session: ResolvedMcpSession): ProjectSlugResolver {
  const resolved = new Map<string, Promise<string | undefined>>();
  return (slug) => {
    let projectId = resolved.get(slug);
    if (!projectId) {
      projectId = projectIdForSlug(db, session, slug);
      resolved.set(slug, projectId);
    }
    return projectId;
  };
}

async function projectIdForSlug(
  db: AppDb,
  session: ResolvedMcpSession,
  slug: string,
): Promise<string | undefined> {
  if (slug === session.projectSlug) return undefined;
  const [row] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, session.accountId),
        eq(projects.slug, slug),
        projectAccessSql(projects.id),
      ),
    )
    .limit(1);
  return row && row.id !== session.projectId ? row.id : undefined;
}

/**
 * Records the project owning the entity a transcript row opens, when it is not
 * the session's own, from the call's own selector. A linked child task arrives
 * stamped by its handler, which resolved the child. Todos, plans, roles,
 * workflows and validations belong to the calling task or host and stay
 * unstamped.
 */
async function stampEntityProject(
  resolveSlug: ProjectSlugResolver,
  input: object,
  entityRef: McpEntityRef,
): Promise<McpEntityRef> {
  switch (entityRef.kind) {
    case "memory": {
      if (entityRef.projectId !== undefined) return entityRef;
      const slug = (input as Record<string, JsonValue | undefined>).project;
      if (typeof slug !== "string") return entityRef;
      const projectId = await resolveSlug(slug);
      return projectId ? { ...entityRef, projectId } : entityRef;
    }
    case "document":
    case "wireframe": {
      if (entityRef.projectId !== undefined || !entityRef.sourceRef) return entityRef;
      const slug =
        parseDocumentTaskRefSource(entityRef.sourceRef)?.projectSlug ??
        parseUncRef(entityRef.sourceRef)?.projectSlug;
      if (!slug) return entityRef;
      const projectId = await resolveSlug(slug);
      return projectId ? { ...entityRef, projectId } : entityRef;
    }
    default:
      return entityRef;
  }
}

/** The linked project of the row's argument ref, for argument-link dispatch. */
async function argumentTargetProject(
  resolveSlug: ProjectSlugResolver,
  input: object,
): Promise<string | undefined> {
  const args = input as Record<string, JsonValue | undefined>;
  for (const key of TARGET_ARGUMENT_KEYS) {
    const value = args[key];
    if (typeof value !== "string") continue;
    const slug = parseDocumentTaskRefSource(value)?.projectSlug ?? parseUncRef(value)?.projectSlug;
    if (!slug) continue;
    return resolveSlug(slug);
  }
  return undefined;
}

function toPositiveInt(v: number | null | undefined): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const n = Math.trunc(v);
  return n > 0 ? n : null;
}

function deriveEntityRef(opts: {
  toolName: string;
  input: object;
  data: JsonValue;
}): McpEntityRef | undefined {
  const { toolName, input, data } = opts;
  const inObj = input as Record<string, string | number | boolean | null | undefined>;
  const outObj =
    typeof data === "object" && data !== null ? (data as Record<string, JsonValue>) : null;

  const documentSourceRef = (value: JsonValue | undefined): McpEntityRef | undefined => {
    if (typeof value !== "string") return undefined;
    const ref = parseDocumentTaskRefSource(value);
    return ref
      ? { kind: "document", documentSeq: ref.documentSequence, sourceRef: value }
      : undefined;
  };
  const wireframeSourceRef = (value: JsonValue | undefined): McpEntityRef | undefined => {
    if (typeof value !== "string") return undefined;
    const ref = parseUncRef(value);
    return ref?.kind === "wireframe" || ref?.kind === "wireframeRevision"
      ? { kind: "wireframe", wireframeSeq: ref.wireframeSequence, sourceRef: value }
      : undefined;
  };

  switch (toolName) {
    /* Workflows + Roles + Tasks + submit_plan: handlers emit their entity refs
       explicitly via the `withEntityRef` sentinel — the wire shape is keyed by
       name / public number, so the internal UUID is no longer on the wire and
       cannot be derived from input/output. */

    /* Memories */
    case "save_memory": {
      const seq = toPositiveInt(typeof outObj?.id === "number" ? outObj.id : null);
      return seq != null ? { kind: "memory", memoryId: seq } : undefined;
    }
    case "get_memory":
    case "update_memory":
    case "patch_memory":
    case "delete_memory": {
      const seq = toPositiveInt(typeof inObj.id === "number" ? inObj.id : null);
      return seq != null ? { kind: "memory", memoryId: seq } : undefined;
    }
    case "memory_changelog":
      return undefined;

    /* Todos — create-style: seq is in output id */
    case "create_todo":
    case "assign":
    case "ask_agent":
    case "ask_child":
    case "ask_user":
    case "request_document_access":
    case "request_channel_attachment":
    case "raise_blocker": {
      const seq = toPositiveInt(typeof outObj?.id === "number" ? outObj.id : null);
      return seq != null ? { kind: "todo", todoSeq: seq } : undefined;
    }

    /* Todos — read/complete-style: seq is in input id */
    case "get_todo":
    case "complete_todo":
    case "resolve_blocker":
    case "finish_assignment":
    case "answer_question": {
      const seq = toPositiveInt(typeof inObj.id === "number" ? inObj.id : null);
      return seq != null ? { kind: "todo", todoSeq: seq } : undefined;
    }

    /* list_todos: no specific entity */
    case "list_todos":
      return undefined;

    /* Documents — create-style: the canonical ref is in the output. */
    case "create_document":
      return documentSourceRef(outObj?.result_ref);

    /* Document results name the immutable source that the call produced or
       materialized. Prefer it over the input: proposal updates create a new
       descendant, and base-document reads resolve to an exact revision. */
    case "update_document":
      return documentSourceRef(outObj?.result_ref);
    case "read":
      return documentSourceRef(outObj?.ref) ?? wireframeSourceRef(outObj?.ref);
    case "present_wireframe":
      return wireframeSourceRef(outObj?.ref);
    case "diff_document":
      return documentSourceRef(outObj?.to_ref);

    /* list_documents: no specific entity */
    case "list_documents":
      return undefined;

    default:
      return undefined;
  }
}

/* ————————————————————————————————————————————————————————————————————————— */
/*  Plan-approval gate                                                      */
/* ————————————————————————————————————————————————————————————————————————— */

/**
 * Tools that must not run before the task plan is approved.
 * `PLAN_GATED_TOOLS` are blocked while the authoritative state is in the plan
 * phase and the plan is not yet cleared to run: `requirePlanApproval` (awaiting
 * approval) OR validation enabled (`validationEffort !== 'off'`: held until
 * validation completes, even with approval off; see
 * auto-validation). Without either, `submit_plan` approves on
 * submission and moves the task to `execute`.
 *
 * `PLANNING_REFUSED_TOOLS` are blocked in every plan phase, including approval
 * off with validation off: a coordinator that never calls `submit_plan` keeps
 * the task in `plan`, and these tools are how it would otherwise finish its job
 * there.
 */

/* ————————————————————————————————————————————————————————————————————————— */
/*  Entry point                                                             */
/* ————————————————————————————————————————————————————————————————————————— */

export async function registerMcpTools(
  rawServer: McpServer,
  db: AppDb,
  session: ResolvedMcpSession,
  /** This process's positive cache of row ids the session agent read via `get_memory`. */
  loadedMemoryIds?: Set<string>,
  options: RegisterMcpToolsOptions = {},
): Promise<void> {
  const presentation = options.presentation ?? session.presentation ?? "text";
  session = { ...session, presentation };
  const runtimeSession = session.source === "runtime";
  const coordinationClient = runtimeSession ? (options.coordinationClient ?? null) : null;
  const taskListPublicationPolicies = new Map<string, "committed_creation">();
  const closedServer = closeToolSchemas(rawServer, taskListPublicationPolicies, presentation, {
    coordinationClient,
    runtimeSession,
  });
  const server: ToolRegistrar = gateToolDiagrams({
    registerTool(name, config, callback) {
      mcpPauseToolPolicy(name);
      closedServer.registerTool(name, config, callback);
    },
  });
  const runTool: RunTool = async (toolName, input, fn, journalOwned = false) => {
    const markRefusal =
      coordinationClient !== null && coordinationClient === coordinationClientForTool(toolName);
    let authority: Awaited<ReturnType<typeof loadActiveValidatorAuthority>> = null;
    let executionPaused = false;
    try {
      mcpPauseToolPolicy(toolName);
      executionPaused = await readTaskExecutionPaused(db, {
        taskId: session.taskId,
        agentId: session.agentId,
      });
      if (executionPaused && mcpToolBlockedByPause(toolName))
        return refusalText(taskPausedToolError(session), presentation, markRefusal);
      if (session.source === "runtime") await assertCurrentAgentGeneration(db, session);
      if (session.isValidator)
        authority = await loadActiveValidatorAuthority(
          db,
          session,
          toolName === "complete_validation",
        );
      if (session.isValidator && authority === null) {
        throw new McpToolError(
          `Validator ${session.agentId} has no active assignment for ${toolName} at generation ${session.executionGeneration}`,
        );
      }
    } catch (error) {
      return refusalText(
        reportPublicFailure(error, "mcp-authority"),
        presentation,
        markRefusal && error instanceof Error && isDeliberateRefusal(error),
      );
    }
    const gateError = planGateError(toolName, {
      ...session,
      phase: session.taskState.phase,
      planGate: session.taskState.planGate,
    });
    if (gateError) return refusalText(gateError, presentation, markRefusal);
    // Poll-loop circuit breaker: an agent busy-polling read-only status tools
    // while awaiting its own reply is livelocked (polling keeps it `working`,
    // which is exactly what blocks reply delivery). Short-circuit the poll and
    // tell it to yield. The call is still journaled below so the trailing-run
    // detection stays consistent and every further poll keeps tripping.
    const uncoverTool = toolName.startsWith("uncover_");
    let pollNudge: string | null;
    let taskRefBindings: Awaited<ReturnType<typeof captureMcpTaskReferences>>;
    const captureContext = { projectId: session.projectId };
    const preExecutionMemo = referenceCaptureMemo();
    try {
      taskRefBindings = uncoverTool
        ? []
        : await captureMcpTaskReferences(
            db,
            session.accountId,
            { args: safeStringify(input) },
            {
              ...captureContext,
              call: { taskId: session.taskId, tool: toolName, taskKind: session.taskKind },
            },
            preExecutionMemo,
          );
      pollNudge = executionPaused ? null : await maybePollLoopNudge(db, session, toolName, input);
    } catch (error) {
      return refusalText(
        reportPublicFailure(error, "mcp-poll-gate"),
        presentation,
        markRefusal && error instanceof Error && isDeliberateRefusal(error),
      );
    }
    if (pollNudge !== null) {
      await appendTaskEvent(db, {
        taskId: session.taskId,
        agentId: session.agentId,
        eventType: "McpToolCall",
        source: "agent",
        payload: {
          type: "McpToolCall",
          tool: toolName,
          args: uncoverTool ? redactUncoverArgs(safeStringify(input)) : safeStringify(input),
          ...(taskRefBindings.length ? { taskRefBindings } : {}),
          ...(options.client ? { client: options.client } : {}),
        },
      });
      return refusalText(pollNudge, presentation, markRefusal);
    }
    return tracer.startActiveSpan(
      `mcp.tool.${toolName}`,
      {
        attributes: {
          "mcp.tool.name": toolName,
          "mcp.task_id": session.taskId,
          "mcp.agent_id": String(session.agentId),
        },
      },
      async (span) => {
        const status = { committed: false };
        let bodyReturned = false;
        try {
          const journal: SuccessfulJournal = async (writer, data, receipt) => {
            const { wireData, meta } = describeToolResult(data);
            const resolveSlug = journalSlugResolver(writer, session);
            const derivedRef =
              meta?.entityRef ?? deriveEntityRef({ toolName, input, data: wireData });
            const entityRef = derivedRef
              ? await stampEntityProject(resolveSlug, input, derivedRef)
              : undefined;
            const targetProjectId = uncoverTool
              ? undefined
              : await argumentTargetProject(resolveSlug, input);
            const resultSeqs = meta?.resultSeqs;
            const resultHits = meta?.resultHits;
            const resultHitStageIds = meta?.resultHitStageIds;
            const readMemoryId = meta?.readMemoryId;
            const taskListPublication = taskListPublicationPolicies.get(toolName);
            // Both captures read one snapshot: nothing is written between them.
            const memo = await carryResolvedRefOwners(preExecutionMemo);
            const resultBindings = entityRef
              ? await captureMcpTaskReferences(
                  writer,
                  session.accountId,
                  { args: safeStringify(entityRef), entityRef },
                  captureContext,
                  memo,
                )
              : [];
            // A numeric todo's admission is fixed at insert and already bound
            // by the pre-execution capture, so this one omits the tool call.
            const currentInputBindings = uncoverTool
              ? []
              : await captureMcpTaskReferences(
                  writer,
                  session.accountId,
                  { args: safeStringify(input) },
                  captureContext,
                  memo,
                );
            const journalBindings = mergeMcpTaskReferences(
              taskRefBindings,
              resultBindings,
              currentInputBindings,
            );
            const event = {
              taskId: session.taskId,
              agentId: session.agentId,
              eventType: "McpToolCall",
              source: "agent" as const,
              payload: {
                type: "McpToolCall" as const,
                tool: toolName,
                args: uncoverTool
                  ? redactUncoverArgs(safeStringify(input), meta?.uncover)
                  : safeStringify(input),
                ...(meta?.uncover ? { uncover: meta.uncover } : {}),
                ...(toolName === "post_to_channel" && meta?.channelPost
                  ? { channelPost: meta.channelPost }
                  : {}),
                ...(receipt
                  ? { invocation: { canonicalInput: receipt.canonicalInput, response: wireData } }
                  : {}),
                ...(journalBindings.length ? { taskRefBindings: journalBindings } : {}),
                ...(options.client ? { client: options.client } : {}),
                ...(entityRef ? { entityRef } : {}),
                ...(targetProjectId ? { targetProjectId } : {}),
                ...(meta?.rowTarget ? { rowTarget: meta.rowTarget } : {}),
                ...(resultSeqs !== undefined ? { resultSeqs } : {}),
                ...(resultHits !== undefined ? { resultHits } : {}),
                ...(resultHitStageIds !== undefined ? { resultHitStageIds } : {}),
                ...(readMemoryId !== undefined ? { readMemoryId } : {}),
                ...(taskListPublication === undefined ? {} : { taskListPublication }),
              },
            };
            const memoryRows = memoryCallRows({
              tool: toolName,
              entityRef,
              resultSeqs,
              resultHits,
              memoryProjectIds: meta?.memoryProjectIds ?? [session.projectId],
            });
            if (receipt) {
              const inserted = await insertTaskEventRowIfAbsent(writer, {
                ...event,
                dedupeKey: receipt.key,
              });
              if (!inserted.inserted) throw new McpToolError("MCP invocation receipt conflict");
              await collectTaskEventPublication(writer, inserted.row);
            } else if (memoryRows.length > 0) {
              // The event and its memory_calls rows commit together; the
              // event publishes after that commit.
              const record = async (tx: AppDb | Tx) => {
                const row = await insertTaskEventRow(tx, event);
                if (!row) throw new Error("McpToolCall event insert returned no row");
                await collectTaskEventPublication(tx, row);
                await recordMemoryCalls(tx, row, memoryRows);
              };
              await ("$client" in writer ? writer.transaction(record) : record(writer));
            } else await appendTaskEvent(writer, event);
          };
          // A fenced call may commit before its dispatch or audit fails.
          const invoke = () =>
            markRefusal ? withRootCommitObserver(status, () => fn(journal)) : fn(journal);
          const data = await (authority
            ? validatorRequestAuthority.run(authority, invoke)
            : invoke());
          bodyReturned = true;
          const { wireData, meta, materialization, plainText } = describeToolResult(data);
          if (!journalOwned) {
            // Channel post prose is retained in the audit. Keep SQL parameters
            // out of diagnostics even if the separate journal write fails.
            if (toolName === "post_to_channel") await outboxCallerBoundary(() => journal(db, data));
            else await journal(db, data);
          }
          if (meta?.failure) recordError(span, meta.failure.error, meta.failure.message);
          else span.setStatus({ code: SpanStatusCode.OK });
          if (materialization && session.source === "runtime") {
            return {
              content: [{ type: "text" as const, text: materialization.text }],
              _meta: { [RUNTIME_MATERIALIZATION_KEY]: materialization.descriptor },
            };
          }
          if (plainText !== undefined) {
            return { content: [{ type: "text" as const, text: plainText }] };
          }
          return presentation === "machine"
            ? okJson(wireData)
            : {
                content: [
                  {
                    type: "text" as const,
                    text: renderToolResult(toolName, wireData, session, meta?.presentation),
                  },
                ],
              };
        } catch (error) {
          const e = error instanceof Error ? normalizeMcpToolError(error) : error;
          if (e instanceof Error && isMcpToolError(e) && e.uncover) {
            const uncover = e.uncover;
            try {
              await appendTaskEvent(db, {
                taskId: session.taskId,
                agentId: session.agentId,
                eventType: "McpToolCall",
                source: "agent",
                payload: {
                  type: "McpToolCall",
                  tool: toolName,
                  args: redactUncoverArgs(safeStringify(input), uncover),
                  uncover,
                  ...(options.client ? { client: options.client } : {}),
                },
              });
            } catch (journalError) {
              recordError(span, journalError as Error, "could not journal uncover call");
            }
          }
          const msg = e instanceof Error ? e.message : "error";
          // A refusal (`McpToolError` with `failure` false) is the tool's
          // answer to the agent: the span records it and nothing is logged. A
          // failure `McpToolError` and every other error get one ERROR record.
          const refused = e instanceof Error && isDeliberateRefusal(e);
          if (refused) {
            recordRejection(span, "mcp_tool_refusal", {
              "mcp.tool.error": msg,
              "exception.type": e.name,
            });
          } else {
            recordError(span, e as Error, `mcp tool ${toolName} failed`);
          }
          return refusalText(
            (refused ? e.agentText : undefined) ?? publicErrorMessage(e),
            presentation,
            markRefusal && refused && !status.committed && !bodyReturned,
          );
        } finally {
          span.end();
        }
      },
    );
  };
  const runMutationTool: RunMutationTool = (toolName, input, fn, fenceOptions) => {
    const invocationId = fenceOptions?.invocationId;
    const receiptOwned =
      (toolName === "assign" || toolName === "ask_agent" || toolName === "ask_child") &&
      invocationId !== undefined;
    if (receiptOwned) {
      const key = `mcp-invocation:${invocationId}`;
      const canonicalInput = safeStringify(canonicalJson(input as JsonValue));
      return runTool(
        toolName,
        input,
        async (journal) => {
          if (!journal) throw new Error("MCP journal callback missing");
          const write = async (writer: AppDb) => {
            const [existing] = await writer
              .select({ payload: events.payload })
              .from(events)
              .where(and(eq(events.taskId, session.taskId), eq(events.dedupeKey, key)))
              .limit(1);
            if (existing) {
              if (
                existing.payload.type !== "McpToolCall" ||
                existing.payload.tool !== toolName ||
                existing.payload.invocation?.canonicalInput !== canonicalInput
              )
                throw new McpToolError("MCP invocation reused with different input");
              return existing.payload.invocation.response;
            }
            const data = await fn(writer);
            await journal(writer, data, { key, canonicalInput });
            return data;
          };
          const prepare = async (tx: Tx) => {
            if (!fenceOptions?.beforeTaskLock) return;
            const [existing] = await tx
              .select({ id: events.id })
              .from(events)
              .where(and(eq(events.taskId, session.taskId), eq(events.dedupeKey, key)))
              .limit(1);
            // The writer rechecks this immutable receipt under the task fence.
            // A replay needs no live citation or recipient preparation.
            if (!existing) await fenceOptions.beforeTaskLock(tx);
          };
          return withDeferredSpawnDispatch(db, () =>
            withRuntimeMcpMutationFence(
              db,
              session,
              toolName,
              async (writer) => {
                if (!("$client" in writer)) return write(writer);
                return writer.transaction(async (tx) => {
                  await prepare(tx);
                  await tx
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(eq(tasks.id, session.taskId))
                    .for(TASK_ROW_LOCK);
                  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- root fallback supplies the same transaction query surface.
                  return write(tx as unknown as AppDb);
                });
              },
              { ...fenceOptions, beforeTaskLock: prepare },
            ),
          );
        },
        true,
      );
    }
    return runTool(toolName, input, () =>
      toolName === "post_to_channel"
        ? outboxCallerBoundary(() =>
            withRuntimeMcpMutationFence(db, session, toolName, fn, fenceOptions),
          ).catch((error) => {
            if (error instanceof OutboxError) throw new McpToolError(error.code);
            throw error;
          })
        : withRuntimeMcpMutationFence(db, session, toolName, fn, fenceOptions),
    );
  };
  const runPhasedMutationTool: RunPhasedMutationTool = (toolName, input, fn) =>
    runTool(toolName, input, () =>
      fn(db, (body, options) => withRuntimeMcpMutationFence(db, session, toolName, body, options)),
    );
  const runResultMutationTool: RunResultMutationTool = (toolName, input, fn) =>
    runTool(toolName, input, () => fn(db));
  const runMemoryMutationTool: RunMemoryMutationTool = (
    toolName,
    input,
    prepare,
    commit,
    postCommit,
  ) =>
    runTool(toolName, input, async () => {
      const committed = await withRuntimeMcpMemoryMutationFence(
        db,
        session,
        toolName,
        prepare,
        commit,
      );
      return runMemoryPostCommit(db, committed, postCommit);
    });
  const runRuntimeIoMutationTool: RunRuntimeIoMutationTool = (toolName, input, fn) =>
    toolName === "accept"
      ? runTool(
          toolName,
          input,
          async (journal) => {
            if (!journal) throw new Error("MCP journal callback missing");
            return withRuntimeMcpIoMutationPhases(db, session, toolName, fn, {
              afterRevalidate: journal,
            });
          },
          true,
        )
      : runTool(toolName, input, () => withRuntimeMcpIoMutationPhases(db, session, toolName, fn));

  registerChannelComposerTool(server, session, runMutationTool);

  const composed =
    hasManagerAuthority(session) && session.role === "coordinator"
      ? composeManagerCoordinatorTools(server, db, session)
      : null;
  if (hasManagerAuthority(session)) {
    registerManagerTools(composed?.manager ?? server, db, session, runTool, runMutationTool);
    registerManagerLoopTools(server, db, session, runTool, runPhasedMutationTool);
    registerManagerProjectConfigTools(server, db, session, runTool, runMutationTool);
    registerManagerModelTools(server, db, session, runTool, runMutationTool);
    // A client-MCP (PAT) manager talks to its user in the client itself; only
    // the runtime manager's chat renders unc questions.
    if (session.source === "runtime" && session.role !== "coordinator")
      registerAskUserTool(server, session, runMutationTool);
    registerManagerDocumentTools(
      server,
      db,
      session,
      runTool,
      runMutationTool,
      runRuntimeIoMutationTool,
    );
  }
  if (session.role === "coordinator") {
    registerChannelTools(server, db, session, runTool, runMutationTool);
    registerCoordinatorTools(
      composed?.coordinator ?? server,
      db,
      session,
      runTool,
      runMutationTool,
      runResultMutationTool,
      runPhasedMutationTool,
      coordinationClient === "workers",
    );
    if (mayRequestDocumentAccess(session)) {
      const coordinatorServer = composed?.coordinator ?? server;
      registerRequestDocumentAccessTool(coordinatorServer, session, runMutationTool);
      registerRequestChannelAttachmentTool(coordinatorServer, session, runPhasedMutationTool);
    }
  }

  composed?.register();

  // Validator-only tools. Registration is gated on
  // the role flag; the handler re-asserts it — same pattern as the goalie
  // tools in tools/coordinator.ts.
  if (session.isValidator) {
    registerValidatorTools(server, db, session, runTool, runMutationTool);
  }
  registerGoalieTools(server, session, runMutationTool, runRuntimeIoMutationTool);

  // Memory CRUD tools are surfaced to the manager's normal MCP connection and,
  // for coordinator/worker, ONLY when the request comes via the shell-native
  // `mem` CLI (tagged `x-unc-client: mem`). This keeps the memory tool schemas
  // out of coordinator/worker agent context while leaving `mem` fully working.
  const isMemClient = options.client === "mem";
  const memoryToolsVisible = session.memoryEnabled || session.memoryLinkedProjectAvailable;
  if (memoryToolsVisible && (hasManagerAuthority(session) || isMemClient)) {
    registerMemoryTools(
      server,
      db,
      session,
      runTool,
      agentMemoryReadLedger(session.agentId, loadedMemoryIds ?? new Set<string>()),
      options.saveReflected && agentSaveReflectionGate(options.saveReflected),
      isMemClient,
      runMutationTool,
      runMemoryMutationTool,
      runPhasedMutationTool,
    );
  } else if (hasManagerAuthority(session)) {
    registerMemoryKindsTool(server, db, session, runTool);
  }
  if (hasManagerAuthority(session) || isMemClient) {
    registerMemoryProjectsTool(server, db, session, runTool);
  }
  // `memory_changelog` is role-gated (manager, coordinator, validator) and client-independent:
  // the coordinator keeps interactive changelog access on its normal connection, and a
  // validator reads the diffs (deleted content included) of the memory changes it reviews.
  if (
    memoryToolsVisible &&
    (hasManagerAuthority(session) || session.role === "coordinator" || session.isValidator)
  ) {
    registerMemoryChangelogTool(server, db, session, runTool);
  }

  // Generic canonical reads are the one document-read interface for runtime
  // agents and client-MCP managers alike.
  registerReadTool(server, db, session, runTool);
  if (
    session.source === "runtime" &&
    presentation === "text" &&
    (session.uncoverMode === "read" || session.uncoverMode === "full")
  ) {
    registerUncoverTools(server, db, session, runTool);
  }
  // Wireframes are editable UI proposals; a validator reviews and proposes none.
  if (session.source === "runtime" && !session.isValidator) {
    registerWireframeTools(server, db, session, runTool, runRuntimeIoMutationTool);
  }
  if (coordinationClient === "todos") {
    registerTodoTools(server, db, session, runTool, runMutationTool, runPhasedMutationTool);
  }

  if (session.source === "runtime") {
    registerDevServerTools(server, db, session, runTool, runRuntimeIoMutationTool);
  }

  // Read-time conversation roster (coordinator AND workers). Never part of the
  // spawn prompt — see `engine/directory.ts` for the split.
  if (session.role === "worker")
    registerChannelTools(server, db, session, runTool, runMutationTool);

  // Document tools for ordinary tasks are surfaced ONLY when the request comes
  // via the shell-native `doc` CLI (tagged `x-unc-client: doc`), the same way
  // memory CRUD is gated on the `mem` CLI. This keeps the document tool schemas
  // out of coordinator/worker/validator context while leaving `doc` fully
  // working; `read` above stays registered for everyone. Managers register
  // their project-level read and update set above on their normal connection.
  if (!hasManagerAuthority(session) && options.documentClient === true) {
    registerDocumentReadTools(server, db, session, runTool);
    const [documentMutationPolicy] = await db
      .select({ resultRequirement: tasks.resultRequirement })
      .from(tasks)
      .where(eq(tasks.id, session.taskId))
      .limit(1);
    if (documentMutationPolicy?.resultRequirement === "required") {
      registerDocumentProposalTools(server, session, runMutationTool);
    } else if (session.isSlackTask === true) {
      registerDocumentHybridTools(
        server,
        db,
        session,
        runTool,
        runMutationTool,
        runRuntimeIoMutationTool,
      );
    } else if (session.taskDeliveryCode === "not_required") {
      registerDocumentWriteTools(
        server,
        db,
        session,
        runTool,
        runMutationTool,
        runRuntimeIoMutationTool,
      );
    }
  }
}
