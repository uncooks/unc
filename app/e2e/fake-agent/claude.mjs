#!/usr/bin/env node
/* oxlint-disable -- executable protocol fixture decodes intentionally dynamic JSON */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { appendFile, mkdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createScriptedAgent, mcpHandshake } from "./scripted-agent.mjs";

const initialPpid = process.ppid;
const args = process.argv.slice(2);
const argument = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
// Runtime usage probes have no task prompt or MCP configuration.
if (!argument("--mcp-config")) {
  process.stdout.write("Scripted Claude has no provider usage account.\n");
  process.exit(0);
}
const cwd = await realpath(process.cwd());
const config = process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, ".claude");
const sessionDirectory = join(config, "projects", cwd.replace(/[\/._]/g, "-"));
const resumedId = argument("--resume");
const sessionId = resumedId ?? randomUUID();
const sessionPath = join(sessionDirectory, `${sessionId}.jsonl`);
await mkdir(sessionDirectory, { recursive: true });
// A resumed session is the runtime's rewritten copy. Never synthesize its history.
const inheritedMessages = resumedId
  ? (await readFile(sessionPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  : [];
if (!resumedId) await appendFile(sessionPath, "", { flag: "wx" });

// On native resume, Claude invokes matching SessionStart command hooks after
// reading the transcript. Run the command from this child instead of forging
// the runtime's receipt; the runtime checks ancestry as well as event fields.
if (resumedId && argument("--settings")) {
  const settings = JSON.parse(await readFile(argument("--settings"), "utf8"));
  const event = JSON.stringify({
    hook_event_name: "SessionStart",
    source: "resume",
    session_id: sessionId,
    cwd,
    transcript_path: sessionPath,
  });
  for (const entry of settings.hooks?.SessionStart ?? []) {
    if (entry.matcher !== "resume") continue;
    for (const hook of entry.hooks ?? []) {
      if (hook.type !== "command" || typeof hook.command !== "string") continue;
      await new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", ["-c", hook.command], {
          cwd,
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.once("error", reject);
        child.stdin.once("error", reject);
        child.once("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Scripted Claude SessionStart hook failed (${String(code)})`));
        });
        child.stdin.end(event);
      });
    }
  }
}

