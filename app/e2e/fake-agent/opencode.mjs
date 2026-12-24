#!/usr/bin/env node
/* oxlint-disable -- executable protocol fixture decodes intentionally dynamic JSON */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createScriptedAgent, mcpHandshake } from "./scripted-agent.mjs";
import { startHeartbeat } from "./heartbeat.mjs";
const initialPpid = process.ppid;
// Provider inventory starts with a filtered environment, outside any agent checkout.
if (!process.env.UNC_E2E_FAKE_AGENT_DIR) {
  const fixtureRoot = await readFile(
    new URL("opencode-fixture-root", import.meta.url),
    "utf8",
  ).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (fixtureRoot) process.env.UNC_E2E_FAKE_AGENT_DIR = fixtureRoot;
}
const root = process.env.UNC_E2E_FAKE_AGENT_DIR;
const configured = Boolean(process.env.OPENCODE_CONFIG_DIR && root);
const clients = new Set();
const RESPONSE_CHUNK_SIZE = 50;
const RESPONSE_CHUNK_DELAY_MS = 325;
const {
  store,
  sessions,
  sessionContext,
  sessionFile,
  loadSession,
  selectSession,
  persistStore,
  ordinaryMessage,
  recordAudit,
  recordTurn,
  runTurn,
  runStep,
  withAuditLock,
  atomicJson,
  readJson,
  identity,
} = await createScriptedAgent({
  configured,
  configIdentity: process.env.OPENCODE_CONFIG_DIR,
  readPrompt: async () => (await readOpencodeConfig())?.agent?.primary?.prompt,
  mcpEndpoint,
  status,
  emitResponse,
  broadcastPayload,
});
function frame(payload) {
  return `data: ${JSON.stringify({ payload })}\n\n`;
}

function broadcastPayload(type, properties = {}) {
  const value = frame({ type, properties });
  for (const response of clients) response.write(value);
  return value;
}

function status(type) {
  return broadcastPayload("session.status", { sessionID: store.id, status: { type } });
}

async function emitResponse(text, tokens = 100) {
  status("busy");
  const message = ordinaryMessage("assistant", text);
  const messageID = message.info.id;
  const [part] = message.parts;
  // OpenCode announces the in-flight assistant message and its text part
  // before streaming; reasoning deltas share `field: "text"`, so the part
  // announcement is what marks these deltas as reply text.
  broadcastPayload("message.updated", {
    sessionID: store.id,
    info: { ...message.info, finish: null, time: { created: message.info.time.created } },
  });
  broadcastPayload("message.part.updated", { sessionID: store.id, part: { ...part, text: "" } });
  for (let offset = 0; offset < text.length; offset += RESPONSE_CHUNK_SIZE) {
    broadcastPayload("message.part.delta", {
      sessionID: store.id,
      messageID,
      partID: part.id,
      field: "text",
      delta: text.slice(offset, offset + RESPONSE_CHUNK_SIZE),
    });
    if (offset + RESPONSE_CHUNK_SIZE < text.length) {
      await new Promise((done) => setTimeout(done, RESPONSE_CHUNK_DELAY_MS));
    }
  }
  broadcastPayload("message.part.updated", { sessionID: store.id, part });
  const count = Number(tokens);
  const usage = {
    input: Math.max(0, count - 20),
    output: 20,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    total: count,
  };
  message.info.tokens = usage;
  await persistStore();
  broadcastPayload("session.updated", { info: { id: store.id, tokens: usage } });
  broadcastPayload("message.updated", {
    sessionID: store.id,
    info: message.info,
  });
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(response, statusCode, value) {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function inputText(body) {
  return Array.isArray(body?.parts)
    ? body.parts
        .filter((part) => part?.type === "text")
        .map((part) => part.text ?? "")
        .join("\n")
    : "";
}

// Real opencode replaces `{env:VAR}` in the config text before parsing it.
// The runtime writes MCP header values that way, so they stay off disk.
async function readOpencodeConfig() {
  const text = await readFile(join(process.env.OPENCODE_CONFIG_DIR, "opencode.json"), "utf8");
  return JSON.parse(text.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] ?? ""));
}

