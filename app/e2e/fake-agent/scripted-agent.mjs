/* oxlint-disable -- executable protocol fixture decodes intentionally dynamic JSON */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  access,
  appendFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
const exec = promisify(execFile);

function parseRpcResponse(text, id) {
  try {
    return JSON.parse(text);
  } catch {
    const events = text.split(/\r?\n\r?\n/);
    for (const event of events) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      const body = JSON.parse(data);
      if (id === undefined || body.id === id) return body;
    }
    throw new Error("MCP response has no JSON-RPC result");
  }
}

const handshakes = new Map();

/** Discover real unc tools without consuming a scripted turn. */
export function mcpHandshake(endpoint) {
  const previous = handshakes.get(endpoint.url) ?? Promise.resolve();
  const attempt = previous
    .catch(() => {})
    .then(async () => {
      const signal = AbortSignal.timeout(5000);
      const headers = new Headers(endpoint.headers);
      headers.set("content-type", "application/json");
      headers.set("accept", "application/json, text/event-stream");
      headers.set("mcp-protocol-version", "2024-11-05");
      async function send(method, params, notification = false) {
        const id = notification ? undefined : randomUUID();
        const response = await fetch(endpoint.url, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            ...(params === undefined ? {} : { params }),
          }),
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`MCP ${method} HTTP ${response.status}`);
        if (notification && !text.trim()) return;
        const body = parseRpcResponse(text, id);
        if (body?.error || (!notification && (body?.id !== id || !body?.result)))
          throw new Error(`MCP ${method} failed`);
        if (method === "initialize") {
          const session = response.headers.get("mcp-session-id");
          if (session) headers.set("mcp-session-id", session);
          if (typeof body.result.protocolVersion !== "string")
            throw new Error("MCP initialize has no protocol version");
          headers.set("mcp-protocol-version", body.result.protocolVersion);
        }
        return body?.result;
      }
      await send("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "unc-scripted-agent", version: "1.0.0" },
      });
      await send("notifications/initialized", undefined, true);
      const result = await send("tools/list", {});
      if (
        !Array.isArray(result?.tools) ||
        result.tools.length === 0 ||
        result.tools.some((tool) => typeof tool?.name !== "string")
      )
        throw new Error("MCP tools/list returned no valid tools");
      return result;
    });
  handshakes.set(endpoint.url, attempt);
  void attempt
    .finally(() => {
      if (handshakes.get(endpoint.url) === attempt) handshakes.delete(endpoint.url);
    })
    .catch(() => {});
  return attempt;
}

