// Advertised JSON Schema → parameter table. The notation covers the keywords
// tool schemas use today and throws on anything else, so a schema feature can
// never be dropped from the catalogue silently.
//
//   - `*` after a name: required within its object.
//   - `object` is closed (`additionalProperties: false`); `object (open)` accepts
//     unknown keys; `map of T` has schema-valued additional properties.
//   - Descriptions are plain single-line cells: a line break, tab or space run
//     in one throws, since a rendered cell keeps none of them and the document
//     renderer takes no inline HTML.
//   - Nested properties are rows `parent.child`; array item properties
//     `parent[].child`, and a described array item is a `parent[]` row.
//   - `array (bounds) of T`: array-level bounds next to `array`, item type and
//     its own constraints after `of`.
//   - Scalars carry their constraints in parentheses; enums read `"a"` | `"b"`;
//     an `anyOf` reads `A | B`, and `type: [T, "null"]` reads `T | null`.
import MarkdownIt from "markdown-it";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";

export interface ParameterRow {
  name: string;
  required: boolean;
  type: string;
  description: string;
}

export interface ParameterTable {
  /** The root object accepts unknown keys. */
  open: boolean;
  rows: ParameterRow[];
}

const OBJECT_KEYWORDS = new Set(["type", "properties", "required", "additionalProperties"]);
const STRING_KEYWORDS = new Set(["type", "minLength", "maxLength", "pattern", "format", "enum"]);
const NUMBER_KEYWORDS = new Set([
  "type",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
]);
const ARRAY_KEYWORDS = new Set(["type", "items", "minItems", "maxItems"]);

function fail(path: string, message: string): never {
  throw new Error(`schema table: ${path || "(root)"}: ${message}`);
}

function assertKeywords(schema: JsonObject, allowed: Set<string>, path: string): void {
  for (const key of Object.keys(schema)) {
    if (!allowed.has(key)) fail(path, `unsupported keyword \`${key}\``);
  }
}

function asObject(value: JsonValue | undefined, path: string): JsonObject {
  if (value === undefined || !isJsonObject(value)) fail(path, "expected a schema object");
  return value;
}

