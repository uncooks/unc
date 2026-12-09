/**
 * Every array and open-ended record a browser can send through tRPC has a
 * collection-size limit, so procedures only receive bounded collections. Generic JSON
 * values (`jsonValueSchema`) are arbitrary payloads, not lists of work, and the
 * e2e router is test-only.
 */
import type { AnyProcedure } from "@trpc/server";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { jsonValueSchema } from "@/lib/json-value";
import { isRecordKeyCountCheck, maxRecordKeys } from "@/lib/record-key-count";
import { appRouter } from "@/server/trpc/router";

type Schema = z.core.$ZodType;

function unboundedCollections(
  schema: Schema,
  path: string,
  seen: Set<Schema>,
  out: string[],
): void {
  if (seen.has(schema) || schema === jsonValueSchema) return;
  seen.add(schema);
  const walk = (child: Schema | null | undefined, suffix: string) => {
    if (child) unboundedCollections(child, `${path}${suffix}`, seen, out);
  };
  const def = (schema as z.core.$ZodTypes)._zod.def;
  switch (def.type) {
    case "array": {
      const checks = (def.checks ?? []).map((check) => check._zod.def.check);
      if (!checks.includes("max_length") && !checks.includes("length_equals")) out.push(path);
      walk(def.element, "[]");
      return;
    }
    case "object":
      for (const [key, child] of Object.entries(def.shape)) walk(child, `.${key}`);
      walk(def.catchall, ".*");
      return;
    case "union":
      def.options.forEach((option, index) => {
        walk(option, `|${String(index)}`);
      });
      return;
    case "intersection":
      walk(def.left, "");
      walk(def.right, "");
      return;
    case "tuple":
      def.items.forEach((item, index) => {
        walk(item, `[${String(index)}]`);
      });
      walk(def.rest, "[...]");
      return;
    case "record": {
      const finiteKeys = def.mode !== "loose" && def.keyType._zod.values !== undefined;
      if (!finiteKeys && !def.checks?.some(isRecordKeyCountCheck)) out.push(path);
      walk(def.valueType, "{}");
      return;
    }
    case "pipe":
      walk(def.in, "");
      walk(def.out, "");
      return;
    case "lazy":
      walk(def.getter(), "");
      return;
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "nonoptional":
    case "readonly":
    case "catch":
      walk(def.innerType, "");
      return;
    case "set":
    case "map":
      out.push(`${path} (${def.type})`);
      return;
    default:
      return;
  }
}

function isProcedure(value: object): value is AnyProcedure {
  return (
    "_def" in value &&
    typeof value._def === "object" &&
    value._def !== null &&
    "procedure" in value._def
  );
}

describe("tRPC input bounds", () => {
  function violations(schema: Schema): string[] {
    const out: string[] = [];
    unboundedCollections(schema, "input", new Set(), out);
    return out;
  }

  it("recognizes the key-count refinement, not arbitrary custom checks", () => {
    const plain = z.record(z.string(), z.string());
    expect(violations(plain)).toEqual(["input"]);
    expect(violations(plain.refine(() => true))).toEqual(["input"]);

    const bounded = plain.check(maxRecordKeys(2)).describe("Two keys");
    expect(violations(bounded.optional().default({}))).toEqual([]);
    expect(bounded.parse({ a: "x", b: "y" })).toEqual({ a: "x", b: "y" });
    expect(bounded.safeParse({ a: "x", b: "y", c: "z" }).success).toBe(false);
    expect(bounded.optional().default({}).parse(undefined)).toEqual({});
  });

  it("walks nested records and arrays even when the enclosing record is bounded", () => {
    const finite = z.partialRecord(z.enum(["a", "b"]), z.string());
    expect(violations(finite)).toEqual([]);
    expect(violations(z.object({ nested: z.record(z.string(), z.string()).optional() }))).toEqual([
      "input.nested",
    ]);
    expect(violations(z.record(z.string(), z.array(z.string())).check(maxRecordKeys(2)))).toEqual([
      "input{}",
    ]);
    expect(
      violations(z.partialRecord(z.enum(["a", "b"]), z.record(z.string(), z.string()))),
    ).toEqual(["input{}"]);
    expect(violations(z.record(z.string(), jsonValueSchema).check(maxRecordKeys(2)))).toEqual([]);
    expect(violations(z.array(z.string()))).toEqual(["input"]);
    expect(violations(z.array(z.string()).max(2))).toEqual([]);
  });

  it("caps both the proposed and expected override maps at 100 keys", () => {
    const agent = { type: "claude", model: "sonnet" };
    const bounded = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`role-${String(index)}`, agent]),
    );
    const oversized = { ...bounded, extra: agent };
    function inputSchema(path: string) {
      const procedure = Object.entries(appRouter._def.procedures).find(
        ([name]) => name === path,
      )?.[1];
      if (!procedure || !isProcedure(procedure)) throw new Error(`Missing procedure: ${path}`);
      const input = procedure._def.inputs[0];
      if (!(input instanceof z.ZodType)) throw new Error(`Expected Zod schema: ${path}`);
      return input;
    }
    const workflowCreate = inputSchema("workflow.create");
    const workflowUpdate = inputSchema("workflow.update");
    const taskUpdate = inputSchema("task.setWorkerAgentOverrides");

    const create = { projectId: "project", name: "workflow", coordinatorRoleId: "coordinator" };
    expect(workflowCreate.safeParse({ ...create, agentOverrides: bounded }).success).toBe(true);
    expect(workflowCreate.safeParse({ ...create, agentOverrides: oversized }).success).toBe(false);
    const update = {
      projectId: "project",
      id: "workflow",
      agentOverrides: bounded,
      expectedAgentOverrides: bounded,
    };
    expect(workflowUpdate.safeParse(update).success).toBe(true);
    expect(workflowUpdate.safeParse({ ...update, agentOverrides: oversized }).success).toBe(false);
    expect(workflowUpdate.safeParse({ ...update, expectedAgentOverrides: oversized }).success).toBe(
      false,
    );
    const task = { projectId: "project", taskId: "task", overrides: bounded, expected: bounded };
    expect(taskUpdate.safeParse(task).success).toBe(true);
    expect(taskUpdate.safeParse({ ...task, overrides: oversized }).success).toBe(false);
    expect(taskUpdate.safeParse({ ...task, expected: oversized }).success).toBe(false);
  });

  it("bounds every input collection of every non-e2e procedure", () => {
    const out: string[] = [];
    const checked: string[] = [];
    // At runtime the record is flat: dotted paths to procedures.
    for (const [name, procedure] of Object.entries(appRouter._def.procedures)) {
      if (name.startsWith("e2e.") || !isProcedure(procedure)) continue;
      checked.push(name);
      for (const input of procedure._def.inputs) {
        if (input instanceof z.ZodType) unboundedCollections(input, name, new Set(), out);
        else out.push(`${name} (input is not a Zod schema)`);
      }
    }
    expect(checked).toContain("task.create");
    expect(out).toEqual([]);
  });
});
