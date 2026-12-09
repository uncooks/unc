import { isJsonObject, jsonValueSchema, type JsonValue } from "@/lib/json-value";
import type { PayloadSchema } from "@/server/db/json-types";

export function parseMatchJson(source: string, field: string): JsonValue {
  try {
    return jsonValueSchema.parse(JSON.parse(source));
  } catch {
    throw new Error(`${field}: enter valid JSON.`);
  }
}

/** Preview samples obey the provider's declared command vocabulary. */
export function sampleSchemaErrors(
  value: JsonValue,
  schema: PayloadSchema,
  path = "event.command",
): string[] {
  if (schema.type === "object") {
    if (!isJsonObject(value)) return [`${path}: expected object`];
    const errors = (schema.required ?? [])
      .filter((key) => !Object.hasOwn(value, key))
      .map((key) => `${path}.${key}: required`);
    for (const [key, item] of Object.entries(value)) {
      const property = Object.hasOwn(schema.properties ?? {}, key)
        ? schema.properties?.[key]
        : undefined;
      errors.push(
        ...(property
          ? sampleSchemaErrors(item, property, `${path}.${key}`)
          : [`${path}.${key}: unknown field`]),
      );
    }
    return errors;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${path}: expected array`];
    const items = schema.items;
    return items
      ? value.flatMap((item, index) => sampleSchemaErrors(item, items, `${path}[${index}]`))
      : [];
  }
  return (schema.type === "null" ? value === null : typeof value === schema.type)
    ? []
    : [`${path}: expected ${schema.type}`];
}
