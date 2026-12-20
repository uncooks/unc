import { connectionMatchesRoutingProvider } from "@/lib/integration-provider";
import type { inferRouterOutputs } from "@trpc/server";
import type { z } from "zod";
import type { AppRouter } from "@/server/trpc/router";
import type { EventAvailability } from "@/server/integrations/routing/registry";
import type { createLoopInput } from "@/server/trpc/routers/loop-input";
import type {
  AgentConfig,
  IntegrationCondition,
  PayloadSchema,
  LoopAfterClose,
  LoopChannelSpec,
  LoopRuntimeRouting,
} from "@/server/db/json-types";
import { DEFAULT_LOOP_MAX_REPEATS, LOOP_MAX_REPEATS_LIMIT } from "@/server/db/json-types";
import { isJsonObject, jsonValueSchema, type JsonObject, type JsonValue } from "@/lib/json-value";
import { normalizeBranchTemplate } from "@/lib/template-branch";
import {
  EVENT_ENVELOPE_SCHEMA,
  TASK_SNAPSHOT_SCHEMA,
  inferPayloadSchema,
  schemaAtPath,
  type TemplateSchemas,
} from "@/server/integrations/routing/template-language/schema";

export type CreateDefinition = Extract<z.infer<typeof createLoopInput>, { action: "create" }>;
export type FollowUpDefinition = Extract<z.infer<typeof createLoopInput>, { action: "follow_up" }>;
export type PublicLoop = inferRouterOutputs<AppRouter>["loop"]["get"];
export type TriggerCatalog = inferRouterOutputs<AppRouter>["loop"]["triggerCatalog"];
export type CatalogProvider = TriggerCatalog["providers"][number];
export type CatalogType = CatalogProvider["types"][number];
export type ConnectionOption = inferRouterOutputs<AppRouter>["loop"]["listConnections"][number];
export type FilterField = NonNullable<CatalogType["filterFields"]>[number];
export const DEFAULT_REPLY = "{event.actor.providerUserId}: {event.text}";
export const DEFAULT_SCHEDULE_REPLY = "Scheduled run {payload.nominalFireAt}";
export interface ConditionDraft {
  id: string;
  path: string;
  op: IntegrationCondition["op"];
  value: string;
  storedValue?: JsonValue;
  storedText?: string;
  storedOp?: IntegrationCondition["op"];
}
export interface LoopEditorState {
  action: "create" | "follow_up";
  name: string;
  provider: string;
  eventTypes: string[];
  subtype: string;
  filterJson: string;
  routingKey: string;
  authorityConfig: JsonObject;
  providerDrafts: Record<string, LoopProviderDraft>;
  authMode: "hmac_sha256" | "static_header";
  authHeaderName: string;
  timestampHeaderName: string;
  occurrenceKind: "header" | "template";
  occurrenceValue: string;
  sampleJson: string;
  conditions: ConditionDraft[];
  title: string;
  brief: string;
  content: string;
  dedupeKey: string;
  runAsUserId: string;
  workflowId: string;
  runtimeId: string;
  runtimeRouting: LoopRuntimeRouting;
  labelId: string | null;
  product: "code" | "other";
  workOn: "new_branch" | "trigger_pr_head";
  requirePlanApproval: boolean;
  validationEffort: "off" | "light" | "medium" | "full";
  runDevServer: boolean;
  coordinatorAgentOverride: AgentConfig | null;
  workerAgentOverrides: Record<string, AgentConfig>;
  baseBranch: string;
  /** `max`: repeats one task accepts; null = unlimited. */
  repeats: { enabled: boolean; message: string; max: number | null };
  replies: { enabled: boolean; message: string };
  afterClose: LoopAfterClose;
  channels: LoopChannelSpec[];
  ownerResolver: string;
  messages: Record<string, string>;
  channelReplies: string;
  attachAsChannel: boolean;
}
type LoopProviderDraft = Pick<
  LoopEditorState,
  | "eventTypes"
  | "subtype"
  | "filterJson"
  | "routingKey"
  | "authorityConfig"
  | "authMode"
  | "authHeaderName"
  | "timestampHeaderName"
  | "occurrenceKind"
  | "occurrenceValue"
  | "sampleJson"
  | "conditions"
  | "ownerResolver"
  | "messages"
  | "channelReplies"
  | "attachAsChannel"
