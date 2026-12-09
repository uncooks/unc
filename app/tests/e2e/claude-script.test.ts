/* oxlint-disable -- executable fixtures decode JSON through test assertions */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  awaitsRelease,
  capturesInheritedText,
  callsTool,
  listsTools,
  readAgentSession,
  readAgentTurns,
  responds,
  script,
  writeAgentProgram,
} from "../../e2e/helpers/agent-script";

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const servers: Server[] = [];
const executable = resolve(import.meta.dirname, "../../e2e/fake-agent/claude.mjs");
// The fake process boots Node and reads its program before it renders, which takes
// seconds on a loaded runner. A passing poll still returns on its first match.
const UNDER_LOAD = { timeout: 30_000, interval: 20 };
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null) continue;
    child.kill("SIGTERM");
    await new Promise<void>((done) => child.once("exit", () => done()));
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "unc-claude-script-"));
  roots.push(root);
  const cwd = join(root, "work_tree.with-dots");
  const config = join(root, "claude-config");
  await mkdir(cwd, { recursive: true });
  const prompt = join(root, "system-prompt.md");
  await writeFile(prompt, "You are @dev");
  const mcp = join(root, "mcp.json");
  await writeFile(
    mcp,
    JSON.stringify({ mcpServers: { unc: { type: "http", url: "http://127.0.0.1:1/mcp" } } }),
  );
  return { root, cwd, config, prompt, mcp };
}
function launch(world: Awaited<ReturnType<typeof setup>>, resume?: string) {
  const child = spawn(
    process.execPath,
    [
      executable,
      "--mcp-config",
      world.mcp,
      "--system-prompt-file",
      world.prompt,
      ...(resume ? ["--resume", resume] : []),
    ],
    {
      cwd: world.cwd,
      env: {
        ...process.env,
        UNC_E2E_FAKE_AGENT_DIR: world.root,
        UNC_E2E_FAKE_AGENT_BRANCH: "dev",
        CLAUDE_CONFIG_DIR: world.config,
        UNC_AGENT_DIR: world.root,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    errors += chunk;
  });
  return { child, output: () => output, errors: () => errors };
}

describe("scripted Claude", () => {
  it("calls a named custom MCP alias with its generated headers and local path", async () => {
    const world = await setup();
    const calls: Array<{ path: string; authorization?: string; method: string }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push({
        path: request.url ?? "",
        authorization: request.headers.authorization,
        method: rpc.method,
      });
      if (rpc.method === "notifications/initialized") {
        response.writeHead(202).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result:
            rpc.method === "initialize"
              ? {
                  protocolVersion: "2024-11-05",
                  capabilities: {},
                  serverInfo: { name: "fixture", version: "1" },
                }
              : rpc.method === "tools/list"
                ? { tools: [{ name: "echo" }] }
                : { content: [{ type: "text", text: "custom-response" }] },
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("MCP fixture did not listen");
    const origin = `http://127.0.0.1:${String(address.port)}`;
    await writeFile(
      world.mcp,
      JSON.stringify({
        mcpServers: {
          unc: {
            type: "http",
            url: `${origin}/mcp`,
            headers: { authorization: "Bearer unc-proxy" },
          },
          customer: {
            type: "http",
            url: `${origin}/upstream/customer`,
            headers: { authorization: "Bearer ${UNC_E2E_FAKE_AGENT_BRANCH}" },
          },
        },
      }),
    );
    await writeAgentProgram(
      world.root,
      "dev",
      script()
        .turn(
          listsTools({ alias: "customer", saveAs: "customerTools" }),
          callsTool("echo", {}, { alias: "customer", saveAs: "customerResult" }),
          callsTool("read", {}),
        )
        .build(),
    );
    const process = launch(world);
    await expect.poll(process.output, UNDER_LOAD).toContain("❯");
    await expect.poll(() => calls.length, UNDER_LOAD).toBe(3);
    process.child.stdin.write("Call the configured custom alias\r");
    await expect
      .poll(async () => (await readAgentTurns(world.root, "dev")).length, UNDER_LOAD)
      .toBe(1);
    expect((await readAgentTurns(world.root, "dev"))[0]?.error).toBeNull();
    expect(calls).toEqual([
      { path: "/mcp", authorization: "Bearer unc-proxy", method: "initialize" },
      { path: "/mcp", authorization: "Bearer unc-proxy", method: "notifications/initialized" },
      { path: "/mcp", authorization: "Bearer unc-proxy", method: "tools/list" },
      { path: "/upstream/customer", authorization: "Bearer dev", method: "tools/list" },
      { path: "/upstream/customer", authorization: "Bearer dev", method: "tools/call" },
      { path: "/mcp", authorization: "Bearer unc-proxy", method: "tools/call" },
    ]);
    expect((await readAgentSession(world.root, "dev")).bag).toMatchObject({
      customerTools: ["echo"],
      customerResult: "custom-response",
    });
    expect(process.errors()).not.toContain("Error:");
  });

  it("refuses a missing alias without calling another configured server", async () => {
    const world = await setup();
    await writeAgentProgram(
      world.root,
      "dev",
      script()
        .turn(callsTool("echo", {}, { alias: "missing" }))
        .build(),
    );
    const process = launch(world);
    await expect.poll(process.output, UNDER_LOAD).toContain("❯");
    process.child.stdin.write("Call a missing alias\r");
    await expect
      .poll(async () => (await readAgentTurns(world.root, "dev")).length, UNDER_LOAD)
      .toBe(1);
    const [turn] = await readAgentTurns(world.root, "dev");
    expect(turn?.error).toContain("Claude MCP endpoint missing is missing");
    expect(turn?.toolCalls).toHaveLength(1);
    expect(turn?.toolCalls[0]).toMatchObject({
      alias: "missing",
      error: "Claude MCP endpoint missing is missing",
    });
  });

  it("writes a response to the PTY while its turn waits at a gate", async () => {
    const world = await setup();
    await writeAgentProgram(
      world.root,
      "dev",
      script().turn(responds("Visible before release."), awaitsRelease("held-response")).build(),
    );
    const process = launch(world);
    await expect.poll(process.output, UNDER_LOAD).toContain("❯");
    process.child.stdin.write("Show the response before finishing.\r");
    await expect
      .poll(
        async () => readFile(join(world.root, "control/held-response.waiting"), "utf8"),
        UNDER_LOAD,
      )
      .toBe("waiting\n");
    expect(process.output()).toContain("Visible before release.");
    expect(await readAgentTurns(world.root, "dev")).toEqual([]);
  });

  it("keeps provider usage probes outside task session and program state", async () => {
    const world = await setup();
    const child = spawn(process.execPath, [executable, "--permission-mode", "bypassPermissions"], {
      cwd: world.cwd,
      env: { ...process.env, UNC_E2E_FAKE_AGENT_DIR: world.root, CLAUDE_CONFIG_DIR: world.config },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    const code = await new Promise<number | null>((done) => child.once("exit", done));
    expect(code).toBe(0);
    await expect(
      readFile(join(world.root, "program-state", "dev.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("writes a native session and accepts split bracketed paste with CR submission", async () => {
    const world = await setup();
    await writeAgentProgram(
      world.root,
      "dev",
      script().turn(responds("Finished scripted turn.")).build(),
    );
    const process = launch(world);
    await expect.poll(process.output, UNDER_LOAD).toContain("❯");
    process.child.stdin.write("\x1b[20");
    process.child.stdin.write("0~A multiline\nassignment\x1b[201~");
    await expect.poll(process.output, UNDER_LOAD).toContain("A multiline\r\nassignment");
    expect(await readAgentTurns(world.root, "dev")).toHaveLength(0);
    process.child.stdin.write("\r");
    await expect
      .poll(async () => (await readAgentTurns(world.root, "dev")).length, UNDER_LOAD)
      .toBe(1);
    expect((await readAgentTurns(world.root, "dev"))[0]).toMatchObject({
      input: "A multiline\nassignment",
      error: null,
    });
    const session = await readAgentSession(world.root, "dev");
    const path = join(
      world.config,
      "projects",
      world.cwd.replace(/[\/._]/g, "-"),
      `${session.id}.jsonl`,
    );
    const rows = (await readFile(path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows.every((row) => row.sessionId === session.id && row.cwd === world.cwd)).toBe(true);
    expect(rows.find((row) => row.type === "assistant").message).toMatchObject({
      stop_reason: "end_turn",
      usage: { output_tokens: 20 },
    });
    expect(rows.at(-1).subtype).toBe("turn_duration");
    expect(process.errors()).not.toContain("Error:");
  });

  it("reads inherited text only from the requested resume JSONL and retains its content", async () => {
    const world = await setup();
    const sessionId = randomUUID();
    const sentinel = randomUUID();
    const directory = join(world.config, "projects", world.cwd.replace(/[\/._]/g, "-"));
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${sessionId}.jsonl`);
    const inherited = `${JSON.stringify({ sessionId, cwd: world.cwd, type: "user", message: { role: "user", content: `TEAM_SENTINEL=${sentinel}` } })}\n`;
    await writeFile(path, inherited);
    await writeAgentProgram(
      world.root,
      "dev",
      script()
        .turn(
          capturesInheritedText("TEAM_SENTINEL=([0-9a-f-]+)", "sentinel"),
          responds("History read."),
        )
        .build(),
    );
    const process = launch(world, sessionId);
    await expect.poll(process.output, UNDER_LOAD).toContain("❯");
    process.child.stdin.write("Read your inherited history.\r");
    await expect
      .poll(async () => (await readAgentTurns(world.root, "dev")).length, UNDER_LOAD)
      .toBe(1);
    expect((await readAgentSession(world.root, "dev")).bag.sentinel).toBe(sentinel);
    expect((await readFile(path, "utf8")).startsWith(inherited)).toBe(true);
    expect((await readAgentSession(world.root, "dev")).id).toBe(sessionId);
  });
});