// Real opencode sends the `headers` of its MCP entry, which carry the runtime
// proxy's per-agent bearer.
async function mcpEndpoint(alias = "unc") {
  try {
    const config = await readOpencodeConfig();
    const entry = Object.hasOwn(config?.mcp ?? {}, alias) ? config.mcp[alias] : undefined;
    if (entry?.enabled === false) return null;
    if (typeof entry?.url === "string") return { url: entry.url, headers: entry.headers ?? {} };
  } catch {}
  if (alias === "unc" && process.env.UNC_MCP_PROXY_URL)
    return {
      url: `${process.env.UNC_MCP_PROXY_URL.replace(/\/$/, "")}/mcp`,
      headers: process.env.UNC_MCP_PROXY_TOKEN
        ? { authorization: `Bearer ${process.env.UNC_MCP_PROXY_TOKEN}` }
        : {},
    };
  throw new Error(`the ${alias} MCP proxy URL is absent`);
}

let mcpStartup;
let mcpStatus = "failed";
function ensureMcpStartup() {
  mcpStartup ??= (async () => {
    try {
      const endpoint = await mcpEndpoint();
      if (!endpoint) {
        mcpStatus = "disabled";
        return;
      }
      await mcpHandshake(endpoint);
      mcpStatus = "connected";
    } catch {
      mcpStatus = "failed";
    }
  })();
  return mcpStartup;
}

async function summarize(response) {
  const arm = store.compactionArms.shift();
  if (!arm) {
    await recordAudit("POST", `/session/${store.id}/summarize`, {
      sessionId: store.id,
      statusCode: 503,
    });
    response.writeHead(503).end("no scripted compaction is armed");
    await recordTurn({
      index: -1,
      matcher: "summarize",
      input: "",
      steps: [],
      toolCalls: [],
      error: "no scripted compaction is armed",
    });
    return;
  }
  await recordAudit("POST", `/session/${store.id}/summarize`, {
    sessionId: store.id,
    statusCode: 204,
  });
  response.writeHead(204).end();
  setImmediate(async () => {
    if (arm.gate) {
      status("idle");
      await runStep({ type: "awaitsRelease", name: arm.gate, timeoutMs: 120000 }, {});
    }
    const id = `cmp-${++store.compactionCounter}`;
    const base = {
      id,
      sessionID: store.id,
      role: "assistant",
      mode: "compaction",
      summary: true,
      error: null,
    };
    broadcastPayload("message.updated", { sessionID: store.id, info: { ...base, finish: null } });
    const completed = {
      info: {
        ...base,
        finish: "stop",
        tokens: {
          input: arm.tokensAfter,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
          total: arm.tokensAfter,
        },
      },
      parts: [],
    };
    store.messages.push(completed);
    await persistStore();
    broadcastPayload("message.updated", { sessionID: store.id, info: completed.info });
    if (arm.duplicateCompleted)
      broadcastPayload("message.updated", { sessionID: store.id, info: completed.info });
  });
}

const stopHeartbeat = startHeartbeat(() => broadcastPayload("server.heartbeat", {}));

