import { describe, expect, it } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import {
  hasAtMostOneInput,
  hasExactlyOneInput,
  optionalInlineInput,
  requireInlineInput,
} from "@/server/mcp/path-inputs";
import type { RunMutationTool, RunTool, ToolRegistrar } from "@/server/mcp/register-tools";
import { registerDocumentWriteTools } from "@/server/mcp/tools/documents";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";

interface ParseSchema {
  safeParse(input: JsonValue): { success: boolean };
}

interface Registered {
  schema: ParseSchema;
  callback: (input: Record<string, JsonValue>, extra: { requestId: string }) => Promise<object>;
}

function captureRegistrar(): { registrar: ToolRegistrar; tools: Map<string, Registered> } {
  const tools = new Map<string, Registered>();
  const registrar: ToolRegistrar = {
    registerTool(name, config, callback) {
      if (!("inputSchema" in config) || !config.inputSchema || !("_zod" in config.inputSchema)) {
        throw new Error(`expected a closed schema for ${name}`);
      }
      tools.set(name, { schema: config.inputSchema as never, callback: callback as never });
    },
  };
  return { registrar, tools };
}

const runTool: RunTool = async (_name, _input, fn) => (await fn()) as never;
const runMutationTool: RunMutationTool = async (_name, _input, fn) =>
  (await fn({} as never)) as never;

describe("runtime path inputs", () => {
  it("advertises path alternatives only to runtime sessions and enforces exclusivity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 731 });
      const runtime = captureRegistrar();
      registerDocumentWriteTools(
        runtime.registrar,
        db,
        buildMcpSession(s, "coordinator", { source: "runtime" }),
        runTool,
        runMutationTool,
      );
      const client = captureRegistrar();
      registerDocumentWriteTools(
        client.registrar,
        db,
        buildMcpSession(s, "coordinator", { source: "client_mcp" }),
        runTool,
        runMutationTool,
      );

      const runtimeCreate = runtime.tools.get("create_document")?.schema;
      const clientCreate = client.tools.get("create_document")?.schema;
      if (!runtimeCreate || !clientCreate) throw new Error("create_document schema missing");
      const shared = { title: "Title", rationale: "Reason" };
      expect(runtimeCreate.safeParse({ ...shared, body: "Body" }).success).toBe(true);
      expect(
        runtimeCreate.safeParse({ ...shared, body_path: "/agent/scratch/body.md" }).success,
      ).toBe(true);
      expect(runtimeCreate.safeParse({ ...shared }).success).toBe(false);
      expect(
        runtimeCreate.safeParse({ ...shared, body: "Body", body_path: "/agent/body.md" }).success,
      ).toBe(false);
      expect(clientCreate.safeParse({ ...shared, body: "Body" }).success).toBe(true);
      expect(clientCreate.safeParse({ ...shared, body_path: "/agent/body.md" }).success).toBe(
        false,
      );

      const runtimeUpdate = runtime.tools.get("update_document")?.schema;
      if (!runtimeUpdate) throw new Error("update_document schema missing");
      const update = { ref: `unc://${s.projectSlug}/document/1-1`, rationale: "Reason" };
      expect(runtimeUpdate.safeParse(update).success).toBe(true);
      expect(runtimeUpdate.safeParse({ ...update, body: "Body" }).success).toBe(true);
      expect(runtimeUpdate.safeParse({ ...update, body_path: "/agent/body.md" }).success).toBe(
        true,
      );
      expect(
        runtimeUpdate.safeParse({ ...update, body: "Body", body_path: "/agent/body.md" }).success,
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an unexpanded path even after a runtime schema accepts it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 732 });
      const captured = captureRegistrar();
      registerDocumentWriteTools(
        captured.registrar,
        db,
        buildMcpSession(s, "coordinator", { source: "runtime" }),
        runTool,
        runMutationTool,
      );
      const create = captured.tools.get("create_document");
      if (!create) throw new Error("create_document handler missing");
      await expect(
        create.callback(
          { title: "Title", rationale: "Reason", body_path: "/agent/scratch/body.md" },
          { requestId: "path-refusal" },
        ),
      ).rejects.toThrow("body_path must be expanded by the runtime");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies scalar and array exclusivity consistently", () => {
    expect(hasExactlyOneInput("inline", undefined)).toBe(true);
    expect(hasExactlyOneInput(undefined, ["/agent/one.md"])).toBe(true);
    expect(hasExactlyOneInput(undefined, undefined)).toBe(false);
    expect(hasExactlyOneInput(["inline"], ["/agent/one.md"])).toBe(false);
    expect(hasAtMostOneInput(undefined, undefined)).toBe(true);
    expect(hasAtMostOneInput("inline", "/agent/one.md")).toBe(false);
    expect(() => requireInlineInput(undefined, "/agent/one.md", "content_path")).toThrow(
      "content_path must be expanded by the runtime",
    );
    expect(() => optionalInlineInput("inline", "/agent/one.md", "content_path")).toThrow(
      "content_path must be expanded by the runtime",
    );
  });
});