let input = "";
let incoming = "";
let pasting = false;
let busy = false;
let lastResponse = "";
let shuttingDown = false;
let ready = false;
let queue = Promise.resolve();
let jsonlSave = Promise.resolve();
const separator = "─".repeat(60);
function render() {
  if (!ready) return;
  process.stdout.write(
    `\x1b[2J\x1b[H${busy ? "✻ Working…\r\n" : lastResponse ? `● ${lastResponse}\r\n` : ""}${separator}\r\n❯ ${input.replaceAll("\r", "").replaceAll("\n", "\r\n")}\r\n${separator}\r\n`,
  );
}
function writeJsonl(record) {
  const row = {
    uuid: randomUUID(),
    sessionId,
    cwd,
    timestamp: new Date().toISOString(),
    ...record,
  };
  jsonlSave = jsonlSave.then(() => appendFile(sessionPath, `${JSON.stringify(row)}\n`));
  return jsonlSave;
}
async function mcpEndpoint(alias = "unc") {
  const path = argument("--mcp-config");
  if (!path) throw new Error("Claude fake requires --mcp-config");
  const config = JSON.parse(await readFile(path, "utf8"));
  const endpoint = Object.hasOwn(config.mcpServers ?? {}, alias)
    ? config.mcpServers[alias]
    : undefined;
  if (!endpoint?.url) throw new Error(`Claude MCP endpoint ${alias} is missing`);
  return {
    url: endpoint.url,
    headers: Object.fromEntries(
      Object.entries(endpoint.headers ?? {}).map(([name, value]) => [
        name,
        value.replace(/\$\{([^}]+)\}/g, (_, variable) => process.env[variable] ?? ""),
      ]),
    ),
  };
}
async function status(type) {
  if (type === "idle") {
    await writeJsonl({ type: "system", subtype: "turn_duration", durationMs: 1 });
    busy = false;
  } else busy = true;
  render();
}
async function emitResponse(text, tokens = 100) {
  lastResponse = text;
  await agent.ordinaryMessage("assistant", text);
  await writeJsonl({
    type: "assistant",
    message: {
      id: `msg_${randomUUID()}`,
      role: "assistant",
      model: "scripted",
      content: [{ type: "text", text }],
      usage: {
        input_tokens: Math.max(0, tokens - 20),
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      stop_reason: "end_turn",
    },
  });
  // Responses reach the PTY even when the turn remains busy at a test gate.
  process.stdout.write(`● ${text.replaceAll("\n", "\r\n")}\r\n`);
  render();
}
const agent = await createScriptedAgent({
  configured: Boolean(process.env.UNC_E2E_FAKE_AGENT_DIR),
  readPrompt: async () => readFile(argument("--system-prompt-file"), "utf8"),
  mcpEndpoint,
  status,
  emitResponse,
  broadcastPayload: () => {
    throw new Error("OpenCode-only scripted event in a Claude program");
  },
});
const session = {
  id: sessionId,
  messages: inheritedMessages
    .filter((row) => row.message)
    .map((row) => ({
      info: { id: row.uuid, role: row.type, sessionID: sessionId },
      parts:
        typeof row.message.content === "string"
          ? [{ type: "text", text: row.message.content }]
          : row.message.content,
    })),
  inheritedMessages,
};
agent.sessions.set(sessionId, session);
await agent.selectSession(sessionId);
await agent.atomicJson(
  join(process.env.UNC_E2E_FAKE_AGENT_DIR, "claude-sessions", `${sessionId}.json`),
  {
    sessionId,
    sessionPath,
    cwd,
    resumedId: resumedId ?? null,
    inheritedMessages,
  },
);
await agent.recordAudit("PROCESS", "/process/start", {
  sessionId,
  sessionPath,
  cwd,
  resumed: Boolean(resumedId),
});
if (resumedId)
  await agent.recordAudit("CLAUDE", "/session/resume", { sessionId, sessionPath, cwd });

async function submit(text) {
  busy = true;
  render();
  await agent.sessionContext.run(session, async () => {
    agent.ordinaryMessage("user", text);
    await writeJsonl({ type: "user", message: { role: "user", content: text } });
    await agent.persistStore();
    await agent.recordAudit("POST", `/session/${sessionId}/prompt_async`, {
      sessionId,
      promptText: text,
      statusCode: 204,
    });
    await agent.runTurn(text);
  });
}
function consume() {
  while (incoming.length > 0) {
    if (incoming.startsWith("\x1b[200~")) {
      incoming = incoming.slice(6);
      pasting = true;
      continue;
    }
    if (incoming.startsWith("\x1b[201~")) {
      incoming = incoming.slice(6);
      pasting = false;
      render();
      continue;
    }
    if (incoming.startsWith("\x1b")) {
      if (["\x1b[200~", "\x1b[201~"].some((prefix) => prefix.startsWith(incoming))) break;
      const escape = /^\x1b\[[0-9;?]*[a-zA-Z~]/.exec(incoming);
      incoming = incoming.slice(escape?.[0].length ?? 1);
      continue;
    }
    const char = incoming[0];
    incoming = incoming.slice(1);
    if ((char === "\r" || char === "\n") && !pasting) {
      const submitted = input.trim();
      input = "";
      if (submitted) {
        busy = true;
        render();
        queue = queue
          .then(() => submit(submitted))
          .catch(async (error) => {
            await agent.recordAudit("ERROR", "/composer/submit", { error: String(error) });
            console.error(error);
            process.exitCode = 1;
            void shutdown("submit-error");
          });
      } else render();
    } else if (char === "\x7f" || char === "\b") {
      input = input.slice(0, -1);
      render();
    } else if (char === "\x15") {
      input = "";
      render();
    } else if (char === "\x03") {
      input = "";
      render();
    } else {
      input += char;
    }
  }
  render();
}
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(parentWatch);
  try {
    await jsonlSave;
    await agent.recordAudit("PROCESS", "/process/exit", { reason, sessionId });
  } finally {
    process.exit(process.exitCode ?? 0);
  }
}
const parentWatch = setInterval(() => {
  if (process.ppid !== initialPpid) void shutdown("parent-exit");
}, 250);
parentWatch.unref();
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => void shutdown(signal));
process.stdin.setEncoding("utf8");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  incoming += chunk;
  consume();
});
process.stdin.resume();
ready = true;
process.stdout.write("\x1b[?2004h");
render();

void mcpEndpoint()
  .then(mcpHandshake)
  .catch(() => {});
