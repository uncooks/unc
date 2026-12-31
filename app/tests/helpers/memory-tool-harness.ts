/* eslint-disable @typescript-eslint/no-restricted-types -- MCP test-double wire values are JSON */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { JsonValue } from "@/lib/json-value";
import { McpToolError } from "@/server/engine/delivery";
import { withRuntimeMcpMemoryMutationFence } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMemoryMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { must } from "./assert";
import type { Barrier, PostgresSession } from "./postgres";

/** Direct memory tool registration for real-Postgres specs: mock server, runner, fence. */

export type ToolInput = Record<string, JsonValue>;

export type ToolResult = Awaited<ReturnType<RunTool>>;

export type ToolHandler = (input: ToolInput) => Promise<ToolResult>;

export function makeMockServer(): { handlers: Map<string, ToolHandler>; server: McpServer } {
  const handlers = new Map<string, ToolHandler>();
  const fake = {
    registerTool(name: string, _config: object, handler: ToolHandler) {
      handlers.set(name, handler);
      return {
        enable() {
          /* noop */
        },
        disable() {
          /* noop */
        },
      };
    },
  };
  return { handlers, server: fake as unknown as McpServer };
}

export function call(
  handlers: Map<string, ToolHandler>,
  name: string,
  input: ToolInput,
): Promise<ToolResult> {
  return must(handlers.get(name), `handler ${name}`)(input);
}

/** The wire response for a handler's return value, unwrapped as the real MCP layer does. */
export function wireToolResult(data: unknown): ToolResult {
  if (typeof data === "object" && data !== null && "_brand" in data) {
    if (data._brand === "__unc_plain_text__" && "text" in data && typeof data.text === "string")
      return { content: [{ type: "text", text: data.text }] };
    // Event metadata wraps the wire payload, plain text included.
    if (data._brand === "__unc_with_meta__" && "data" in data) return wireToolResult(data.data);
  }
  return okJson(data as JsonValue);
}

/** The direct registration test runner catches tool errors like the real MCP layer. */
export function makeRunTool() {
  return async <T>(_name: string, _input: object, fn: () => Promise<T>): Promise<ToolResult> => {
    try {
      const data = await fn();
      return wireToolResult(data);
    } catch (error) {
      return errText(
        error instanceof McpToolError
          ? error.message
          : error instanceof Error
            ? error.message
            : "error",
      );
    }
  };
}

export interface FencedMemoryRunner {
  readonly runner: RunMemoryMutationTool;
  readonly errors: Error[];
  callbackCount(): number;
}

export function makeFencedMemoryRunner(
  db: PostgresSession["db"],
  session: ResolvedMcpSession,
  afterPreparation?: Barrier,
  releaseAfterPreparation?: Barrier,
  afterCommit?: Barrier,
  releaseAfterCommit?: Barrier,
  insideFence?: { entered: Barrier; release: Barrier },
): FencedMemoryRunner {
  let callbacks = 0;
  const errors: Error[] = [];
  const runner: RunMemoryMutationTool = async (name, _input, prepare, commit, postCommit) => {
    try {
      const committed = await withRuntimeMcpMemoryMutationFence(
        db,
        session,
        name,
        async (prepareDb) => {
          const prepared = await prepare(prepareDb);
          afterPreparation?.release();
          if (releaseAfterPreparation) await releaseAfterPreparation.wait;
          return prepared;
        },
        async (fencedDb, prepared) => {
          callbacks += 1;
          if (insideFence) {
            insideFence.entered.release();
            await insideFence.release.wait;
          }
          return commit(fencedDb, prepared);
        },
      );
      afterCommit?.release();
      if (releaseAfterCommit) await releaseAfterCommit.wait;
      try {
        return wireToolResult(
          postCommit.present(committed, await postCommit.advise(db, committed)),
        );
      } catch {
        return wireToolResult(postCommit.present(committed, null));
      }
    } catch (error) {
      const resolved = error instanceof Error ? error : new Error("error");
      errors.push(resolved);
      return errText(resolved.message);
    }
  };
  return { runner, errors, callbackCount: () => callbacks };
}
