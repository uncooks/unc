import type { JsonValue } from "@/lib/json-value";
import type { PayloadSchema } from "@/server/db/json-types";
import { MAX_PATH_DEPTH, parsePath } from "./paths";
import { parsePlaceholders, type ParseTemplateOptions } from "./placeholders";

export const MAX_SCHEMA_NODES = 2_000;

export interface TemplateSchemas {
  payload: PayloadSchema;
  event: PayloadSchema;
  task?: PayloadSchema;
}

/** Read-only destination fields, available only after resolving an existing task. */
export const TASK_SNAPSHOT_SCHEMA: PayloadSchema = {
  type: "object",
  properties: {
    id: { type: "number", description: "Project-local task number, not the database id" },
    ref: { type: "string", description: "Canonical reference in the task's owning project" },
    title: { type: "string", description: "Current task title" },
    kind: { type: "string", description: "Task kind" },
    source: { type: "string", description: "Task creation source" },
    branch: {
      type: "string",
      description: "Allocated coordinator working branch for a code-backed task, if available",
    },
    baseBranch: {
      type: "string",
      description: "Task base branch: its override, else the project default branch",
    },
    user: {
      type: "string",
      description:
        "Task creator's current handle (e.g. user_alice), not the event actor or Run-as user",
    },
    workflow: { type: "string", description: "Current assigned workflow name, if assigned" },
  },
};

export const EVENT_ENVELOPE_SCHEMA: PayloadSchema = {
  type: "object",
  properties: {
    provider: { type: "string", description: "Source that sent the event" },
    type: { type: "string", description: "Event type key" },
    subtype: { type: "string", description: "Provider action, e.g. opened" },
    actor: {
      type: "object",
      properties: {
        providerUserId: { type: "string", description: "Sender's id at the provider" },
        uncUserId: { type: "string", description: "Sender's unc user, if linked" },
        isBot: { type: "boolean", description: "Sender is a bot" },
        machine: { type: "boolean", description: "Sent by a system, not a person" },
      },
    },
    text: { type: "string", description: "Event text, e.g. the comment body" },
    url: { type: "string", description: "Link to the event" },
    subject: {
      type: "object",
      properties: {
        occurrenceId: { type: "string", description: "Provider's unique id for this event" },
      },
    },
    command: { type: "object", description: "Parsed command" },
    receivedAt: { type: "string", description: "When unc received it" },
  },
};

/** Each event type owns its command vocabulary; the base envelope stays immutable. */
export function eventEnvelopeSchemaForType(type: {
  commandSchema?: PayloadSchema;
  carriesCommand?: boolean;
  absentEnvelopeFields?: readonly string[];
  subjectFields?: Readonly<Record<string, PayloadSchema>>;
}): PayloadSchema {
  const schema = structuredClone(EVENT_ENVELOPE_SCHEMA);
  const subject = schema.properties?.subject;
  schema.properties = {
    ...schema.properties,
    subject: {
      ...subject,
      type: "object",
      properties: { ...subject?.properties, ...structuredClone(type.subjectFields ?? {}) },
    },
    command: structuredClone(type.commandSchema ?? { type: "object" }),
  };
  if (type.carriesCommand === false) delete schema.properties.command;
  for (const field of type.absentEnvelopeFields ?? []) {
    const parts = field.split(".");
    const leaf = parts.pop();
    let node: PayloadSchema | undefined = schema;
    for (const part of parts)
      node =
        node?.properties && Object.hasOwn(node.properties, part)
          ? node.properties[part]
          : undefined;
    if (!leaf || !node?.properties || !Object.hasOwn(node.properties, leaf))
      throw new Error(`Unknown envelope field: ${field}`);
    node.properties = Object.fromEntries(
      Object.entries(node.properties).filter(([key]) => key !== leaf),
    );
  }
  return schema;
}

/** Merge object fields seen across array samples; null does not erase an observed shape. */
function mergeSchema(left: PayloadSchema, right: PayloadSchema): PayloadSchema {
  if (left.type === "null") return right;
  if (left.type !== right.type) return left;
  if (left.type === "object") {
    const properties = { ...left.properties };
    for (const [key, value] of Object.entries(right.properties ?? {})) {
      const existing = Object.hasOwn(properties, key) ? properties[key] : undefined;
      Object.defineProperty(properties, key, {
        value: existing ? mergeSchema(existing, value) : value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return { type: "object", properties };
  }
  if (left.type === "array") {
    const items =
      left.items && right.items
        ? mergeSchema(left.items, right.items)
        : (left.items ?? right.items);
    return items ? { type: "array", items } : { type: "array" };
  }
  return left;
}

/** Refuse oversized samples instead of silently accepting an incomplete schema. */
export function inferPayloadSchema(sample: JsonValue): PayloadSchema {
  let nodes = 0;
  function infer(value: JsonValue, depth: number): PayloadSchema {
    if (++nodes > MAX_SCHEMA_NODES) throw new Error("Payload schema exceeds 2000 nodes");
    if (depth > MAX_PATH_DEPTH) throw new Error("Payload schema exceeds depth 16");
    if (value === null) return { type: "null" };
    if (Array.isArray(value)) {
      let items: PayloadSchema | undefined;
      for (const item of value) {
        const shape = infer(item, depth + 1);
        items = items ? mergeSchema(items, shape) : shape;
      }
      return items ? { type: "array", items } : { type: "array" };
    }
    if (typeof value === "object") {
      return {
        type: "object",
        properties: Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, infer(item, depth + 1)]),
        ),
        required: Object.keys(value).sort(),
      };
    }
    if (typeof value === "string") return { type: "string" };
    if (typeof value === "number") return { type: "number" };
    return { type: "boolean" };
  }
  return infer(sample, 0);
}

export function schemaAtPath(path: string, schemas: TemplateSchemas): PayloadSchema | undefined {
  const { root, segments } = parsePath(path);
  if (root === "task" && segments.length !== 1) return undefined;
  let schema: PayloadSchema | undefined = schemas[root];
  for (const segment of segments) {
    if (schema?.type === "array" && typeof segment === "number") schema = schema.items;
    else if (
      schema?.type === "object" &&
      schema.properties &&
      Object.hasOwn(schema.properties, segment)
    )
      schema = schema.properties[String(segment)];
    else return undefined;
  }
  return schema;
}

/** Syntax errors throw; the returned list contains distinct, syntactically valid unknown paths. */
export function validateTemplate(
  tpl: string,
  schemas: TemplateSchemas,
  opts: ParseTemplateOptions = {},
): string[] {
  return [
    ...new Set(
      parsePlaceholders(tpl, opts).flatMap((part) =>
        part.kind === "placeholder" && !schemaAtPath(part.path, schemas) ? [part.path] : [],
      ),
    ),
  ];
}