function asNumber(schema: JsonObject, key: string, path: string): number | undefined {
  const value = schema[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number") fail(path, `\`${key}\` must be a number`);
  return value;
}

/** `1–256 chars`, `≥1 chars`, `≤256 chars`. */
function bounds(min: number | undefined, max: number | undefined, unit: string): string[] {
  if (min !== undefined && max !== undefined)
    return [min === max ? `${String(min)} ${unit}` : `${String(min)}–${String(max)} ${unit}`];
  if (min !== undefined) return [`≥${String(min)} ${unit}`];
  if (max !== undefined) return [`≤${String(max)} ${unit}`];
  return [];
}

function code(text: string): string {
  let widest = 0;
  for (const run of text.matchAll(/`+/g)) widest = Math.max(widest, run[0].length);
  const fence = "`".repeat(widest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

function withConstraints(base: string, constraints: string[]): string {
  return constraints.length === 0 ? base : `${base} (${constraints.join(", ")})`;
}

interface Notation {
  type: string;
  /** Rows of nested object properties, already prefixed. */
  rows: ParameterRow[];
}

/** The type notation of `schema`; `extra` holds property-level constraints (default). */
function notation(schema: JsonObject, path: string, extra: string[]): Notation {
  if (schema.anyOf !== undefined) {
    assertKeywords(schema, new Set(["anyOf"]), path);
    const members = schema.anyOf;
    if (!Array.isArray(members) || members.length < 2) fail(path, "`anyOf` needs 2+ members");
    const types = members.map((member, index) => {
      const memberSchema = asObject(member, `${path}|${String(index)}`);
      if (memberSchema.type === "object") fail(path, "an `anyOf` member is an object");
      const branch = notation(memberSchema, `${path}|${String(index)}`, []);
      if (branch.rows.length > 0) fail(path, "an `anyOf` member has child rows");
      return branch.type;
    });
    return { type: withConstraints(types.join(" | "), extra), rows: [] };
  }
  if (Array.isArray(schema.type)) {
    // `type: [T, "null"]`: T's constraints, then `| null`.
    const types = schema.type;
    const nonNull = types.filter((type) => type !== "null");
    if (types.length !== 2 || nonNull.length !== 1 || typeof nonNull[0] !== "string")
      fail(path, `unsupported type list ${JSON.stringify(types)}`);
    const own = notation({ ...schema, type: nonNull[0] }, path, []);
    return { type: withConstraints(`${own.type} | null`, extra), rows: own.rows };
  }
  switch (schema.type) {
    case "string": {
      assertKeywords(schema, STRING_KEYWORDS, path);
      if (schema.enum !== undefined) {
        const values = schema.enum;
        if (!Array.isArray(values) || values.some((value) => typeof value !== "string"))
          fail(path, "`enum` must list strings");
        if (Object.keys(schema).some((key) => key !== "type" && key !== "enum"))
          fail(path, "`enum` combined with other string constraints");
        const literal = values.map((value) => code(JSON.stringify(value))).join(" | ");
        return { type: withConstraints(literal, extra), rows: [] };
      }
      const pattern = schema.pattern;
      if (pattern !== undefined && typeof pattern !== "string")
        fail(path, "`pattern` not a string");
      const format = schema.format;
      if (format !== undefined && typeof format !== "string") fail(path, "`format` not a string");
      const constraints = [
        ...bounds(
          asNumber(schema, "minLength", path),
          asNumber(schema, "maxLength", path),
          "chars",
        ),
        ...(pattern === undefined ? [] : [`pattern ${code(pattern)}`]),
        ...(format === undefined ? [] : [`format ${format}`]),
        ...extra,
      ];
      return { type: withConstraints("string", constraints), rows: [] };
    }
    case "integer":
    case "number": {
      assertKeywords(schema, NUMBER_KEYWORDS, path);
      const constraints: string[] = [];
      const minimum = asNumber(schema, "minimum", path);
      const exclusiveMinimum = asNumber(schema, "exclusiveMinimum", path);
      const maximum = asNumber(schema, "maximum", path);
      const exclusiveMaximum = asNumber(schema, "exclusiveMaximum", path);
      if (minimum !== undefined) constraints.push(`≥${String(minimum)}`);
      if (exclusiveMinimum !== undefined) constraints.push(`>${String(exclusiveMinimum)}`);
      if (maximum !== undefined) constraints.push(`≤${String(maximum)}`);
      if (exclusiveMaximum !== undefined) constraints.push(`<${String(exclusiveMaximum)}`);
      return { type: withConstraints(schema.type, [...constraints, ...extra]), rows: [] };
    }
    case "boolean":
    case "null":
      assertKeywords(schema, new Set(["type"]), path);
      return { type: withConstraints(schema.type, extra), rows: [] };
    case "array": {
      assertKeywords(schema, ARRAY_KEYWORDS, path);
      const itemPath = `${path}[]`;
      const { description, ...items } = asObject(schema.items, itemPath);
      if (description !== undefined && typeof description !== "string")
        fail(itemPath, "`description` must be a string");
      const head = withConstraints(
        "array",
        bounds(asNumber(schema, "minItems", path), asNumber(schema, "maxItems", path), "items"),
      );
      const item = notation(items, itemPath, []);
      const itemType =
        items.anyOf !== undefined || Array.isArray(items.type) || Array.isArray(items.enum)
          ? `(${item.type})`
          : item.type;
      // A described item gets its own `parent[]` row ahead of its properties.
      const itemRow =
        description === undefined
          ? []
          : [{ name: itemPath, required: false, type: item.type, description }];
      return {
        type: withConstraints(`${head} of ${itemType}`, extra),
        rows: [...itemRow, ...item.rows],
      };
    }
    case "object": {
      assertKeywords(schema, OBJECT_KEYWORDS, path);
      const additional = schema.additionalProperties;
      let type: string;
      let rows: ParameterRow[] = [];
      if (additional === false) type = "object";
      else if (additional === undefined || additional === true) type = "object (open)";
      else {
        const value = notation(asObject(additional, `${path}{}`), `${path}{}`, []);
        if (value.rows.length > 0) fail(path, "a map whose values have properties");
        type = `map of ${value.type}`;
      }
      if (schema.properties === undefined && schema.required !== undefined)
        fail(path, "`required` without `properties`");
      if (schema.properties !== undefined) {
        if (additional !== undefined && additional !== false && additional !== true)
          fail(path, "an object with both properties and a value schema");
        rows = propertyRows(schema, path);
      }
      return { type: withConstraints(type, extra), rows };
    }
    default:
      return fail(path, `unsupported type ${JSON.stringify(schema.type ?? null)}`);
  }
}

function propertyRows(schema: JsonObject, path: string): ParameterRow[] {
  const properties = asObject(schema.properties, path);
  const requiredValue = schema.required ?? [];
  if (!Array.isArray(requiredValue) || requiredValue.some((name) => typeof name !== "string"))
    fail(path, "`required` must list names");
  const required = new Set(requiredValue as string[]);
  for (const name of required) {
    if (!(name in properties)) fail(path, `\`required\` names unknown property \`${name}\``);
  }
  const rows: ParameterRow[] = [];
  for (const [name, value] of Object.entries(properties)) {
    const childPath = path === "" ? name : `${path}.${name}`;
    // A property's own description and default sit beside its type keywords;
    // `notation` checks the remaining keywords against its type.
    const { description, default: defaultValue, ...typed } = asObject(value, childPath);
    if (description !== undefined && typeof description !== "string")
      fail(childPath, "`description` must be a string");
    const extra =
      defaultValue === undefined ? [] : [`default ${code(JSON.stringify(defaultValue))}`];
    const own = notation(typed, childPath, extra);
    rows.push({
      name: childPath,
      required: required.has(name),
      type: own.type,
      description: description ?? "",
    });
    rows.push(...own.rows);
  }
  return rows;
}

/** The parameter table of a tool's advertised `inputSchema`. */
export function parameterTable(inputSchema: JsonObject): ParameterTable {
  const { $schema, ...root } = inputSchema;
  if ($schema !== undefined && typeof $schema !== "string") fail("", "`$schema` not a string");
  if (root.type !== "object") fail("", "the input schema is not an object");
  assertKeywords(root, OBJECT_KEYWORDS, "");
  const additional = root.additionalProperties;
  if (additional !== undefined && typeof additional !== "boolean")
    fail("", "the root object has a value schema");
  if (root.properties === undefined && root.required !== undefined)
    fail("", "`required` without `properties`");
  return {
    open: additional !== false,
    rows: root.properties === undefined ? [] : propertyRows(root, ""),
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

/** One table cell: every `|` escaped at the cell boundary, code spans included. */
export function cell(text: string): string {
  // Line breaks, tabs and space runs do not survive a rendered cell.
  if (/[\r\n\t]| {2}/.test(text))
    throw new Error(`table cell holds whitespace it cannot keep: ${JSON.stringify(text)}`);
  return text.replaceAll("|", "\\|");
}

/** The intended (unescaped) cells of one parameter row. */
export function rowCells(row: ParameterRow): string[] {
  return [`${code(row.name)}${row.required ? "\\*" : ""}`, row.type, row.description];
}

/** A markdown table from intended cells; header first. */
export function markdownTable(cells: readonly (readonly string[])[]): string {
  const [header, ...body] = cells;
  if (header === undefined) throw new Error("table without header");
  const line = (row: readonly string[]) => `| ${row.map(cell).join(" | ")} |`;
  return [line(header), `| ${header.map(() => "---").join(" | ")} |`, ...body.map(line)].join("\n");
}

const markdown = new MarkdownIt();

/**
 * Parse a rendered table and require every row to yield exactly its intended
 * cells, so an escaping slip can neither shift a column nor alter a cell.
 */
export function assertTableCells(table: string, intended: readonly (readonly string[])[]): void {
  const tokens = markdown.parse(table, {});
  const rows: string[][] = [];
  let current: string[] | null = null;
  let inCell = false;
  for (const token of tokens) {
    if (token.type === "tr_open") current = [];
    else if (token.type === "tr_close" && current !== null) {
      rows.push(current);
      current = null;
    } else if (token.type === "th_open" || token.type === "td_open") inCell = true;
    else if (token.type === "th_close" || token.type === "td_close") {
      if (inCell) current?.push("");
      inCell = false;
    } else if (token.type === "inline" && inCell && current !== null) {
      current.push(token.content);
      inCell = false;
    }
  }
  const expected = intended.map((row) => [...row]);
  if (JSON.stringify(rows) !== JSON.stringify(expected)) {
    throw new Error(
      `table cells changed in rendering:\n  expected ${JSON.stringify(expected)}\n  parsed   ${JSON.stringify(rows)}`,
    );
  }
}
