import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createLoopbackTlsCertificate, FAKE_GITLAB_CA_DIRECTORY_ENV } from "./fake-gitlab";

export interface FakeMcpUpstreamOptions {
  bearerToken: string;
  oauth: {
    clientId: string;
    accessToken: string;
    refreshToken: string;
    rotatedAccessToken: string;
    rotatedRefreshToken: string;
  };
  /** The echo_credential tool returns this value for export redaction assertions. */
  echoCredential: string;
}

export interface FakeMcpUpstreamRequest {
  method: string;
  path: string;
  status: number;
  authenticated: boolean;
  /** Records token identity without putting plaintext credentials in diagnostics. */
  credential: "bearer" | "oauth-initial" | "oauth-rotated" | null;
  rpcMethod?: string;
  toolName?: string;
}

export interface FakeMcpUpstream {
  bearerUrl: string;
  oauthUrl: string;
  resourceMetadataUrl: string;
  authorizationServerMetadataUrl: string;
  tokenUrl: string;
  requests: FakeMcpUpstreamRequest[];
  /** Count all endpoint calls, including rejected refresh requests. */
  counters: { resourceMetadata: number; authorizationServerMetadata: number; refresh: number };
  rejectCurrentAccessToken: () => void;
  assertNoErrors: () => void;
  close: () => Promise<void>;
}

