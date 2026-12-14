import { resolveEligibleRoutingRuntime } from "@/server/engine/runtime-resolution";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { formatUserWire, parseUserWire } from "@/lib/wire-names";
import type { AppDb } from "@/server/db/client";
import {
  projectSubscriptions,
  projectLoopRevisions,
  projectLoops,
  runtimes,
  roles,
  taskLabels,
  users,
  workflows,
} from "@/server/db/schema";
import type { WorkerAgentOverrides } from "@/server/db/json-types";
import { McpToolError } from "@/server/engine/delivery";
import { resolveUserTargetForTask } from "@/server/engine/todo-create";
import {
  getAuthorityKind,
  listIntegrationProviders,
  loopEventTypes,
} from "@/server/integrations/routing/registry";
import { agentConfigSchema } from "@/server/runtime/protocol";
import { createLoopInput, publishLoopInput } from "@/server/trpc/routers/loop-input";
import type { ResolvedMcpSession } from "./session";

const runAsCreate = z
  .string()
  .min(1)
  .optional()
  .describe(
    "User handle (user_<name>) the created tasks run as; defaults to the session user. Must be a member of the project's account.",
  );

/**
 * The manager-facing loop definition: names instead of internal ids. Built on
 * first use: the spawn path imports this module from inside the router import cycle,
 * where `createLoopInput` is not initialised yet at module load.
 */
function buildManagerLoopDefinitionSchema() {
  const [createVariant, followUpVariant] = createLoopInput.options;
  return z.discriminatedUnion("action", [
    createVariant
      .omit({
        projectId: true,
        runAsUserId: true,
        workflowId: true,
        runtimeId: true,
        labelId: true,
      })
      .extend({
        runAs: runAsCreate,
        workflow: z
          .string()
          .min(1)
          .describe(
            "Workflow name from list_workflows; regular or collab workflows only, not goal.",
          ),
        runtime: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Runtime name from list_loop_options. Required for runtime routing; omitted for initiator routing.",
          ),
        label: z
          .string()
          .min(1)
          .nullable()
          .optional()
          .describe("Label name from list_loop_options applied to created tasks."),
        config: createVariant.shape.config.extend({
          workerAgentOverrides: z
            .record(z.string().min(1), agentConfigSchema)
            .default({})
            .describe(
              "Per-worker model overrides keyed by the worker role names the chosen workflow lists in list_workflows.",
            ),
        }),
      })
      .superRefine((definition, ctx) => {
        if (definition.runtimeRouting === "runtime" && !definition.runtime)
          ctx.addIssue({ code: "custom", path: ["runtime"], message: "Choose a runtime" });
        if (definition.runtimeRouting === "initiator" && definition.runtime !== undefined)
          ctx.addIssue({
            code: "custom",
            path: ["runtime"],
            message: "Omit runtime when using initiator routing",
          });
      }),
    followUpVariant.omit({ projectId: true, runAsUserId: true }).extend({
      runAs: z
        .string()
        .min(1)
        .nullable()
        .optional()
        .describe(
          "User handle (user_<name>) follow-up messages are attributed to; required for machine-authenticated events.",
        ),
    }),
  ]);
}
let definitionSchema: ReturnType<typeof buildManagerLoopDefinitionSchema> | undefined;
export function managerLoopDefinitionSchema() {
  definitionSchema ??= buildManagerLoopDefinitionSchema();
  return definitionSchema;
}
export type ManagerLoopDefinition = z.output<ReturnType<typeof buildManagerLoopDefinitionSchema>>;
export const MANAGER_LOOP_DEFINITION_MAX = 262_144;

/** A JSON Schema document as plain JSON data. */
export type JsonSchemaNode = JsonObject;

/** Plain-JSON copy of a structured value (schemas, stored JSON columns). */
export function jsonCopy(value: object): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function withoutKeys(value: JsonObject, keys: readonly string[]): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

function authorityConfigJsonSchema(kind: string): JsonSchemaNode {
  const schema = z.toJSONSchema(getAuthorityKind(kind).configSchema, {
    io: "input",
    unrepresentable: "any",
  });
  return withoutKeys(jsonCopy(schema), ["$schema"]);
}