>;
function providerDraft(state: LoopEditorState): LoopProviderDraft {
  return {
    eventTypes: state.eventTypes,
    subtype: state.subtype,
    filterJson: state.filterJson,
    routingKey: state.routingKey,
    authorityConfig: state.authorityConfig,
    authMode: state.authMode,
    authHeaderName: state.authHeaderName,
    timestampHeaderName: state.timestampHeaderName,
    occurrenceKind: state.occurrenceKind,
    occurrenceValue: state.occurrenceValue,
    sampleJson: state.sampleJson,
    conditions: state.conditions,
    ownerResolver: state.ownerResolver,
    messages: state.messages,
    channelReplies: state.channelReplies,
    attachAsChannel: state.attachAsChannel,
  };
}
export function newLoopEditorState(
  action: LoopEditorState["action"],
  userId = "",
): LoopEditorState {
  return {
    action,
    name: "",
    provider: "",
    eventTypes: [],
    subtype: "",
    filterJson: "{}",
    routingKey: "",
    authorityConfig: {},
    providerDrafts: {},
    authMode: "hmac_sha256",
    authHeaderName: "x-unc-signature",
    timestampHeaderName: "",
    occurrenceKind: "header",
    occurrenceValue: "",
    sampleJson: "",
    conditions: [],
    title: "",
    brief: "",
    content: "",
    dedupeKey: "",
    runAsUserId: userId,
    workflowId: "",
    runtimeId: "",
    runtimeRouting: "runtime",
    labelId: null,
    product: "code",
    workOn: "new_branch",
    requirePlanApproval: false,
    validationEffort: "off",
    runDevServer: false,
    coordinatorAgentOverride: null,
    workerAgentOverrides: {},
    baseBranch: "",
    repeats: { enabled: false, message: DEFAULT_REPLY, max: DEFAULT_LOOP_MAX_REPEATS },
    replies: { enabled: false, message: DEFAULT_REPLY },
    afterClose: { mode: action === "create" ? "stop" : "reopen", ttlDays: 7 },
    channels: [],
    ownerResolver: "",
    messages: {},
    channelReplies: DEFAULT_REPLY,
    attachAsChannel: false,
  };
}
function json(text: string, label: string): JsonValue {
  try {
    return jsonValueSchema.parse(JSON.parse(text));
  } catch {
    throw new Error(`${label} must be valid JSON`);
  }
}
export function conditionPath(source: string): string {
  const path = source.trim();
  return /^\{[^{}]+\}$/.test(path) ? path.slice(1, -1) : path;
}
/** Operators a condition offers for its path type; the first is the default. */
export function conditionOpsForType(
  type: PayloadSchema["type"] | undefined,
): IntegrationCondition["op"][] {
  switch (type) {
    case "string":
      return ["eq", "neq", "contains", "startsWith", "matches", "exists", "in"];
    case "number":
      return ["eq", "neq", "exists", "in"];
    case "boolean":
      return ["eq", "neq", "exists"];
    case "array":
      return ["contains", "exists"];
    default:
      return ["exists"];
  }
}
export function parseAdvancedFilter(text: string): JsonValue {
  return json(text, "Advanced filter");
}
function conditionValue(row: ConditionDraft, schemas: TemplateSchemas): JsonValue {
  if (row.storedValue !== undefined && row.storedText === row.value && row.storedOp === row.op)
    return row.storedValue;
  if (row.op === "exists") return row.value !== "false";
  const schema = schemaAtPath(row.path, schemas);
  const itemType = schema?.type === "array" ? schema.items?.type : schema?.type;
  if (row.op !== "in" && itemType === "string") return row.value;
  if (row.op === "in") {
    const storedItem = Array.isArray(row.storedValue) ? row.storedValue[0] : undefined;
    const scalarType = schema?.type ?? (storedItem === null ? "null" : typeof storedItem);
    return row.value.split(",").map((part) => {
      const value = part.trim();
      if (scalarType === "string") return value;
      if (scalarType === "number" && value && Number.isFinite(Number(value))) return Number(value);
      if (scalarType === "boolean" && (value === "true" || value === "false"))
        return value === "true";
      if (scalarType === "null" && value === "null") return null;
      throw new Error(`Condition ${row.path}: each in value must be ${scalarType}`);
    });
  }
  try {
    return jsonValueSchema.parse(JSON.parse(row.value));
  } catch {
    return row.value;
  }
}
export function selectedCatalogTypes(
  state: Pick<LoopEditorState, "provider" | "eventTypes">,
  catalog: TriggerCatalog,
): CatalogType[] {
  const types = catalog.providers.find((p) => p.id === state.provider)?.types ?? [];
  return state.eventTypes.flatMap((key) => types.find((type) => type.type === key) ?? []);
}
export function commonOwnerResolvers(types: CatalogType[]) {
  return (types[0]?.ownerResolvers ?? []).filter((resolver) =>
    types.every((type) => type.ownerResolvers.some((r) => r.key === resolver.key)),
  );
}
export function scheduleDraft(state: Pick<LoopEditorState, "authorityConfig">) {
  const config = state.authorityConfig;
  return {
    cron: typeof config.cron === "string" ? config.cron : "",
    timezone: typeof config.timezone === "string" ? config.timezone : "",
    overlapPolicy:
      config.overlapPolicy === "parallel" || config.overlapPolicy === "follow_up"
        ? config.overlapPolicy
        : ("skip" as const),
  };
}
/** Draft identity for unsaved-edit checks; a NaN Repeats max (incomplete text) stays distinct from null. */
export function loopDraftKey(state: LoopEditorState): string {
  return JSON.stringify(state, (_key: string, value: object | string | number | boolean | null) =>
    typeof value === "number" && Number.isNaN(value) ? "NaN" : value,
  );
}
export const MAX_REPEATS_ERROR = `Max repeats must be a whole number from 1 to ${String(LOOP_MAX_REPEATS_LIMIT)}, or empty for unlimited`;
export function scheduleOverlapError(state: LoopEditorState): string | null {
  if (state.provider !== "schedule") return null;
  const { overlapPolicy } = scheduleDraft(state);
  if (overlapPolicy === "follow_up") {
    if (!state.dedupeKey.trim()) return "Follow-up overlap requires a dedupe key";
    if (!state.repeats.enabled || !state.repeats.message.trim())
      return "Follow-up overlap requires Repeats on with a message. Enable Repeats or change overlap.";
  } else if (state.dedupeKey.trim()) return "Parallel and skip overlap refuse a dedupe key";
  return null;
}
export function withScheduleOverlap(
  state: LoopEditorState,
  overlapPolicy: "parallel" | "skip" | "follow_up",
): LoopEditorState {
  return {
    ...state,
    authorityConfig: { ...state.authorityConfig, overlapPolicy },
    repeats: {
      ...state.repeats,
      enabled: overlapPolicy === "follow_up" ? true : state.repeats.enabled,
    },
  };
}
function browserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
export function selectLoopProvider(
  state: LoopEditorState,
  provider: CatalogProvider,
): LoopEditorState {
  const type = provider.types.find((t) => state.action === "create" || t.followUpSupported);
  const drafts = {
    ...state.providerDrafts,
    ...(state.provider ? { [state.provider]: providerDraft(state) } : {}),
  };
  const incoming = drafts[provider.id] ?? {
    ...providerDraft(newLoopEditorState(state.action)),
    eventTypes: type ? [type.type] : [],
    authorityConfig:
      provider.id === "schedule"
        ? { cron: "0 9 * * *", timezone: browserTimezone(), overlapPolicy: "skip" }
        : {},
    ownerResolver: type?.ownerResolvers[0]?.key ?? "",
    messages: type ? { [type.type]: DEFAULT_REPLY } : {},
  };
  const eventTypes = incoming.eventTypes.filter((key) =>
    provider.types.some(
      (t) => t.type === key && (state.action === "create" || t.followUpSupported),
    ),
  );
  if (!eventTypes.length && type) eventTypes.push(type.type);
  return {
    ...state,
    ...incoming,
    providerDrafts: drafts,
    provider: provider.id,
    eventTypes,
    repeats: {
      ...state.repeats,
      message:
        provider.id === "schedule" && state.repeats.message === DEFAULT_REPLY
          ? DEFAULT_SCHEDULE_REPLY
          : state.provider === "schedule" &&
              provider.id !== "schedule" &&
              state.repeats.message === DEFAULT_SCHEDULE_REPLY
            ? DEFAULT_REPLY
            : state.repeats.message,
    },
    ownerResolver: incoming.ownerResolver
      ? incoming.ownerResolver
      : (type?.ownerResolvers[0]?.key ?? ""),
    messages: Object.fromEntries(
      eventTypes.map((key) => [key, incoming.messages[key] ?? DEFAULT_REPLY]),
    ),
  };
}
export function withLoopEventTypes(
  state: LoopEditorState,
  eventTypes: string[],
  catalog: TriggerCatalog,
): LoopEditorState {
  const next = {
    ...state,
    eventTypes,
    messages: Object.fromEntries(
      eventTypes.map((key) => [key, state.messages[key] ?? DEFAULT_REPLY]),
    ),
  };
  const resolvers = commonOwnerResolvers(selectedCatalogTypes(next, catalog));
  return {
    ...next,
    ownerResolver: resolvers.some((r) => r.key === state.ownerResolver)
      ? state.ownerResolver
      : (resolvers[0]?.key ?? ""),
  };
}
/** One credential can serve several attached repositories. Keep the picker identity local. */
export function connectionOptionValue(option: ConnectionOption): string {
  const repository = isJsonObject(option.authorityConfig)
    ? option.authorityConfig.repository
    : undefined;
  return repository !== undefined &&
    isJsonObject(repository) &&
    typeof repository.host === "string" &&
    typeof repository.id === "string"
    ? JSON.stringify([option.key, repository.host, repository.id])
    : option.key;
}

