import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import * as mcpAuth from "@/server/mcp/auth-request";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { ulid } from "ulid";
import { userApiTokens } from "@/server/db/schema";
import { generatePat } from "@/server/mcp/pat";
import { CLIENT_MCP_INSTRUCTIONS } from "@/server/mcp/instructions";
import { UNC_SKILL_URL } from "@/lib/unc-skill";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";

function initializeRequest(token: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "mcp-protocol-version": "2024-11-05",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
    }),
  });
}

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("MCP HTTP handler", () => {
  it("rejects missing Authorization", async () => {
    const res = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }),
    );
    expect(res.status).toBe(401);
  });

  it("refuses GET with 405 instead of opening a stream nothing can write to", async () => {
    // A fresh McpServer + transport is built per request, so the standalone SSE
    // stream a GET opens is orphaned immediately. Accepting it would hang the
    // caller for its full read timeout; refuse up front, before auth.
    const res = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "GET",
        headers: { Accept: "text/event-stream" },
      }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST, DELETE");
    const body = (await res.json()) as { jsonrpc: string; id: null; error: { code: number } };
    expect(body).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32000 } });
  });

  it("returns 403 for invalid session claims", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskNumber: 3, taskSlug: "task-3" });
      const badToken = await signMcpJwt(
        {
          sub: "nonexistent",
          task: formatTaskSessionClaimForTest(3),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const res = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${badToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "t", version: "1" },
            },
          }),
        }),
      );
      expect(res.status).toBe(403);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("handles initialize for valid coordinator token", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 3,
        taskSlug: "task-3",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(3),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const res = await handleMcpRequest(initializeRequest(token));
      expect(res.status).toBe(200);
      const text = await res.text();
      // Runtime-spawned agents get their guidance from the role prompt.
      const body = JSON.parse(text) as { result?: { instructions?: string } };
      expect(body.result).toBeDefined();
      expect(body.result?.instructions).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("offers the unc skill install in initialize instructions for PAT clients", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const managerTask = await ensureManagerTask(db, {
        userId: s.userId,
        projectId: s.projectId,
      });
      const agent = await seedClientMcpAgent(db, {
        taskId: managerTask.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: agent.id,
        label: "Test PAT",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });

      const res = await handleMcpRequest(initializeRequest(pat.raw));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result?: { instructions?: string } };
      expect(body.result?.instructions).toBe(CLIENT_MCP_INSTRUCTIONS);
      expect(CLIENT_MCP_INSTRUCTIONS).toContain(UNC_SKILL_URL);
      expect(CLIENT_MCP_INSTRUCTIONS).toContain("skill named `unc`");
      expect(CLIENT_MCP_INSTRUCTIONS).toContain("only after the user agrees");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MCP pre-tool failure boundary", () => {
  it("masks authentication setup failures and retains CORS", async () => {
    const failure = new Error("Failed query: private-marker /srv/schema.ts params: secret-value");
    vi.spyOn(mcpAuth, "authenticateMcpSession").mockRejectedValueOnce(failure);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32603, message: "Internal server error" },
    });
  });
});