/** Loop authority kinds with the event types that use them, per provider. */
export function loopTriggerKinds(): {
  provider: string;
  authorityKind: string;
  eventTypes: string[];
}[] {
  const kinds: { provider: string; authorityKind: string; eventTypes: string[] }[] = [];
  for (const provider of listIntegrationProviders()) {
    for (const type of loopEventTypes(provider.id)) {
      const entry = kinds.find(
        (kind) => kind.provider === provider.id && kind.authorityKind === type.authorityKind,
      );
      if (entry) entry.eventTypes.push(type.type);
      else
        kinds.push({
          provider: provider.id,
          authorityKind: type.authorityKind,
          eventTypes: [type.type],
        });
    }
  }
  return kinds;
}

/** JSON Schema of an authority kind's trigger config, input mode (defaults stay optional). */
export function loopAuthorityConfigSchema(kind: string): JsonSchemaNode {
  return authorityConfigJsonSchema(kind);
}

function typedTriggerVariants(base: JsonSchemaNode): JsonSchemaNode[] {
  const properties = base.properties as Record<string, JsonSchemaNode>;
  return loopTriggerKinds().map(({ provider, authorityKind, eventTypes }) => ({
    ...base,
    description: `${provider} trigger (${authorityKind})`,
    properties: {
      ...properties,
      provider: { type: "string", const: provider },
      eventTypes: {
        ...properties.eventTypes,
        items: { type: "string", enum: eventTypes },
      },
      authorityConfig: {
        ...authorityConfigJsonSchema(authorityKind),
        ...(properties.authorityConfig?.description
          ? { description: properties.authorityConfig.description }
          : {}),
      },
    },
  }));
}

/** JSON Schema written to the manager's agent dir; trigger is typed per authority kind. */
export function managerLoopJsonSchema(): JsonSchemaNode {
  const schema = jsonCopy(
    z.toJSONSchema(managerLoopDefinitionSchema(), { io: "input", unrepresentable: "any" }),
  );
  const variants = (schema.oneOf ?? schema.anyOf) as JsonSchemaNode[] | undefined;
  if (!variants) throw new Error("loop definition schema must be a union");
  for (const variant of variants) {
    const properties = variant.properties as Record<string, JsonSchemaNode>;
    const trigger = properties.trigger;
    if (!trigger) throw new Error("loop definition variant lacks a trigger");
    properties.trigger = { anyOf: typedTriggerVariants(trigger) };
  }
  return schema;
}

let schemaFileContent: string | undefined;

/** The manager's `<project>/loop/schema.json`; the registry is static, so the text is built once. */
export function loopAgentSchemaFile(projectSlug: string): { path: string; content: string } {
  schemaFileContent ??= JSON.stringify(managerLoopJsonSchema(), null, 2);
  return { path: `${projectSlug}/loop/schema.json`, content: schemaFileContent };
}

/** Decode the JSON text wire field, then validate the manager definition. */
export function parseManagerLoopDefinition(text: string): ManagerLoopDefinition {
  let raw: JsonValue;
  try {
    raw = JSON.parse(text) as JsonValue;
  } catch (error) {
    throw new McpToolError(
      `definition: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = managerLoopDefinitionSchema().safeParse(raw);
  if (!parsed.success) throw new McpToolError(formatZodIssues(parsed.error.issues));
  return parsed.data;
}

export function formatZodIssues(issues: readonly z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "definition"}: ${issue.message}`)
    .join("\n");
}

async function resolveWorkflow(db: AppDb, projectId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: workflows.id })
    .from(workflows)
    .where(
      and(
        eq(workflows.projectId, projectId),
        eq(workflows.name, name),
        isNull(workflows.deletedAt),
      ),
    )
    .limit(1);
  if (!row) throw new McpToolError(`workflow "${name}" not active in project`);
  return row.id;
}

async function resolveLabel(db: AppDb, projectId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: taskLabels.id })
    .from(taskLabels)
    .where(and(eq(taskLabels.projectId, projectId), eq(taskLabels.name, name)))
    .limit(1);
  if (!row) throw new McpToolError(`label "${name}" not found in project`);
  return row.id;
}

async function resolveRunAs(
  db: AppDb,
  session: ResolvedMcpSession,
  handle: string,
): Promise<string> {
  const name = parseUserWire(handle);
  if (!name)
    throw new McpToolError(`runAs must be a user handle like user_<name>, got "${handle}"`);
  const user = await resolveUserTargetForTask(db, {
    accountId: session.accountId,
    taskId: session.taskId,
    handle: name,
    duplicates: "refuse",
  });
  return user.id;
}