/** Script state, tool calls and audit are shared by the protocol adapters. */
export async function createScriptedAgent(options) {
  const {
    configured,
    configIdentity,
    readPrompt,
    mcpEndpoint,
    status,
    emitResponse,
    broadcastPayload,
  } = options;
  const root = process.env.UNC_E2E_FAKE_AGENT_DIR;
  const cwd = process.cwd();
  const errorDetails = {
    overloaded: { name: "APIError", statusCode: 529, message: "scripted overload" },
    rate_limited: { name: "APIError", statusCode: 429, message: "scripted rate limit" },
    quota_exceeded: { name: "APIError", statusCode: 429, message: "Usage limit exceeded" },
    auth_failure: { name: "ProviderAuthError", statusCode: 401, message: "bad key" },
    network: { name: "APIError", statusCode: 500, message: "scripted transport failure" },
    context_exhausted: {
      name: "ContextOverflowError",
      statusCode: 413,
      message: "request_too_large",
    },
    insufficient_credits: {
      name: "APIError",
      statusCode: 402,
      message: "scripted credit exhaustion",
    },
    // 418 classifies to no kind and `APIError` declines, so the message decides:
    // "biological risk" is the policy-refusal phrase in `error_classify.rs`.
    policy_refusal: {
      name: "APIError",
      statusCode: 418,
      message: "scripted biological risk",
    },
    unknown: { name: "UnknownError", statusCode: 418, message: "something weird" },
  };

  async function branchName() {
    if (!configured) return null;
    const override = process.env.UNC_E2E_FAKE_AGENT_BRANCH;
    if (override) return override;
    try {
      const gitBranch = (await exec("git", ["branch", "--show-current"], { cwd })).stdout.trim();
      if (gitBranch) return gitBranch;
      // A validator reviewing a Result sits detached at its commit, even from
      // spawn; it remains the agent of the last branch its worktree left.
      const moves = (await exec("git", ["reflog", "--format=%gs"], { cwd })).stdout.split("\n");
      for (const move of moves) {
        const left = /^checkout: moving from (\S+) to /.exec(move)?.[1];
        if (!left) continue;
        const isBranch = await exec(
          "git",
          ["show-ref", "--verify", "--quiet", `refs/heads/${left}`],
          {
            cwd,
          },
        ).then(
          () => true,
          () => false,
        );
        if (isBranch) return left;
      }
    } catch {}
    try {
      const binding = JSON.parse(
        await readFile(
          join(root, "agent-bindings", `${basename(process.env.UNC_AGENT_DIR ?? "")}.json`),
          "utf8",
        ),
      );
      if (
        typeof binding.identity !== "string" ||
        !(await readFile(join(root, "programs", `${binding.identity}.json`), "utf8"))
      )
        throw new Error("Invalid task-bound scripted program");
      return binding.identity;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      const prompt = await readPrompt();
      const handle =
        /\bUNC_E2E_FAKE_AGENT_BRANCH=([A-Za-z0-9_-]+)/.exec(prompt)?.[1] ??
        /\bYou are @([A-Za-z0-9_-]+)/.exec(prompt)?.[1];
      if (handle) {
        const programs = await readdir(join(root, "programs"), { recursive: true });
        const suffix = `/${handle.toLowerCase()}.json`;
        const matches = programs.filter(
          (entry) => entry === `${handle.toLowerCase()}.json` || entry.endsWith(suffix),
        );
        if (matches.length === 1) return matches[0].slice(0, -".json".length);
      }
    } catch {}
    try {
      // Repo-less agents all run in a directory named `scratch`, so the full cwd keys the mapping.
      const mapping = join(root, "agent-branches", createHash("sha256").update(cwd).digest("hex"));
      try {
        return (await readFile(mapping, "utf8")).trim() || null;
      } catch {}
      const programs = (await readdir(join(root, "programs"), { recursive: true }))
        .filter((entry) => entry.endsWith(".json"))
        .map((entry) => entry.slice(0, -".json".length));
      const assigned = new Set();
      try {
        for (const entry of await readdir(join(root, "agent-branches"))) {
          assigned.add((await readFile(join(root, "agent-branches", entry), "utf8")).trim());
        }
      } catch {}
      const available = programs.filter((candidate) => !assigned.has(candidate));
      const selected =
        available.find((candidate) => candidate.endsWith("/coordinator")) ?? available[0];
      if (!selected) return null;
      await mkdir(dirname(mapping), { recursive: true });
      await writeFile(mapping, `${selected}\n`, { flag: "wx" });
      return selected;
    } catch {
      return null;
    }
  }

  const branch = await branchName();
  // Config directories identify the agent even when its worktree branch changes.
  const configIdentityPath =
    configured && configIdentity
      ? join(
          root,
          "config-identities",
          `${createHash("sha256").update(configIdentity).digest("hex")}.json`,
        )
      : null;
  const worktreeIdentityPath = configured
    ? join(root, "worktree-identities", `${createHash("sha256").update(cwd).digest("hex")}.json`)
    : null;
  const aliasPath = (name) => join(root, "aliases", `${name}.json`);
  const identity = branch
    ? String(
        (await readJson(configIdentityPath, null))?.identity ??
          (await readJson(worktreeIdentityPath, null))?.identity ??
          (await readJson(aliasPath(branch), null))?.identity ??
          branch.replace(/-followup-\d+$/, ""),
      )
    : null;
  if (identity) {
    await atomicJson(configIdentityPath, { identity });
    await atomicJson(worktreeIdentityPath, { identity });
    await atomicJson(aliasPath(branch), { identity });
  }
  const agentPath = identity ? join(root, "agents", `${identity}.json`) : null;
  const agentState = await readJson(agentPath, {});
  if (identity) await atomicJson(agentPath, { ...agentState, branch, pid: process.pid });
  const programPath = identity ? join(root, "programs", `${identity}.json`) : null;
  const turnsPath = identity ? join(root, "turns", `${identity}.jsonl`) : null;
  const auditPath = identity ? join(root, "audit", `${identity}.jsonl`) : null;
  const auditLockPath = identity ? join(root, "audit-locks", `${identity}.lock`) : null;

  async function readJson(path, fallback) {
    if (!path) return fallback;
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return fallback;
      throw error;
    }
  }

  async function atomicJson(path, value) {
    if (!path) return;
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${String(Date.now())}.${Math.random().toString(16).slice(2)}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temporary, path);
  }

  async function withAuditLock(action) {
    if (!auditLockPath) return action();
    await mkdir(dirname(auditLockPath), { recursive: true });
    const deadline = Date.now() + 5_000;
    while (true) {
      try {
        await mkdir(auditLockPath);
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw new Error(`audit lock timed out: ${branch}`);
        await new Promise((done) => setTimeout(done, 10));
      }
    }
    try {
      return await action();
    } finally {
      await rm(auditLockPath, { recursive: true, force: true });
    }
  }

  let auditSave = Promise.resolve();

  function recordAudit(method, path, fields = {}) {
    if (!auditPath) return Promise.resolve(null);
    const save = async () =>
      withAuditLock(async () => {
        await mkdir(dirname(auditPath), { recursive: true });
        let sequence = 1;
        try {
          const records = (await readFile(auditPath, "utf8"))
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
          sequence = Math.max(0, ...records.map((record) => Number(record.sequence) || 0)) + 1;
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
        const currentBranch = await branchName();
        const selectedAgent = await readJson(agentPath, {});
        if (selectedAgent.pid === process.pid) {
          await atomicJson(aliasPath(currentBranch), { identity });
          await atomicJson(agentPath, { ...selectedAgent, branch: currentBranch });
        }
        const record = {
          branch: currentBranch,
          identity,
          pid: process.pid,
          sequence,
          method,
          path,
          ...fields,
        };
        await appendFile(auditPath, `${JSON.stringify(record)}\n`);
        return record;
      });
    const result = auditSave.then(save, save);
    auditSave = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  const program = await readJson(programPath, { version: 1, turns: [] });
  const programStatePath = identity ? join(root, "program-state", `${identity}.json`) : null;
  const programState = await readJson(programStatePath, { bag: {}, consumed: [] });
  await atomicJson(programStatePath, programState);
  const sessionContext = new AsyncLocalStorage();
  const sessions = new Map();
  const store = new Proxy(
    {},
    {
      get: (_, key) =>
        key === "bag" || key === "consumed" ? programState[key] : sessionContext.getStore()[key],
      set: (_, key, value) => {
        if (key === "bag" || key === "consumed") programState[key] = value;
        else sessionContext.getStore()[key] = value;
        return true;
      },
    },
  );
  const sessionFile = (id) => (root ? join(root, "sessions", `${id}.json`) : null);
  async function loadSession(id) {
    if (!sessions.has(id)) {
      const saved = await readJson(sessionFile(id), null);
      if (!saved) return null;
      sessions.set(id, saved);
    }
    return sessions.get(id);
  }
  async function selectSession(id) {
    await atomicJson(agentPath, { branch: await branchName(), sessionId: id, pid: process.pid });
  }
  let storeSave = Promise.resolve();
  function persistStore() {
    const current = sessionContext.getStore();
    storeSave = storeSave.then(async () => {
      await atomicJson(programStatePath, programState);
      await atomicJson(sessionFile(current.id), current);
    });
    return storeSave;
  }
  function ordinaryMessage(role, text, extra = {}) {
    const id = `msg-${randomUUID()}`;
    const info = {
      id,
      sessionID: store.id,
      role,
      time: { created: Date.now() },
      ...(role === "user"
        ? { agent: "primary", model: { providerID: "fake", modelID: "scripted" } }
        : {
            parentID: store.lastUserId,
            time: { created: Date.now(), completed: Date.now() },
            modelID: "scripted",
            providerID: "fake",
            mode: "primary",
            agent: "primary",
            path: { cwd, root: cwd },
            cost: 0,
            finish: "stop",
          }),
      ...extra,
    };
    const row = {
      info,
      parts: [
        { id: `prt-${randomUUID()}`, sessionID: store.id, messageID: id, type: "text", text },
      ],
    };
    store.messages.push(row);
    if (role === "user") store.lastUserId = id;
    return row;
  }

  function resolveTurn(input) {
    const consumed = new Set(store.consumed);
    let index = program.turns.findIndex((turn, candidate) => {
      if ((consumed.has(candidate) && turn.repeat !== true) || !turn.matcher) return false;
      return new RegExp(turn.matcher.source, turn.matcher.flags).test(input);
    });
    if (index < 0) {
      index = program.turns.findIndex(
        (turn, candidate) => !consumed.has(candidate) && !turn.matcher,
      );
    }
    if (index < 0) return { index: -1, matcher: "fallback", steps: [] };
    const turn = program.turns[index];
    if (turn.repeat !== true) store.consumed.push(index);
    return {
      index,
      matcher: turn.matcher ? `/${turn.matcher.source}/${turn.matcher.flags}` : "positional",
      steps: turn.steps,
    };
  }

  function parseMcpText(body, name, args, machine = false) {
    if (body?.error) throw new Error(body.error.message ?? "MCP request failed");
    if (body?.result?.isError) throw new Error(body.result.content?.[0]?.text ?? "MCP tool failed");
    const text = body?.result?.content?.find((item) => item.type === "text")?.text;
    if (text === undefined) return body?.result;
    if (machine) {
      try {
        return JSON.parse(text.replace(/^version: [^\r\n]+\r?\n(?:\r?\n)?/, ""));
      } catch {
        return text;
      }
    }
    const first = text.split("\n")[0];
    const fields = first.split("\t");
    const canonical = (value) => /^unc:\/\/[^\s/]+\/(?:[a-z_]+\/)[^\s]+$/.test(value);
    const requireRef = (value) => {
      if (!canonical(value)) throw new Error(`Invalid MCP ${name} ref: ${value}`);
      return value;
    };
    if (["create_todo", "assign", "ask_agent", "raise_blocker", "ask_user"].includes(name)) {
      const match = /^#([1-9]\d*)(?:\tqueued)?$/.exec(first);
      if (!match || !Number.isSafeInteger(Number(match[1])))
        throw new Error(`Invalid MCP ${name} todo receipt: ${text}`);
      return { id: Number(match[1]), ...(fields[1] === "queued" ? { queued: true } : {}) };
    }
    if (["submit_plan", "create_child", "create_task"].includes(name))
      return { id: requireRef(first) };
    if (name === "submit_result") {
      const resultRef = requireRef(fields[0]);
      const attempt = /^attempt ([1-9]\d*) \((unc:\/\/[^\s]+)\)$/.exec(fields[1] ?? "");
      if (!attempt) throw new Error(`Invalid MCP result receipt: ${text}`);
      return {
        id: resultRef,
        resultRef,
        attemptNumber: Number(attempt[1]),
        attemptRef: attempt[2],
        attemptState: fields[2],
      };
    }
    if (name === "list_todos") {
      const split = text.startsWith("yours:");
      const result = split ? { yours: [], others: [] } : { todos: [] };
      let section = split ? "yours" : "todos";
      for (const line of text.split("\n")) {
        if (line === "yours:" || line === "others:") {
          section = line.slice(0, -1);
          continue;
        }
        if (line === "none" || !line) continue;
        const more = /^more: next offset (\d+)$/.exec(line);
        if (more) {
          result.has_more = true;
          result.next_offset = Number(more[1]);
          continue;
        }
        const [id, kind, state, ...flags] = line.split("\t");
        if (!/^#[1-9]\d*$/.test(id) || !["open", "done"].includes(state))
          throw new Error(`Invalid MCP todo row: ${line}`);
        const todo = {
          id: Number(id.slice(1)),
          kind,
          completed: state === "done",
          commit_sha: null,
        };
        for (const flag of flags) {
          if (flag.startsWith("@")) todo.agent_id = flag.slice(1);
          else if (flag.startsWith("parent #")) todo.parent_id = Number(flag.slice(8));
          else if (flag.startsWith("commit ")) todo.commit_sha = flag.slice(7);
          else throw new Error(`Invalid MCP todo flag: ${flag}`);
        }
        result[section].push(todo);
      }
      return result;
    }
    if (name === "add_worker" || name === "fork_agent") {
      const result = { [name === "add_worker" ? "workers" : "forks"]: [] };
      for (const line of text === "none" ? [] : text.split("\n")) {
        if (line.startsWith("source assignment failed: ")) {
          result.source_assignment_error = line.slice(26);
          continue;
        }
        const match = /^([^\s]+)\t(spawned|failed: (.*)|waiting: (.*))$/.exec(line);
        if (!match) throw new Error(`Invalid MCP worker receipt: ${line}`);
        result[name === "add_worker" ? "workers" : "forks"].push({
          agent_id: match[1],
          status:
            match[4] !== undefined
              ? "waiting"
              : match[2].startsWith("failed:")
                ? "failed"
                : match[2],
          ...(match[3] === undefined ? {} : { error: match[3] }),
          ...(match[4] === undefined ? {} : { message: match[4] }),
        });
      }
      return result;
    }
    if (name === "list_channels" && args?.source === "forge")
      return { text, nextCursor: /^next cursor (\S+)$/m.exec(text)?.[1] ?? null };
    if (name === "list_channels")
      return {
        channels:
          text === "none"
            ? []
            : text.split("\n").map((line) => {
                const [id, ...rest] = line.split("\t");
                const ownerIndex = rest.findIndex(
                  (value, index) => value.startsWith("owner ") && rest[index - 1] === "private",
                );
                const owner = rest[ownerIndex];
                return {
                  id,
                  label: rest
                    .filter(
                      (v, index) =>
                        !["read-only", "private", "side", "gets Result"].includes(v) &&
                        index !== ownerIndex,
                    )
                    .at(-1),
                  ...(rest.includes("private") ? { privacy: "private" } : {}),
                  ...(owner ? { ownerName: owner.slice(6) } : {}),
                  postable: !rest.includes("read-only"),
                  side: rest.includes("side"),
                  result: rest.includes("gets Result"),
                };
              }),
      };
    if (name === "list_agents")
      return {
        agents:
          text === "none"
            ? []
            : text.split("\n").map((line) => {
                const [wire, state, ...cells] = line.split("\t");
                return {
                  agent_id: wire,
                  state,
                  ...Object.fromEntries(
                    cells.map((cell) =>
                      /^context \S+%$/.test(cell)
                        ? ["context_pct", Number(cell.slice(8, -1))]
                        : /^\d+ compactions?$/.test(cell)
                          ? ["compactions", Number(cell.split(" ")[0])]
                          : ["description", cell],
                    ),
                  ),
                };
              }),
      };
    if (name === "stop_agent") {
      if (/^stopped \S+$/.test(first)) return { ok: true, retired: false };
      if (/^retired \S+ \(it had no process\)$/.test(first)) return { ok: true, retired: true };
      if (/^retired \S+; process stop not accepted$/.test(first))
        return { ok: true, retired: true, stopped: false };
      throw new Error(`Invalid MCP stop receipt: ${text}`);
    }
    if (name === "request_changes") {
      if (!/^ok(?:\tqueued)?$/.test(first)) throw new Error(`Invalid MCP changes receipt: ${text}`);
      const dropped = /^dropped: (.+)$/m.exec(text)?.[1];
      return {
        ok: true,
        ...(fields[1] === "queued" ? { queued: true } : {}),
        ...(dropped ? { dropped } : {}),
      };
    }
    if (name === "run_dev_server") {
      const match = /^(https?:\/\/[^\s]+)(?:\t\(dev server ([^)]+)\))?$/.exec(first);
      if (!match) throw new Error(`Invalid MCP dev server receipt: ${text}`);
      return { url: match[1], ...(match[2] ? { devServerId: match[2] } : {}) };
    }
    if (name === "finding_decision" && canonical(fields[0])) {
      const guidance = text.split("\nguidance:\n").slice(1).join("\nguidance:\n");
      return { ref: fields[0], decision: fields[1], ...(guidance ? { guidance } : {}) };
    }
    if (name === "update_finding") {
      const [ref, outcome, successor] = fields;
      return {
        ref: requireRef(ref),
        outcome,
        ...(successor
          ? { successor_ref: requireRef(successor.replace(/^superseded by /, "")) }
          : {}),
      };
    }
    if (name === "report_finding") return { ref: requireRef(first) };
    if (
      name === "read" &&
      (/^(?:plan|ref): /.test(first) ||
        (canonical(fields[0]) && /\/(?:plan|document|artifact|wireframe|result)\//.test(fields[0])))
    ) {
      const aliases = {
        file: "path",
        plan: "ref",
        approval: "approval_status",
        created: "created_at",
        updated: "updated_at",
        "current attempt": "current_attempt_ref",
      };
      const result = {};
      const lines = text.split("\n");
      if (canonical(fields[0])) {
        result.ref = fields[0];
        if (fields[1]?.startsWith("task ")) {
          result.task_ref = fields[1].slice(5);
          const cycle = /^cycle (\d+)$/.exec(fields[2] ?? "");
          if (cycle) result.cycle = Number(cycle[1]);
          if (fields[3]) result.state = fields[3];
        } else {
          if (fields[1]) result.title = fields[1];
          if (fields[2]) result.kind = fields[2];
        }
        lines.shift();
      }
      for (const line of lines) {
        // Raw body blocks are opaque; their contents cannot override header evidence.
        if (/^[\w. ]+:$/.test(line)) break;
        const header = /^([\w. ]+): (.*)$/.exec(line);
        if (!header) {
          if (canonical(line)) (result.revisions ??= []).push(line);
          continue;
        }
        const [, label, value] = header;
        if (label === "source") continue; // Skip the source display summary.
        const key =
          label === "preview"
            ? /^https?:\/\//.test(value)
              ? "preview_url"
              : "preview_path"
            : Object.hasOwn(aliases, label)
              ? aliases[label]
              : label;
        Object.defineProperty(result, key, {
          value: ["cycle", "attempts"].includes(key) && /^\d+$/.test(value) ? Number(value) : value,
          enumerable: true,
          configurable: true,
        });
      }
      return result;
    }
    return text === "ok" && name !== "read" && name !== "get_todo" ? { ok: true } : text;
  }

  // Document tools a task agent reaches only through the `doc` CLI.
  const DOC_CLIENT_TOOLS = new Set([
    "list_documents",
    "list_document_kinds",
    "diff_document",
    "create_document",
    "update_document",
  ]);

  const WORKERS_CLIENT_TOOLS = new Set([
    "list_agents",
    "get_agent",
    "add_worker",
    "stop_agent",
    "fork_agent",
  ]);

  const TODOS_CLIENT_TOOLS = new Set([
    "list_todos",
    "get_todo",
    "create_todo",
    "complete_todo",
    "assign",
    "ask_agent",
    "answer_question",
    "raise_blocker",
    "resolve_blocker",
    "finish_assignment",
  ]);

  async function callTool(name, args, calls, method = "tools/call", alias = "unc", client) {
    args = substituteBag(args);
    const call = { name, arguments: args, ...(alias === "unc" ? {} : { alias }) };
    calls.push(call);
    try {
      const endpoint = await mcpEndpoint(alias);
      const tag =
        client ??
        (alias === "unc" && WORKERS_CLIENT_TOOLS.has(name)
          ? "workers"
          : alias === "unc" && TODOS_CLIENT_TOOLS.has(name)
            ? "todos"
            : name.includes("memory") ||
                (name === "read" && String(args?.ref ?? "").startsWith("memory://"))
              ? "mem"
              : DOC_CLIENT_TOOLS.has(name)
                ? "doc"
                : undefined);
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          ...endpoint.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2024-11-05",
          ...(tag ? { "x-unc-client": tag } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `${process.pid}-${Date.now()}-${calls.length}`,
          method,
          params: method === "tools/list" ? {} : { name, arguments: args },
        }),
      });
      const text = await response.text();
      const body = parseRpcResponse(text);
      if (!response.ok) throw new Error(`MCP ${name} HTTP ${response.status}: ${text}`);
      call.result = parseMcpText(
        body,
        name,
        args,
        alias !== "unc" ||
          name.includes("memory") ||
          DOC_CLIENT_TOOLS.has(name) ||
          (name === "read" && String(args?.ref ?? "").startsWith("memory://")),
      );
      return call.result;
    } catch (error) {
      call.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  function substituteBag(value) {
    if (Array.isArray(value)) return value.map(substituteBag);
    if (value && typeof value === "object") {
      if (typeof value.$bag === "string" && Object.keys(value).length === 1) {
        const selected = value.$bag.split(".").reduce((current, key) => current?.[key], store.bag);
        if (selected === undefined) throw new Error(`bag lookup is empty: ${value.$bag}`);
        return selected;
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, substituteBag(item)]),
      );
    }
    return value;
  }

  function idFrom(result) {
    const id = result?.id ?? result?.todo_id ?? result?.ref ?? result?.resultRef;
    if (
      (typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
      (typeof id === "string" && /^unc:\/\/[^\s]+$/.test(id))
    )
      return id;
    throw new Error(`MCP result has no valid id or ref: ${String(result)}`);
  }

  function workerId(reference) {
    if (!reference.includes(".")) return reference;
    const match = /^workers\.([^.]+)\[(\d+)]$/.exec(reference);
    if (!match) throw new Error(`invalid worker bag lookup: ${reference}`);
    const value = store.bag.workers?.[match[1]]?.[Number(match[2])];
    if (!value) throw new Error(`worker bag lookup is empty: ${reference}`);
    return value;
  }

  function ownOpenTodos(result, kind) {
    const rows = Array.isArray(result?.yours)
      ? result.yours
      : Array.isArray(result?.todos)
        ? result.todos
        : [];
    return rows.filter(
      (todo) =>
        !todo.completed &&
        (todo.kind === kind ||
          todo.type === kind ||
          String(todo.content ?? "")
            .toLowerCase()
            .includes(kind)),
    );
  }

  function findingRefs(text) {
    return [
      ...String(text).matchAll(
        /^\s*(?:finding:\s*|-\s*)?(unc:\/\/[^\s]+\/validation\/\d+\/\d+)\s*(?:\||$|—)/gim,
      ),
    ].map((match) => match[1]);
  }

  function refFromInput(input, pattern) {
    const match = new RegExp(pattern).exec(String(input));
    if (!match) throw new Error(`turn input has no ref matching /${pattern}/`);
    return match[0];
  }

  async function validationFindingsFromNotice(input, calls) {
    const match = /\b(unc:\/\/[^\s:]+\/validation\/\d+)(?!\/\d)/i.exec(input);
    if (!match) throw new Error("validation notice has no canonical Validation ref");
    return findingRefs(await callTool("read", { ref: match[1] }, calls));
  }

  async function runStep(step, context) {
    const { calls, input } = context;
    switch (step.type) {
      case "capturesWorkingDirectory": {
        store.bag[step.saveAs] = cwd;
        break;
      }
      case "writesScratchFile": {
        const agentDir = process.env.UNC_AGENT_DIR;
        if (!agentDir) throw new Error("UNC_AGENT_DIR is required for writesScratchFile");
        if (!step.name || basename(step.name) !== step.name)
          throw new Error("scratch file name must be a basename");
        const path = resolve(agentDir, "scratch", step.name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, step.content);
        store.bag[step.saveAs] = path;
        break;
      }
      case "callsTool": {
        const callIndex = calls.length;
        let result;
        try {
          result = await callTool(step.name, step.args, calls, "tools/call", step.alias);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const call = calls[callIndex];
          if (!call?.error || !step.expectError || !message.includes(step.expectError)) throw error;
          call.expectedError = step.expectError;
          result = { error: message };
        }
        if (step.expectError && !calls[callIndex]?.expectedError)
          throw new Error(`MCP ${step.name} expected error containing: ${step.expectError}`);
        if (step.saveAs) store.bag[step.saveAs] = result;
        break;
      }
      case "readsTodoFromNotice": {
        const match =
          /\bRead (unc:\/\/[^\s/]+\/task\/\d+\/\d+) for the full content and resolution\./.exec(
            input,
          );
        if (!match) throw new Error("turn input has no todo read instruction");
        store.bag[step.saveAs] = await callTool("read", { ref: match[1] }, calls);
        break;
      }
      case "crashes": {
        if (step.gate)
          await runStep({ type: "awaitsRelease", name: step.gate, timeoutMs: 120000 }, context);
        if (
          step.signal !== "SIGKILL" &&
          (!Number.isInteger(step.exitCode) || step.exitCode < 1 || step.exitCode > 255)
        )
          throw new Error("crash requires SIGKILL or exitCode between 1 and 255");
        await persistStore();
        await recordTurn(context.turnRecord());
        await recordAudit("PROCESS", "/process/exit", {
          reason: "scripted-crash",
          exitCode: step.exitCode ?? null,
          signal: step.signal ?? null,
        });
        if (step.signal) process.kill(process.pid, step.signal);
        else process.exit(step.exitCode);
        break;
      }
      case "capturesInputText": {
        const match = new RegExp(step.pattern).exec(input);
        if (!match?.[1]) throw new Error(`Turn input has no match for ${step.pattern}`);
        store.bag[step.saveAs] = match[1];
        break;
      }
      case "capturesInheritedText": {
        if (!Array.isArray(store.inheritedMessages))
          throw new Error("No resumed JSONL history was loaded");
        const history = store.inheritedMessages.map((row) => JSON.stringify(row)).join("\n");
        const match = new RegExp(step.pattern).exec(history);
        if (!match?.[1]) throw new Error(`Inherited history has no match for ${step.pattern}`);
        store.bag[step.saveAs] = match[1];
        break;
      }
      case "responds": {
        await emitResponse(step.text, step.tokens);
        break;
      }
      case "runsCommands":
        for (const command of step.commands) await exec("bash", ["-lc", command], { cwd });
        break;
      case "editsFiles":
        for (const [path, content] of Object.entries(step.files)) {
          const target = resolve(cwd, path);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content);
        }
        break;
      case "holdsDirty":
        await new Promise((done) => setTimeout(done, step.ms));
        break;
      case "commits": {
        const paths = step.paths?.length
          ? step.paths
          : ["src/tray/thermostat.ts", "src/tray/ladle.ts"];
        await exec("git", ["add", "--", ...paths], { cwd });
        await exec("git", ["commit", "-m", step.message], { cwd });
        if (step.saveHeadAs) {
          store.bag[step.saveHeadAs] = (
            await exec("git", ["rev-parse", "HEAD"], { cwd })
          ).stdout.trim();
        }
        break;
      }
      case "resolvesMemoryConflict": {
        const agentDir = process.env.UNC_AGENT_DIR;
        if (
          !agentDir ||
          !Number.isSafeInteger(step.seq) ||
          step.seq <= 0 ||
          !/^[a-z0-9][a-z0-9-]*$/.test(step.project)
        )
          throw new Error("valid materialized memory scope is required");
        const directory = resolve(agentDir, step.project, "mem");
        const path = resolve(directory, `${step.seq}.md`);
        const body = await readFile(path, "utf8");
        const version = (
          await readFile(resolve(directory, `.${step.seq}.md.version`), "utf8")
        ).trim();
        if (!body.includes("<<<<<<< current") || !/^s[0-9A-Za-z]+\.[1-9]\d*$/.test(version))
          throw new Error("memory conflict file or stage version is missing");
        if (step.expectMarkerRefusal) {
          const callIndex = calls.length;
          try {
            await callTool(
              "update_memory",
              {
                id: step.seq,
                content: body,
                version,
                rationale: "refuse unresolved conflict markers",
              },
              calls,
            );
            throw new Error("memory marker update unexpectedly succeeded");
          } catch (error) {
            const call = calls[callIndex];
            if (!call?.error || !/marker/i.test(call.error)) throw error;
            call.expectedError = "conflict markers";
          }
          const unchanged = await callTool("get_memory", { id: step.seq }, calls);
          if (typeof unchanged !== "string" || !unchanged.includes(version))
            throw new Error("refused marker update changed the conflict token");
        }
        await writeFile(path, step.content);
        await callTool(
          "update_memory",
          {
            id: step.seq,
            content: await readFile(path, "utf8"),
            version,
            rationale: step.rationale ?? "resolve staged conflict",
            ...(step.description === undefined ? {} : { description: step.description }),
          },
          calls,
        );
        break;
      }
      case "readsMemories":
        for (const query of step.queries) await callTool("memory_search", { query }, calls);
        for (const id of step.ids) await callTool("get_memory", { id }, calls);
        break;
      case "updatesMemories":
        for (const update of step.updates) {
          const { ref, ...fields } = update;
          if (!fields.content && !fields.description)
            throw new Error("update_memory requires content or description");
          const id = Number(String(ref).replace(/^memory:\/\//, ""));
          await callTool("update_memory", { id, ...fields }, calls);
        }
        break;
      case "submitsPlan": {
        const agentDir = process.env.UNC_AGENT_DIR;
        if (!agentDir) throw new Error("UNC_AGENT_DIR is required for submitsPlan");
        const path = resolve(agentDir, "scratch", `scripted-plan-${Date.now()}.md`);
        await writeFile(path, step.markdown);
        const result = await callTool(
          "submit_plan",
          {
            current_plan: Object.hasOwn(step, "currentPlan")
              ? step.currentPlan
              : (store.bag.plan ?? null),
            path,
          },
          calls,
        );
        store.bag.plan = idFrom(result);
        await emitResponse(step.text ?? `Submitted plan ${String(store.bag.plan)}.`);
        break;
      }
      case "submitsResult": {
        const args =
          typeof step.result === "string"
            ? { command_id: `script-${Date.now()}`, summary: step.result }
            : step.result;
        store.bag.result = idFrom(await callTool("submit_result", args, calls));
        await emitResponse(step.text ?? `Submitted result ${String(store.bag.result)}.`);
        break;
      }
      case "listsTools": {
        const result = await callTool(
          "tools/list",
          {},
          calls,
          "tools/list",
          step.alias,
          step.client,
        );
        if (
          !Array.isArray(result?.tools) ||
          result.tools.some((tool) => typeof tool?.name !== "string")
        )
          throw new Error("MCP tools/list returned an invalid tool list");
        const toolNames = result.tools.map((tool) => tool.name);
        store.bag[step.saveAs ?? "tools"] = toolNames;
        await recordAudit("MCP", "tools/list", {
          toolNames,
          ...(step.client ? { client: step.client } : {}),
          ...(step.alias ? { alias: step.alias } : {}),
        });
        break;
      }
      case "listsTodos":
        store.bag.lastTodos = await callTool("list_todos", {}, calls);
        break;
      case "asksUser": {
        const user = store.bag.user ?? process.env.UNC_E2E_SCENARIO_USER;
        if (!user) throw new Error("asksUser requires UNC_E2E_SCENARIO_USER");
        store.bag.question = idFrom(
          await callTool(
            "ask_user",
            {
              user,
              questions: [
                { content: step.content, ...(step.choices ? { choices: step.choices } : {}) },
              ],
            },
            calls,
          ),
        );
        break;
      }
      case "addsWorker": {
        const result = await callTool(
          "add_worker",
          { agent_id: step.agentId, n: step.assignments.length, assignments: step.assignments },
          calls,
        );
        const entries = result?.workers ?? result?.agents ?? result?.results ?? result;
        if (
          !Array.isArray(entries) ||
          entries.length !== step.assignments.length ||
          entries.some((entry) => entry.status !== "spawned" || typeof entry.agent_id !== "string")
        )
          throw new Error("add_worker returned a failed entry");
        store.bag.workers ??= {};
        store.bag.workers[step.agentId] = entries.map((entry) => entry.agent_id ?? entry.id);
        break;
      }
      case "assigns":
        store.bag.assignment = idFrom(
          await callTool(
            "assign",
            { agent_id: workerId(step.worker), content: step.content },
            calls,
          ),
        );
        break;
      case "stopsAgent":
        await callTool("stop_agent", { agent_id: workerId(step.worker) }, calls);
        break;
      case "asksAgent":
        store.bag.agentQuestion = idFrom(
          await callTool(
            "ask_agent",
            { agent_id: workerId(step.worker), content: step.content },
            calls,
          ),
        );
        break;
      case "finishesAssignment":
      case "answersQuestion": {
        const todos = ownOpenTodos(
          await callTool("list_todos", {}, calls),
          step.type === "finishesAssignment" ? "assignment" : "question",
        );
        if (todos.length !== 1)
          throw new Error(`${step.type} expected one open todo, found ${todos.length}`);
        const name = step.type === "finishesAssignment" ? "finish_assignment" : "answer_question";
        const args =
          step.type === "finishesAssignment"
            ? {
                id: todos[0].id,
                outcome: step.outcome,
                ...(step.commitSha ? { commit_sha: step.commitSha } : {}),
              }
            : { id: todos[0].id, answer: step.answer };
        await callTool(name, args, calls);
        break;
      }
      case "fillsTaskDetails":
        await callTool("fill_task_details", { title: step.title, content: step.content }, calls);
        break;
      case "createsChild":
        store.bag.child = await callTool(
          "create_child",
          {
            user_managed: false,
            title: step.title,
            assignment: step.assignment,
            workflow: step.workflow,
            require_plan_approval: step.requirePlanApproval,
          },
          calls,
        );
        break;
      case "requestsValidation":
        await callTool(
          "request_validation",
          { ref: refFromInput(input, step.refPattern), assignment: step.assignment },
          calls,
        );
        break;
      case "accepts":
        await runStep(
          {
            type: "callsTool",
            name: "accept",
            args: { ref: refFromInput(input, step.refPattern) },
            expectError: step.expectError,
            saveAs: step.saveAs,
          },
          context,
        );
        break;
      case "reportsFindings": {
        const rows = Array.isArray(step.findings) ? step.findings : [step.findings];
        for (const finding of rows) await callTool("report_finding", finding, calls);
        break;
      }
      case "finishesValidation":
        await callTool(
          "complete_validation",
          { summary: step.summary ?? "Scripted validation complete" },
          calls,
        );
        break;
      case "resolvesFindings":
      case "updatesFindings": {
        const assigned = findingRefs(input);
        const refs = step.source === "assigned" ? assigned : substituteBag(step.source);
        if (refs.some((ref) => !assigned.includes(ref)))
          throw new Error("update_finding source includes a finding outside this pass assignment");
        const results = [];
        for (const ref of refs)
          results.push(
            await callTool(
              "update_finding",
              { ref, outcome: step.outcome ?? "resolved", detail: step.detail ?? step.resolution },
              calls,
            ),
          );
        store.bag[step.saveAs ?? "findingUpdates"] = results;
        store.bag.successorRefs = results.flatMap((result) =>
          result.successor_ref ? [result.successor_ref] : [],
        );
        break;
      }
      case "decidesFindingAsGoalie": {
        const ref =
          step.ref === undefined
            ? refFromInput(input, "unc://[^\\s]+/validation/\\d+/\\d+")
            : substituteBag(step.ref);
        await callTool(
          "finding_decision",
          {
            ref,
            decision: step.decision,
            ...(step.option === undefined ? {} : { option: step.option }),
            ...(step.answer === undefined ? {} : { answer: step.answer }),
            ...(step.comment === undefined ? {} : { comment: step.comment }),
          },
          calls,
        );
        break;
      }
      case "decidesFindings": {
        const refs =
          step.source === "all" ? await validationFindingsFromNotice(input, calls) : step.source;
        for (const ref of refs)
          await callTool(
            "finding_decision",
            {
              ref,
              decision: step.decision,
              ...(step.comment === undefined ? {} : { comment: step.comment }),
            },
            calls,
          );
        break;
      }
      case "errors": {
        const detail = errorDetails[step.kind];
        if (!detail) throw new Error(`unknown scripted error kind: ${step.kind}`);
        broadcastPayload("session.error", {
          sessionID: store.id,
          error: {
            name: detail.name,
            data: {
              message: step.resetAt
                ? `Usage limit exceeded; resets at ${step.resetAt}`
                : detail.message,
              statusCode: detail.statusCode,
              ...(step.kind === "quota_exceeded" ? { isRetryable: false } : {}),
              ...(step.retryAfterSeconds === undefined
                ? {}
                : {
                    responseHeaders: { "retry-after": String(step.retryAfterSeconds) },
                  }),
            },
          },
        });
        if (step.thenIdle !== false) status("idle");
        context.suppressIdle = true;
        break;
      }
      case "recovers":
        status("busy");
        context.suppressIdle = true;
        if (step.thenIdle) status("idle");
        break;
      case "awaitsRelease": {
        if (step.busy) status("busy");
        const gate = join(root, "control", step.name);
        await mkdir(dirname(gate), { recursive: true });
        // A cancellation can terminate this process while the scripted turn is
        // held. Persist the selected turn before exposing the gate marker so a
        // recycled process consumes the next assignment instead of repeating
        // the cancelled one.
        await persistStore();
        await writeFile(`${gate}.waiting`, "waiting\n");
        const timeoutMs = step.timeoutMs ?? 30_000;
        if (
          step.timeoutMs !== undefined &&
          (!Number.isInteger(timeoutMs) || timeoutMs < 90_000 || timeoutMs > 120_000)
        )
          throw new Error(`release gate timeout must be between 90000 and 120000ms: ${step.name}`);
        const deadline = Date.now() + timeoutMs;
        while (true) {
          try {
            await access(gate);
            break;
          } catch {}
          if (Date.now() >= deadline) throw new Error(`release gate timed out: ${step.name}`);
          await new Promise((done) => setTimeout(done, 100));
        }
        break;
      }
      case "compacts":
        store.compactionArms.push({
          tokensAfter: step.tokensAfter,
          duplicateCompleted: step.duplicateCompleted,
          gate: step.gate,
        });
        break;
      case "custom":
        break;
      default:
        throw new Error(`unknown scripted step: ${step.type}`);
    }
  }

  async function recordTurn(record) {
    if (turnsPath) {
      await mkdir(dirname(turnsPath), { recursive: true });
      await appendFile(turnsPath, `${JSON.stringify(record)}\n`);
    }
    console.error(
      `[scripted turn] index=${record.index} matcher=${record.matcher} steps=${record.steps.join(",")} tools=${record.toolCalls.map((call) => call.name).join(",")} error=${record.error ?? "none"}`,
    );
  }

  async function runTurn(input) {
    const selected = resolveTurn(input);
    const context = { input, calls: [], suppressIdle: false };
    let error = null;
    context.turnRecord = () => ({
      index: selected.index,
      matcher: selected.matcher,
      input,
      steps: selected.steps.map((step) => step.type),
      toolCalls: context.calls,
      error,
    });
    try {
      for (const step of selected.steps) await runStep(step, context);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (!context.suppressIdle) await status("idle");
      await persistStore();
      await recordTurn({
        index: selected.index,
        matcher: selected.matcher,
        input,
        steps: selected.steps.map((step) => step.type),
        toolCalls: context.calls,
        error,
      });
    }
  }

  return {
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
    atomicJson,
    readJson,
    identity,
    runStep,
    withAuditLock,
  };
}