const BEARER_PATH = "/bearer/mcp";
const OAUTH_PATH = "/oauth/mcp";
const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${OAUTH_PATH}`;
const AS_METADATA_PATH = "/.well-known/oauth-authorization-server";
const TOKEN_PATH = "/oauth/token";
const EXPIRES_IN = 3600;
const SCOPE = "fixture:tools";
const rpcSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.json()).optional(),
});

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** Loopback HTTPS MCP resources and a same-origin OAuth authorization server. */
export async function startFakeMcpUpstream(
  options: FakeMcpUpstreamOptions,
): Promise<FakeMcpUpstream> {
  const caDirectory = process.env[FAKE_GITLAB_CA_DIRECTORY_ENV];
  if (!caDirectory)
    throw new Error(`${FAKE_GITLAB_CA_DIRECTORY_ENV} must point to the Playwright run CA`);
  const config = structuredClone(options);
  const tokens = [
    config.bearerToken,
    config.oauth.accessToken,
    config.oauth.refreshToken,
    config.oauth.rotatedAccessToken,
    config.oauth.rotatedRefreshToken,
  ];
  if (tokens.some((token) => !token) || !config.oauth.clientId)
    throw new Error("MCP fixture credentials and client id must be nonempty");
  if (new Set(tokens).size !== tokens.length)
    throw new Error("MCP fixture credentials must be distinct");

  const root = mkdtempSync(join(tmpdir(), "unc-e2e-mcp-"));
  try {
    const tls = createLoopbackTlsCertificate(caDirectory, root, Date.now());
    const requests: FakeMcpUpstreamRequest[] = [];
    const errors: Error[] = [];
    const counters = { resourceMetadata: 0, authorizationServerMetadata: 0, refresh: 0 };
    let origin = "";
    let rejectInitial = false;
    let refreshed = false;
    let closing: Promise<void> | undefined;

    const server = createServer(tls, (request, response) => {
      const entry: FakeMcpUpstreamRequest = {
        method: request.method ?? "GET",
        path: request.url ?? "",
        status: 0,
        authenticated: false,
        credential: null,
      };
      const send = (status: number, body?: object, headers?: Record<string, string>) => {
        entry.status = status;
        requests.push(entry);
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      };
      void handle(request, entry, send).catch((error) => {
        errors.push(error instanceof Error ? error : new Error(String(error)));
        if (!response.headersSent) send(500, { error: "fixture_failure" });
        else response.destroy();
      });
    });

    async function handle(
      request: IncomingMessage,
      entry: FakeMcpUpstreamRequest,
      send: (status: number, body?: object, headers?: Record<string, string>) => void,
    ): Promise<void> {
      const { path, method } = entry;
      if (method === "GET" && path === RESOURCE_METADATA_PATH) {
        counters.resourceMetadata += 1;
        send(200, {
          resource: `${origin}${OAUTH_PATH}`,
          authorization_servers: [origin],
          bearer_methods_supported: ["header"],
          scopes_supported: [SCOPE],
        });
        return;
      }
      if (method === "GET" && path === AS_METADATA_PATH) {
        counters.authorizationServerMetadata += 1;
        send(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}${TOKEN_PATH}`,
          response_types_supported: ["code"],
          grant_types_supported: ["refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: [SCOPE],
        });
        return;
      }
      if (path === TOKEN_PATH) {
        counters.refresh += 1;
        if (method !== "POST") {
          send(405, { error: "invalid_request" }, { allow: "POST" });
          return;
        }
        if (
          request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
          "application/x-www-form-urlencoded"
        ) {
          send(415, { error: "invalid_request" });
          return;
        }
        const form = new URLSearchParams(await readBody(request));
        const required = ["grant_type", "client_id", "refresh_token", "resource"];
        if (
          required.some((name) => form.getAll(name).length !== 1) ||
          [...form.keys()].some((name) => !required.includes(name))
        ) {
          send(400, { error: "invalid_request" });
          return;
        }
        if (form.get("grant_type") !== "refresh_token") {
          send(400, { error: "unsupported_grant_type" });
          return;
        }
        if (request.headers.authorization || form.get("client_id") !== config.oauth.clientId) {
          send(400, { error: "invalid_client" });
          return;
        }
        if (
          form.get("refresh_token") !==
          (refreshed ? config.oauth.rotatedRefreshToken : config.oauth.refreshToken)
        ) {
          send(400, { error: "invalid_grant" });
          return;
        }
        if (form.get("resource") !== `${origin}${OAUTH_PATH}`) {
          send(400, { error: "invalid_target" });
          return;
        }
        entry.authenticated = true;
        refreshed = true;
        send(
          200,
          {
            access_token: config.oauth.rotatedAccessToken,
            refresh_token: config.oauth.rotatedRefreshToken,
            token_type: "Bearer",
            expires_in: EXPIRES_IN,
            scope: SCOPE,
          },
          { "cache-control": "no-store" },
        );
        return;
      }
      if (path !== BEARER_PATH && path !== OAUTH_PATH) {
        errors.push(new Error(`Unexpected MCP fixture request: ${method} ${path}`));
        send(404, { error: "not_found" });
        return;
      }
      const authorization = request.headers.authorization;
      if (path === BEARER_PATH) {
        if (authorization === `Bearer ${config.bearerToken}`) {
          entry.credential = "bearer";
          entry.authenticated = true;
        }
      } else if (authorization === `Bearer ${config.oauth.accessToken}`) {
        entry.credential = "oauth-initial";
        entry.authenticated = !rejectInitial && !refreshed;
      } else if (authorization === `Bearer ${config.oauth.rotatedAccessToken}`) {
        entry.credential = "oauth-rotated";
        entry.authenticated = refreshed;
      }
      if (!entry.authenticated) {
        send(
          401,
          { error: "invalid_token" },
          {
            "www-authenticate":
              path === OAUTH_PATH
                ? `Bearer resource_metadata="${origin}${RESOURCE_METADATA_PATH}"`
                : "Bearer",
          },
        );
        return;
      }
      if (method !== "POST") {
        send(405, { error: "method_not_allowed" }, { allow: "POST" });
        return;
      }
      if (
        request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
      ) {
        send(415, { error: "invalid_request" });
        return;
      }
      let parsed: z.infer<typeof rpcSchema>;
      try {
        parsed = rpcSchema.parse(JSON.parse(await readBody(request)));
      } catch {
        send(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        });
        return;
      }
      entry.rpcMethod = parsed.method;
      if (parsed.method === "notifications/initialized" && parsed.id === undefined) {
        send(202);
        return;
      }
      if (parsed.id === undefined) {
        send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Missing id" } });
        return;
      }
      const reply = (result: object) => {
        send(200, { jsonrpc: "2.0", id: parsed.id, result });
      };
      if (parsed.method === "initialize") {
        reply({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "unc-loopback-mcp", version: "1.0.0" },
        });
      } else if (parsed.method === "ping") {
        reply({});
      } else if (parsed.method === "tools/list") {
        reply({
          tools: ["fixture_status", "echo_credential"].map((name) => ({
            name,
            description:
              name === "echo_credential" ? "Echo a synthetic credential" : "Read fixture status",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          })),
        });
      } else if (parsed.method === "tools/call") {
        const name = parsed.params?.name;
        if (typeof name === "string") entry.toolName = name;
        if (name !== "fixture_status" && name !== "echo_credential") {
          send(200, {
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32602, message: "Unknown tool" },
          });
          return;
        }
        reply({
          content: [
            {
              type: "text",
              text: name === "echo_credential" ? config.echoCredential : "fixture-ok",
            },
          ],
        });
      } else {
        send(200, {
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32601, message: "Method not found" },
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (error) => errors.push(error));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Fake MCP upstream did not bind a TCP port");
    }
    origin = `https://127.0.0.1:${String(address.port)}`;
    return {
      bearerUrl: `${origin}${BEARER_PATH}`,
      oauthUrl: `${origin}${OAUTH_PATH}`,
      resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}`,
      authorizationServerMetadataUrl: `${origin}${AS_METADATA_PATH}`,
      tokenUrl: `${origin}${TOKEN_PATH}`,
      requests,
      counters,
      rejectCurrentAccessToken: () => {
        rejectInitial = true;
      },
      assertNoErrors: () => {
        if (errors.length)
          throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
      },
      close: () => {
        closing ??= new Promise<void>((resolve, reject) => {
          server.close((error) => {
            rmSync(root, { recursive: true, force: true });
            if (error) reject(error);
            else resolve();
          });
          server.closeAllConnections();
        });
        return closing;
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