async function resolveWorkerOverrides(
  db: AppDb,
  projectId: string,
  overrides: WorkerAgentOverrides,
): Promise<WorkerAgentOverrides> {
  const names = Object.keys(overrides);
  if (names.length === 0) return {};
  const rows = await db
    .select({ id: roles.id, name: roles.name })
    .from(roles)
    .where(
      and(eq(roles.projectId, projectId), inArray(roles.name, names), isNull(roles.deletedAt)),
    );
  const resolved: Record<string, (typeof overrides)[string]> = {};
  for (const [name, config] of Object.entries(overrides)) {
    const role = rows.find((row) => row.name === name);
    if (!role) throw new McpToolError(`role "${name}" not active in project`);
    resolved[role.id] = config;
  }
  return resolved;
}

function sessionUserId(session: ResolvedMcpSession): string {
  if (!session.userId) throw new McpToolError("session has no user");
  return session.userId;
}

/** Resolve names to ids, producing the router's loop definition (without project/loop id). */
export async function resolveLoopRefs(
  db: AppDb,
  session: ResolvedMcpSession,
  definition: ManagerLoopDefinition,
): Promise<
  | Omit<z.input<(typeof publishLoopInput.options)[0]>, "loopId">
  | Omit<z.input<(typeof publishLoopInput.options)[1]>, "loopId">
> {
  if (definition.action === "follow_up") {
    const { runAs, ...rest } = definition;
    return {
      ...rest,
      ...(runAs ? { runAsUserId: await resolveRunAs(db, session, runAs) } : {}),
    };
  }
  const { runAs, workflow, runtime, label, ...rest } = definition;
  return {
    ...rest,
    runAsUserId: runAs ? await resolveRunAs(db, session, runAs) : sessionUserId(session),
    workflowId: await resolveWorkflow(db, session.projectId, workflow),
    runtimeId:
      definition.runtimeRouting === "runtime" && runtime
        ? await resolveEligibleRoutingRuntime(
            db,
            { accountId: session.accountId, userId: session.userId ?? null },
            runtime,
          )
        : null,
    labelId: label ? await resolveLabel(db, session.projectId, label) : null,
    config: {
      ...rest.config,
      workerAgentOverrides: await resolveWorkerOverrides(
        db,
        session.projectId,
        rest.config.workerAgentOverrides,
      ),
    },
  };
}

async function nameById<T extends { id: string; name: string }>(
  rows: Promise<T[]>,
  id: string | null,
): Promise<string | null> {
  if (!id) return null;
  return (await rows).find((row) => row.id === id)?.name ?? null;
}

export interface LoopRows {
  head: typeof projectLoops.$inferSelect;
  subscription: typeof projectSubscriptions.$inferSelect;
  revision: typeof projectLoopRevisions.$inferSelect;
}