function selectedConnection(config: JsonObject, options: ConnectionOption[]) {
  return options.find((option) => stableJson(option.authorityConfig) === stableJson(config));
}

export function connectionOptionKey(config: JsonObject, options: ConnectionOption[]): string {
  const option = selectedConnection(config, options);
  return option ? connectionOptionValue(option) : "";
}
/** Availability is connection-specific and never changes an existing loop selection. */
export function loopEventAvailability(
  type: Pick<CatalogType, "type" | "hasConnections">,
  config: JsonObject,
  options: ConnectionOption[],
): EventAvailability | null {
  if (!type.hasConnections) return null;
  const connection = selectedConnection(config, options);
  return (
    connection?.eventAvailability[type.type] ?? {
      state: "unknown",
      reasonCode: connection ? "availability_unknown" : "connection_unselected",
      message: connection
        ? "Event availability is not known"
        : "Choose a connection to check event availability",
      checkedAt: null,
    }
  );
}
export function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isJsonObject(value))
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function filterFieldValue(filter: JsonValue, key: string): JsonValue | undefined {
  let value: JsonValue | undefined = filter;
  for (const part of key.split("."))
    value =
      value !== undefined && isJsonObject(value) && Object.hasOwn(value, part)
        ? value[part]
        : undefined;
  return value;
}
export function clearFilterField(
  state: LoopEditorState,
  key: string,
  routingKey = false,
): LoopEditorState {
  const filter = parseAdvancedFilter(state.filterJson);
  const parts = key.split(".");
  if (parts.some((part) => !part || ["__proto__", "constructor", "prototype"].includes(part)))
    throw new Error("Invalid filter field path");
  function remove(node: JsonValue, index: number): JsonObject {
    if (!isJsonObject(node)) return {};
    const part = parts[index];
    if (!part) throw new Error("Invalid filter field path");
    const next = Object.fromEntries(Object.entries(node).filter(([key]) => key !== part));
    if (index < parts.length - 1 && Object.hasOwn(node, part)) {
      const child = remove(node[part] ?? {}, index + 1);
      if (Object.keys(child).length) next[part] = child;
    }
    return next;
  }
  return {
    ...state,
    filterJson: JSON.stringify(remove(filter, 0), null, 2),
    ...(routingKey ? { routingKey: "" } : {}),
  };
}
export function withFilterField(
  state: LoopEditorState,
  field: FilterField,
  value: JsonValue,
): LoopEditorState {
  if (value === "" || (Array.isArray(value) && !value.length))
    return clearFilterField(state, field.key, field.routingKey);
  const filter = parseAdvancedFilter(state.filterJson);
  const parts = field.key.split(".");
  if (parts.some((part) => !part || ["__proto__", "constructor", "prototype"].includes(part)))
    throw new Error("Invalid filter field path");
  function set(node: JsonValue, index: number): JsonObject {
    const key = parts[index];
    if (!key) throw new Error("Invalid filter field path");
    return {
      ...(isJsonObject(node) ? node : {}),
      [key]:
        index === parts.length - 1
          ? value
          : set(isJsonObject(node) ? (node[key] ?? {}) : {}, index + 1),
    };
  }
  return {
    ...state,
    filterJson: JSON.stringify(set(filter, 0), null, 2),
    ...(field.routingKey ? { routingKey: typeof value === "string" ? value : "" } : {}),
  };
}
function mergeTemplateSchemas(left: PayloadSchema, right: PayloadSchema): PayloadSchema {
  if (left.type !== right.type) return left;
  if (left.type === "object") {
    const keys = [
      ...new Set([...Object.keys(left.properties ?? {}), ...Object.keys(right.properties ?? {})]),
    ];
    const properties = Object.fromEntries(
      keys.map((key): [string, PayloadSchema] => {
        const a =
          left.properties && Object.hasOwn(left.properties, key) ? left.properties[key] : undefined;
        const b =
          right.properties && Object.hasOwn(right.properties, key)
            ? right.properties[key]
            : undefined;
        return [key, a && b ? mergeTemplateSchemas(a, b) : (a ?? b ?? { type: "null" })];
      }),
    );
    return { ...left, properties };
  }
  if (left.type === "array" && left.items && right.items)
    return { type: "array", items: mergeTemplateSchemas(left.items, right.items) };
  return left;
}
export function templateEventSchema(
  types: CatalogType[],
  saved: Record<string, PayloadSchema> = {},
): PayloadSchema {
  const schemas = types.map((type) => saved[type.type] ?? type.eventEnvelopeSchema);
  return schemas.reduce(mergeTemplateSchemas, schemas[0] ?? EVENT_ENVELOPE_SCHEMA);
}
/** Suggestions are a union; the server validates each field against every selected type. */
export function templatePayloadSchema(
  state: LoopEditorState,
  types: CatalogType[],
  saved: Record<string, PayloadSchema> = {},
): PayloadSchema {
  if (types.some((type) => type.requiresSamplePayload) && state.sampleJson.trim()) {
    try {
      return inferPayloadSchema(json(state.sampleJson, "Sample payload"));
    } catch {
      /* Keep editing an incomplete sample. */
    }
  }
  const schemas = types.flatMap((type) => type.catalogPayloadSchema ?? saved[type.type] ?? []);
  return schemas.reduce(mergeTemplateSchemas, schemas[0] ?? { type: "object" });
}
export function loopRequiredFieldErrors(state: LoopEditorState, machineAuthenticated = false) {
  const errors: Partial<Record<"runAsUserId" | "workflowId" | "runtimeId", string>> = {};
  if ((state.action === "create" || machineAuthenticated) && !state.runAsUserId)
    errors.runAsUserId = "Choose a Run as member";
  if (state.action === "create" && !state.workflowId) errors.workflowId = "Choose a workflow";
  if (state.action === "create" && state.runtimeRouting === "runtime" && !state.runtimeId)
    errors.runtimeId = "Choose a runtime";
  return errors;
}

