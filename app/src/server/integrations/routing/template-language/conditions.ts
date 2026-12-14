import { RE2JS } from "re2js";
import type { JsonPrimitive, JsonValue } from "@/lib/json-value";
import type { IntegrationCondition } from "@/server/db/json-types";
import { parsePath, resolvePath, type TemplateEnvironment } from "./paths";
import { schemaAtPath, type TemplateSchemas } from "./schema";

export const MAX_PATTERN_LENGTH = 512;
export const MAX_MATCH_INPUT_LENGTH = 16 * 1024;
export type ConditionOp = IntegrationCondition["op"];
export type Condition = IntegrationCondition;

export interface ConditionResult {
  condition: Condition;
  actual: JsonValue | undefined;
  matched: boolean;
}

export interface ConditionsEvaluation {
  matched: boolean;
  results: ConditionResult[];
  firstFailure: ConditionResult | null;
}

function isScalar(value: JsonValue): value is JsonPrimitive {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function compilePattern(pattern: string): RE2JS {
  if (pattern.length > MAX_PATTERN_LENGTH)
    throw new Error("Condition pattern exceeds 512 characters");
  return RE2JS.compile(pattern);
}

/** Validation is shared by publish and evaluation; invalid expressions never become false matches. */
export function validateConditions(conds: readonly Condition[], schemas?: TemplateSchemas): void {
  for (const cond of conds) {
    parsePath(cond.path);
    const shape = schemas ? schemaAtPath(cond.path, schemas) : undefined;
    if (schemas && !shape) throw new Error(`Unknown condition path: ${cond.path}`);
    const value = cond.value;
    switch (cond.op) {
      case "exists":
        if (typeof value !== "boolean") throw new Error("exists requires a boolean");
        break;
      case "in":
        if (!Array.isArray(value) || !value.every(isScalar))
          throw new Error("in requires an array of scalars");
        if (shape && value.some((item) => item !== null && typeof item !== shape.type))
          throw new Error("in values must match the path type");
        break;
      // A string path takes a substring; a list path takes one item of the list's type.
      case "contains":
        if (!isScalar(value)) throw new Error("contains requires a scalar");
        if (shape?.type === "array") {
          if (shape.items && value !== null && typeof value !== shape.items.type)
            throw new Error("contains value must match the list item type");
        } else if (shape) {
          if (shape.type !== "string") throw new Error("contains requires a string or list path");
          if (typeof value !== "string") throw new Error("contains requires a string");
        }
        break;
      case "startsWith":
      case "matches":
        if (typeof value !== "string") throw new Error(`${cond.op} requires a string`);
        if (shape && shape.type !== "string") throw new Error(`${cond.op} requires a string path`);
        if (cond.op === "matches") compilePattern(value);
        break;
      case "eq":
      case "neq":
        if (!isScalar(value)) throw new Error(`${cond.op} requires a scalar`);
        if (shape && value !== null && typeof value !== shape.type)
          throw new Error(`${cond.op} value must match the path type`);
        break;
      default:
        throw new Error("Invalid condition operator");
    }
  }
}

function evaluate(cond: Condition, actual: JsonValue | undefined): boolean {
  if (cond.op === "exists") return (actual !== undefined) === cond.value;
  if (actual === undefined) return false;
  switch (cond.op) {
    case "eq":
      return actual === cond.value;
    case "neq":
      return actual !== cond.value;
    case "contains":
      if (Array.isArray(actual)) return actual.some((item) => item === cond.value);
      return (
        typeof actual === "string" && typeof cond.value === "string" && actual.includes(cond.value)
      );
    case "startsWith":
      return (
        typeof actual === "string" &&
        typeof cond.value === "string" &&
        actual.startsWith(cond.value)
      );
    case "matches":
      return (
        typeof actual === "string" &&
        typeof cond.value === "string" &&
        compilePattern(cond.value).test(
          Buffer.from(actual).subarray(0, MAX_MATCH_INPUT_LENGTH).toString("utf8"),
        )
      );
    case "in":
      return Array.isArray(cond.value) && cond.value.some((value) => value === actual);
  }
}

export function evaluateConditions(
  conds: readonly Condition[],
  env: TemplateEnvironment,
): ConditionsEvaluation {
  validateConditions(conds);
  const results = conds.map((condition) => {
    const actual = resolvePath(condition.path, env);
    return { condition, actual, matched: evaluate(condition, actual) };
  });
  const firstFailure = results.find((result) => !result.matched) ?? null;
  return { matched: firstFailure === null, results, firstFailure };
}

function display(value: JsonValue | undefined): string {
  if (value === undefined) return "(missing)";
  return (typeof value === "string" ? value : JSON.stringify(value))
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .slice(0, 512);
}

export function formatConditionFailure(result: ConditionResult): string {
  const { path, op, value } = result.condition;
  const relation = op === "eq" ? "≠" : op === "neq" ? "=" : `does not satisfy ${op}`;
  return `${path} = ${display(result.actual)} ${relation} ${display(value)}`;
}