/** Render a stored revision back into the manager definition (ids → names, redacted config). */
export async function renderManagerDefinition(
  db: AppDb,
  { head, subscription, revision }: LoopRows,
): Promise<JsonObject> {
  const redacted = getAuthorityKind(subscription.authorityKind).redactConfig(
    subscription.authorityConfig,
  );
  const trigger: JsonObject = {
    provider: subscription.provider,
    eventTypes: subscription.eventTypes,
    ...(subscription.subtype ? { subtype: subscription.subtype } : {}),
    filter: subscription.filter,
    ...(subscription.routingKey ? { routingKey: subscription.routingKey } : {}),
    conditions: jsonCopy({ conditions: subscription.conditions }).conditions ?? [],
    ...(subscription.samplePayload !== null ? { samplePayload: subscription.samplePayload } : {}),
    authorityConfig: isJsonObject(redacted) ? redacted : {},
  };
  const runAs = revision.runAsUserId
    ? await db
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, revision.runAsUserId))
        .limit(1)
        .then(([row]) => (row ? formatUserWire(row.name) : null))
    : null;
  const config = revision.config;
  const rest = withoutKeys(jsonCopy(config), ["action", "trigger", "workerAgentOverrides"]);
  if (config.action === "follow_up") {
    return {
      action: "follow_up",
      name: head.name,
      ...(runAs ? { runAs } : {}),
      trigger,
      config: rest,
    };
  }
  const workerAgentOverrides = jsonCopy(config.workerAgentOverrides);
  const roleIds = Object.keys(workerAgentOverrides);
  const roleRows = roleIds.length
    ? await db
        .select({ id: roles.id, name: roles.name })
        .from(roles)
        .where(inArray(roles.id, roleIds))
    : [];
  const workflowName = await nameById(
    db
      .select({ id: workflows.id, name: workflows.name })
      .from(workflows)
      .where(eq(workflows.id, revision.workflowId ?? "")),
    revision.workflowId,
  );
  const runtimeName = await nameById(
    db
      .select({ id: runtimes.id, name: runtimes.name })
      .from(runtimes)
      .where(eq(runtimes.id, revision.runtimeId ?? "")),
    revision.runtimeId,
  );
  const labelName = await nameById(
    db
      .select({ id: taskLabels.id, name: taskLabels.name })
      .from(taskLabels)
      .where(eq(taskLabels.id, revision.labelId ?? "")),
    revision.labelId,
  );
  return {
    action: "create",
    name: head.name,
    ...(runAs ? { runAs } : {}),
    workflow: workflowName ?? "",
    ...(revision.runtimeRouting === "runtime" && runtimeName ? { runtime: runtimeName } : {}),
    label: labelName,
    runtimeRouting: revision.runtimeRouting,
    trigger,
    config: {
      ...rest,
      workerAgentOverrides: Object.fromEntries(
        Object.entries(workerAgentOverrides).map(([id, agent]) => [
          roleRows.find((row) => row.id === id)?.name ?? id,
          agent,
        ]),
      ),
    },
  };
}

function valueText(value: JsonValue | undefined): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function schemaType(node: JsonSchemaNode): string {
  if ("const" in node) return JSON.stringify(node.const);
  if (Array.isArray(node.enum)) return node.enum.map(valueText).join(" | ");
  const alternatives = (node.anyOf ?? node.oneOf) as JsonSchemaNode[] | undefined;
  if (alternatives) return alternatives.map(schemaType).join(" | ");
  if (node.type === "array") {
    const items = node.items as JsonSchemaNode | undefined;
    return `${items ? schemaType(items) : "any"}[]`;
  }
  if (Array.isArray(node.type)) return node.type.map(valueText).join(" | ");
  return typeof node.type === "string" ? node.type : "any";
}

function isObjectNode(node: JsonSchemaNode): boolean {
  return typeof node.properties === "object" && node.properties !== null;
}

function describeNode(
  node: JsonSchemaNode,
  path: string,
  required: boolean,
  indent: string,
  lines: string[],
): void {
  const alternatives = (node.anyOf ?? node.oneOf) as JsonSchemaNode[] | undefined;
  if (alternatives?.every(isObjectNode)) {
    for (const alternative of alternatives) {
      const properties = alternative.properties as Record<string, JsonSchemaNode>;
      const discriminator = Object.entries(properties).find(([, value]) => "const" in value);
      lines.push(
        `${indent}${discriminator ? `${discriminator[0]} = ${valueText(discriminator[1].const)}` : "variant"}:`,
      );
      describeNode(alternative, path, required, `${indent}  `, lines);
    }
    return;
  }
  if (isObjectNode(node)) {
    const properties = node.properties as Record<string, JsonSchemaNode>;
    const requiredKeys = Array.isArray(node.required) ? (node.required as string[]) : [];
    for (const [key, child] of Object.entries(properties))
      describeNode(child, path ? `${path}.${key}` : key, requiredKeys.includes(key), indent, lines);
    return;
  }
  const items = node.items as JsonSchemaNode | undefined;
  if (node.type === "array" && items && isObjectNode(items)) {
    describeNode(items, `${path}[]`, false, indent, lines);
    return;
  }
  const flags = [
    schemaType(node),
    required ? "required" : null,
    "default" in node ? `default ${valueText(node.default)}` : null,
  ].filter((flag): flag is string => flag !== null);
  lines.push(`${indent}${path}\t${flags.join(", ")}`);
}

/** Flatten a JSON Schema (or payload schema) into `path\ttype, required|default` text lines. */
export function describeSchemaFields(schema: object, prefix = ""): string[] {
  const lines: string[] = [];
  describeNode(jsonCopy(schema), prefix, false, "", lines);
  return lines;
}