/**
 * A create loop's plan approval depends on whether its workflow is a collab,
 * so Save waits for the workflow list; a follow-up loop has no workflow.
 */
export function loopSaveWorkflowsError(
  state: Pick<LoopEditorState, "action">,
  workflowsLoaded: boolean,
): string | null {
  return state.action !== "follow_up" && !workflowsLoaded ? "Workflows are still loading" : null;
}

export function loopDefinitionFromState(
  projectId: string,
  state: LoopEditorState,
  catalog: TriggerCatalog,
  /** The loop's workflow is a collab: plan approval applies to either product. */
  options: { collabWorkflow?: boolean } = {},
): CreateDefinition | FollowUpDefinition {
  const types = selectedCatalogTypes(state, catalog);
  const overlapError = scheduleOverlapError(state);
  if (overlapError) throw new Error(overlapError);
  if (!state.name.trim()) throw new Error("Name is required");
  if (!state.eventTypes.length || types.length !== state.eventTypes.length)
    throw new Error("Choose an event");
  if (state.eventTypes.length > 1) throw new Error("A loop fires on exactly one event");
  const requiresSamplePayload = types.some((type) => type.requiresSamplePayload);
  const samplePayload =
    requiresSamplePayload && state.sampleJson.trim()
      ? json(state.sampleJson, "Sample payload")
      : undefined;
  if (requiresSamplePayload && samplePayload === undefined)
    throw new Error("Sample payload is required");
  const authorityConfig: JsonObject =
    types[0]?.authorityKind === "webhook_subscription"
      ? {
          authMode: state.authMode,
          authHeaderName: state.authHeaderName.trim(),
          ...(state.authMode === "hmac_sha256" && state.timestampHeaderName.trim()
            ? { timestampHeaderName: state.timestampHeaderName.trim() }
            : {}),
          ...(state.occurrenceValue.trim()
            ? {
                occurrenceIdSource: {
                  kind: state.occurrenceKind,
                  value: state.occurrenceValue.trim(),
                },
              }
            : {}),
        }
      : state.authorityConfig;
  if (types.some((t) => t.hasConnections) && !Object.keys(authorityConfig).length)
    throw new Error("Choose a connection");
  const trigger = {
    provider: state.provider,
    eventTypes: state.eventTypes,
    ...(state.subtype ? { subtype: state.subtype } : {}),
    filter: parseAdvancedFilter(state.filterJson),
    ...(state.routingKey.trim() ? { routingKey: state.routingKey.trim() } : {}),
    conditions: state.conditions.map((draft) => {
      const row = { ...draft, path: conditionPath(draft.path) };
      const schemas = {
        event: templateEventSchema(types),
        payload: templatePayloadSchema(state, types),
        ...(state.action === "follow_up" ? { task: TASK_SNAPSHOT_SCHEMA } : {}),
      };
      if (/^task(?:[.\[]|$)/.test(row.path) && !schemaAtPath(row.path, schemas))
        throw new Error(`Condition ${row.path}: destination field is unavailable here`);
      return {
        path: row.path,
        op: row.op,
        value: conditionValue(row, schemas),
      };
    }),
    authorityConfig,
    ...(samplePayload !== undefined ? { samplePayload } : {}),
  };
  const common = { projectId, name: state.name.trim(), trigger };
  if (state.action === "follow_up") {
    if (types.some((t) => !t.followUpSupported))
      throw new Error("Selected event does not support follow-up");
    if (!commonOwnerResolvers(types).some((resolver) => resolver.key === state.ownerResolver))
      throw new Error("Choose a supported owning-task resolver");
    if (types.some((type) => type.machineAuthenticated) && !state.runAsUserId)
      throw new Error("Machine follow-up loops require a Run-as user");
    return {
      ...common,
      action: "follow_up",
      ...(state.runAsUserId ? { runAsUserId: state.runAsUserId } : {}),
      config: {
        ownerResolver: state.ownerResolver,
        messages: Object.fromEntries(
          state.eventTypes.map((key) => [key, state.messages[key] ?? ""]),
        ),
        channelReplies: state.channelReplies,
        attachAsChannel: state.attachAsChannel,
        afterClose: state.afterClose,
      },
    };
  }
  if (!state.title.trim()) throw new Error("Title is required");
  const requiredError = Object.values(loopRequiredFieldErrors(state))[0];
  if (requiredError) throw new Error(requiredError);
  const repeatsEnabled = !!state.dedupeKey.trim() && state.repeats.enabled;
  const validMax =
    state.repeats.max === null ||
    (Number.isInteger(state.repeats.max) &&
      state.repeats.max >= 1 &&
      state.repeats.max <= LOOP_MAX_REPEATS_LIMIT);
  if (repeatsEnabled && !validMax) throw new Error(MAX_REPEATS_ERROR);
  const branch = normalizeBranchTemplate(
    state.product === "code" ? state.baseBranch.trim() || null : null,
  );
  if (!branch.ok) throw new Error("Invalid base branch");
  return {
    ...common,
    action: "create",
    runAsUserId: state.runAsUserId,
    workflowId: state.workflowId,
    runtimeId: state.runtimeRouting === "runtime" ? state.runtimeId : null,
    runtimeRouting: state.runtimeRouting,
    labelId: state.labelId,
    config: {
      title: state.title,
      brief: state.brief,
      content: state.content,
      product: state.product,
      requirePlanApproval:
        (state.product === "code" || options.collabWorkflow === true) && state.requirePlanApproval,
      validationEffort: state.validationEffort,
      runDevServer: state.product === "code" && state.runDevServer,
      coordinatorAgentOverride: state.coordinatorAgentOverride,
      workerAgentOverrides: state.workerAgentOverrides,
      baseBranch: branch.value,
      workOn: state.product === "code" ? state.workOn : "new_branch",
      dedupeKeyTemplate: state.dedupeKey || null,
      followups: {
        repeats: {
          ...state.repeats,
          enabled: repeatsEnabled,
          // A hidden invalid max on disabled Repeats uses the default.
          max: validMax ? state.repeats.max : DEFAULT_LOOP_MAX_REPEATS,
        },
        replies: state.replies,
      },
      afterClose: state.afterClose,
      channels: state.channels,
    },
  };
}
export function loopStateFromPublic(
  loop: Pick<PublicLoop, "name" | "action" | "subscription" | "revision">,
): LoopEditorState {
  const state = newLoopEditorState(loop.action);
  const sub = loop.subscription;
  const revision = loop.revision;
  const config = revision?.config;
  const authority = sub?.authorityConfig;
  const shared = {
    ...state,
    name: loop.name,
    runAsUserId: revision?.runAsUserId ?? "",
    provider: sub?.provider ?? "",
    eventTypes: sub?.eventTypes ?? [],
    subtype: sub?.subtype ?? "",
    filterJson: JSON.stringify(sub?.filter ?? {}, null, 2),
    routingKey: sub?.routingKey ?? "",
    authorityConfig: authority && isJsonObject(authority) ? authority : {},
    sampleJson:
      sub?.samplePayload === null || sub?.samplePayload === undefined
        ? ""
        : JSON.stringify(sub.samplePayload, null, 2),
    conditions: (sub?.conditions ?? []).map((condition, index) => ({
      id: String(index),
      path: condition.path,
      op: condition.op,
      storedValue: condition.value,
      storedOp: condition.op,
      storedText:
        condition.op === "in" && Array.isArray(condition.value)
          ? condition.value
              .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
              .join(", ")
          : typeof condition.value === "string"
            ? condition.value
            : JSON.stringify(condition.value),
      value:
        condition.op === "in" && Array.isArray(condition.value)
          ? condition.value
              .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
              .join(", ")
          : typeof condition.value === "string"
            ? condition.value
            : JSON.stringify(condition.value),
    })),
  };
  if (authority && isJsonObject(authority)) {
    shared.authMode = authority.authMode === "static_header" ? "static_header" : "hmac_sha256";
    if (typeof authority.authHeaderName === "string")
      shared.authHeaderName = authority.authHeaderName;
    if (typeof authority.timestampHeaderName === "string")
      shared.timestampHeaderName = authority.timestampHeaderName;
    if (authority.occurrenceIdSource && isJsonObject(authority.occurrenceIdSource)) {
      shared.occurrenceKind =
        authority.occurrenceIdSource.kind === "template" ? "template" : "header";
      shared.occurrenceValue =
        typeof authority.occurrenceIdSource.value === "string"
          ? authority.occurrenceIdSource.value
          : "";
    }
  }
  if (config?.action === "follow_up")
    return {
      ...shared,
      ownerResolver: config.ownerResolver,
      messages: config.messages,
      channelReplies: config.channelReplies,
      attachAsChannel: config.attachAsChannel,
      afterClose: config.afterClose,
    };
  if (config?.action === "create" && revision)
    return {
      ...shared,
      title: config.title,
      brief: config.brief,
      content: config.content,
      dedupeKey: config.dedupeKeyTemplate ?? "",
      workflowId: revision.workflowId ?? "",
      runtimeId: revision.runtimeId ?? "",
      runtimeRouting: revision.runtimeRouting,
      labelId: revision.labelId,
      product: config.product,
      workOn: config.workOn,
      requirePlanApproval: config.requirePlanApproval,
      validationEffort: config.validationEffort,
      runDevServer: config.runDevServer,
      coordinatorAgentOverride: config.coordinatorAgentOverride,
      workerAgentOverrides: config.workerAgentOverrides,
      baseBranch: config.baseBranch ?? "",
      repeats: config.followups.repeats,
      replies: config.followups.replies,
      afterClose: config.afterClose,
      channels: config.channels,
    };
  return shared;
}

export function loopConnectionOptions(
  provider: string,
  options: ConnectionOption[],
): ConnectionOption[] {
  return options.filter((option) => connectionMatchesRoutingProvider(provider, option.provider));
}

/** Model-picker reference: the fixed runtime or the viewer's Dedicated runtime. */
export function loopRuntime<
  T extends { id: string; kind: "dedicated" | "shared"; socketConnected: boolean },
>(state: Pick<LoopEditorState, "runtimeId" | "runtimeRouting">, runtimes: T[]): T | undefined {
  if (state.runtimeRouting === "runtime")
    return runtimes.find((runtime) => runtime.id === state.runtimeId);
  const dedicated = runtimes.filter((runtime) => runtime.kind === "dedicated");
  return dedicated.find((runtime) => runtime.socketConnected) ?? dedicated[0];
}

/** The loop editor's Validate row copy: what a run's passes review. */
export function loopValidationDescription(input: {
  product: LoopEditorState["product"];
  resultOnly: boolean;
}): string {
  const review = input.product === "code" ? "a code review" : "a Result review";
  return input.resultOnly
    ? `Runs ${review} before each Result is ready.`
    : `Runs plan validation before the run and ${review} before it is ready.`;
}

export function loopRuntimeRoutingHelp(routing: LoopRuntimeRouting): string {
  return routing === "runtime"
    ? "Runs on the selected runtime."
    : "Runs on the triggering person's Dedicated runtime; refused when they have no eligible one.";
}