const parentWatch = setInterval(() => {
  if (process.ppid !== initialPpid) void shutdown("parent-exit");
}, 250);
parentWatch.unref();

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/global/health")
      return sendJson(response, 200, { healthy: true });
    if (request.method === "GET" && url.pathname === "/provider")
      return sendJson(response, 200, {
        connected: ["fake"],
        all: [
          {
            id: "fake",
            models: {
              scripted: { id: "scripted", limit: { context: 100000, output: 10000 }, variants: {} },
            },
          },
        ],
      });
    if (request.method === "GET" && url.pathname === "/provider/auth")
      return sendJson(response, 200, {});
    if (request.method === "GET" && url.pathname === "/experimental/session" && root) {
      const directory = join(root, "sessions");
      const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const recorded = await Promise.all(
        entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
          .map((entry) => readJson(join(directory, entry.name), null)),
      );
      return sendJson(
        response,
        200,
        recorded
          .filter(Boolean)
          .map(({ id, directory, createdAt }) => ({ id, directory, time: { created: createdAt } })),
      );
    }
    if (request.method === "GET" && url.pathname === "/mcp") {
      await ensureMcpStartup();
      return sendJson(response, 200, { unc: { status: mcpStatus } });
    }
    if (request.method === "GET" && url.pathname === "/global/event") {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.flushHeaders();
      // Like opencode, the stream opens with `server.connected`; the runtime
      // answers it with a title PATCH whose `session.updated` echo proves
      // the subscription before it announces the agent idle.
      response.write(frame({ type: "server.connected", properties: {} }));
      clients.add(response);
      request.on("close", () => clients.delete(response));
      return;
    }
    if (request.method === "POST" && url.pathname === "/session") {
      const id = `ses_${randomUUID().replaceAll("-", "")}`;
      const created = {
        id,
        directory: process.cwd(),
        createdAt: Date.now(),
        title: `New session - ${new Date().toISOString()}`,
        messages: [],
        compactionArms: [],
        compactionCounter: 0,
      };
      sessions.set(id, created);
      await atomicJson(sessionFile(id), created);
      await selectSession(id);
      await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 200 });
      return sendJson(response, 200, { id, title: created.title });
    }
    const sessionRoute = /^\/session\/([^/]+)(?:\/(message|prompt_async|summarize|abort))?$/.exec(
      url.pathname,
    );
    if (sessionRoute) {
      const [, id, action] = sessionRoute;
      const selected = await loadSession(id);
      if (!selected) {
        await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 404 });
        return sendJson(response, 404, { error: "unknown session" });
      }
      if (!action && request.method === "DELETE") {
        await rm(sessionFile(id));
        sessions.delete(id);
        await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 200 });
        return sendJson(response, 200, true);
      }
      return await sessionContext.run(selected, async () => {
        if (!action && (request.method === "GET" || request.method === "PATCH")) {
          if (request.method === "PATCH") {
            const patch = await bodyJson(request);
            store.title = patch.title ?? store.title;
            await persistStore();
            broadcastPayload("session.updated", { info: { id, title: store.title } });
          }
          await selectSession(id);
          await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 200 });
          return sendJson(response, 200, {
            id,
            ...(store.title === undefined ? {} : { title: store.title }),
          });
        }
        if (action === "message" && request.method === "GET") {
          await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 200 });
          return sendJson(response, 200, store.messages);
        }
        if (action === "prompt_async" && request.method === "POST") {
          await ensureMcpStartup();
          const input = inputText(await bodyJson(request));
          ordinaryMessage("user", input);
          await persistStore();
          await recordAudit(request.method, url.pathname, {
            promptText: input,
            sessionId: id,
            statusCode: 204,
          });
          response.writeHead(204).end();
          setImmediate(() => void runTurn(input));
          return;
        }
        if (action === "summarize" && request.method === "POST") return void summarize(response);
        if (action === "abort" && request.method === "POST") {
          await recordAudit(request.method, url.pathname, { sessionId: id, statusCode: 200 });
          return sendJson(response, 200, { ok: true });
        }
        return sendJson(response, 404, { error: "not found" });
      });
    }
    if (request.method === "POST" && url.pathname === "/instance/dispose") {
      await recordAudit(request.method, url.pathname);
      return sendJson(response, 200, { ok: true });
    }
    if (
      request.method === "POST" &&
      (/^\/permission\/[^/]+\/reply$/.test(url.pathname) ||
        /^\/question\/[^/]+\/(reply|reject)$/.test(url.pathname))
    )
      return sendJson(response, 200, { ok: true });
    sendJson(response, 404, { error: "not found" });
  } catch (error) {
    sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

await recordAudit("PROCESS", "/process/start", {
  promptText: configured ? (await readOpencodeConfig())?.agent?.primary?.prompt : undefined,
});
const startupFailure = await withAuditLock(async () => {
  const path = identity ? join(root, "startup-failures", `${identity}.json`) : null;
  const failure = await readJson(path, null);
  if (!failure || failure.count <= 0) return null;
  await atomicJson(path, { ...failure, count: failure.count - 1 });
  return failure;
});
if (startupFailure) {
  await recordAudit("PROCESS", "/process/exit", {
    reason: "startup-failure",
    exitCode: startupFailure.exitCode,
  });
  process.exit(startupFailure.exitCode);
}

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write(`opencode server listening on http://127.0.0.1:${address.port}\n`);
});

let shuttingDown = false;

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(parentWatch);
  stopHeartbeat();
  try {
    await recordAudit("PROCESS", "/process/exit", { reason });
  } finally {
    for (const client of clients) client.destroy();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 250).unref();
  }
}

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => void shutdown(signal));
}
