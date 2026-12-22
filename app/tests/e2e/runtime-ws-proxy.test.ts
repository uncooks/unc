import { createServer as createHttpServer } from "node:http";
import { createServer, createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { startRuntimeProviderBridge } from "../../e2e/harness/runtime-provider-bridge";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
import { ulid } from "ulid";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
} from "@/server/runtime/protocol";
import { afterEach, expect, it } from "vitest";
import { startRuntimeWsProxy, type RuntimeWsProxy } from "../../e2e/harness/runtime-ws-proxy";

const servers: ReturnType<typeof createServer>[] = [];
const proxies: RuntimeWsProxy[] = [];
const sockets: Socket[] = [];
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(proxies.splice(0).map((proxy) => proxy.dispose()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) =>
          server.close(() => {
            resolve();
          }),
        ),
    ),
  );
});

async function withProviderBridge(
  run: (fixture: {
    bridge: Awaited<ReturnType<typeof startRuntimeProviderBridge>>;
    runtime: WebSocket;
    control: WebSocket;
  }) => Promise<void> | void,
  options?: Parameters<typeof startRuntimeProviderBridge>[2],
) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture has no port");
  const connected = once(server, "connection");
  const bridge = await startRuntimeProviderBridge(
    `ws://127.0.0.1:${String(address.port)}/ws/runtime`,
    undefined,
    options,
  );
  const runtime = new WebSocket(bridge.url);
  try {
    await once(runtime, "open");
    const [control] = (await connected) as [WebSocket];
    await run({ bridge, runtime, control });
  } finally {
    runtime.terminate();
    await bridge.dispose();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }
}
const probe = {
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "command",
  commandId: ulid(),
  command: {
    type: "ProviderOp",
    provider: "github",
    repoUrl: "https://github.com/o/r",
    token: TEST_SEALED_ENVELOPE,
    authScheme: "github_token",
    deadlineMs: 20_000,
    op: { type: "probe" },
  },
};
it("bridges only checked GitHub provider I/O and leaves real-runtime handshake/signals/commands intact", async () => {
  await withProviderBridge(async ({ bridge, runtime, control }) => {
    const handshake = once(control, "message");
    runtime.send(JSON.stringify({ kind: "handshake", evidence: "real-runtime-proof" }));
    expect(JSON.parse(String((await handshake)[0]))).toEqual({
      kind: "handshake",
      evidence: "real-runtime-proof",
    });
    bridge.setResults({
      probe: () => ({ ok: true, value: { gitProvider: "github", defaultBranch: "main" } }),
    });
    const ack = once(control, "message");
    control.send(JSON.stringify(controlPlaneToRuntimeMessageSchema.parse(probe)));
    expect(JSON.parse(String((await ack)[0]))).toEqual({
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "commandAck",
      commandId: probe.commandId,
      accepted: true,
      result: { ok: true, value: { gitProvider: "github", defaultBranch: "main" } },
    });
    bridge.bindRepository("https://github.com/o/r", "https://127.0.0.1:4443/fixture/repository");
    const command = {
      v: RUNTIME_PROTOCOL_VERSION,
      kind: "command",
      commandId: ulid(),
      command: {
        type: "ListBranchCommits",
        agentId: "1",
        repoUrl: "https://github.com/o/r",
        verifiedOwner: {
          provider: "github",
          forgeOrigin: "https://github.com",
          repositoryId: "123",
        },
        branch: "feature/exact",
        knownShas: [],
      },
    };
    const forwarded = once(runtime, "message");
    control.send(JSON.stringify(controlPlaneToRuntimeMessageSchema.parse(command)));
    expect(JSON.parse(String((await forwarded)[0]))).toEqual({
      ...command,
      command: command.command,
    });
    const signal = once(control, "message");
    runtime.send(
      JSON.stringify({ kind: "signal", signalId: "real-consumption", branch: "feature/exact" }),
    );
    expect(JSON.parse(String((await signal)[0]))).toEqual({
      kind: "signal",
      signalId: "real-consumption",
      branch: "feature/exact",
    });
    expect(bridge.operations).toEqual(["probe"]);
    bridge.assertNoErrors();
  });
});
it("refuses missing or invalid provider builders instead of inventing a successful ACK", async () => {
  await withProviderBridge(async ({ bridge, control }) => {
    const ack = once(control, "message");
    control.send(JSON.stringify(controlPlaneToRuntimeMessageSchema.parse(probe)));
    expect(JSON.parse(String((await ack)[0]))).toMatchObject({
      accepted: false,
      commandId: probe.commandId,
    });
    expect(() => {
      bridge.assertNoErrors();
    }).toThrow("Runtime provider bridge failed");
  });
});
it("awaits local execution binding before forwarding exact bytes and can leave GitHub I/O real", async () => {
  const seen: string[] = [];
  await withProviderBridge(
    async ({ runtime, control, bridge }) => {
      const raw = JSON.stringify(probe);
      const forwarded = once(runtime, "message");
      control.send(raw);
      expect(String((await forwarded)[0])).toBe(raw);
      expect(seen).toEqual([probe.commandId]);
      expect(bridge.operations).toEqual([]);
      bridge.assertNoErrors();
    },
    {
      scriptGithub: false,
      beforeForward: async (message) => {
        await Promise.resolve();
        seen.push(message.commandId);
      },
    },
  );
});

it("rejects external backing repositories and changes to a registered canonical binding", async () => {
  await withProviderBridge(({ bridge }) => {
    expect(() => {
      bridge.bindRepository("https://github.com/o/r", "https://gitlab.com/o/r");
    }).toThrow(/loopback/);
    expect(() => {
      bridge.bindRepository("https://github.com/o/r", "https://secret@127.0.0.1/r");
    }).toThrow(/credential-free/);
    bridge.bindRepository("https://github.com/o/r", "https://127.0.0.1:4443/r");
    expect(() => {
      bridge.bindRepository("https://github.com/o/r", "https://127.0.0.1:4444/r");
    }).toThrow(/immutable/);
  });
});

it("forwards raw upgrade bytes and frames, drops established sockets, and blocks only reconnects", async () => {
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.pipe(socket);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("upstream has no port");
  const proxy = await startRuntimeWsProxy(`ws://127.0.0.1:${String(address.port)}/ws/runtime`);
  proxies.push(proxy);
  const connect = async () => {
    const url = new URL(proxy.url);
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return socket;
  };
  const first = await connect();
  const echo = new Promise<Buffer>((resolve) => first.once("data", resolve));
  const bytes = Buffer.from("GET /ws/runtime HTTP/1.1\r\nUpgrade: websocket\r\n\r\n\x81\x00");
  first.write(bytes);
  expect(await echo).toEqual(bytes);
  proxy.block();
  expect(proxy.stats.active).toBe(1);
  const closed = new Promise<void>((resolve) =>
    first.once("close", () => {
      resolve();
    }),
  );
  proxy.drop();
  await closed;
  const refused = await connect();
  await new Promise<void>((resolve) =>
    refused.once("close", () => {
      resolve();
    }),
  );
  expect(proxy.stats).toMatchObject({ accepted: 1, refused: 1, dropped: 1, active: 0 });
  const stableURL = proxy.url;
  proxy.unblock();
  const next = await connect();
  const nextEcho = new Promise<Buffer>((resolve) => next.once("data", resolve));
  next.write("reconnected");
  expect((await nextEcho).toString()).toBe("reconnected");
  expect(proxy.url).toBe(stableURL);
  expect(proxy.stats.accepted).toBe(2);
  await proxy.dispose();
  await proxy.dispose();
});

it.each([false, true])(
  "loses only the selected ACK (armed after connect: %s)",
  async (armAfterConnect) => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no port");
    const proxy = await startRuntimeWsProxy(`ws://127.0.0.1:${String(address.port)}/ws/runtime`);
    proxies.push(proxy);
    let gate = armAfterConnect ? undefined : proxy.loseNextAck("RunDevServer");
    const connected = once(server, "connection");
    const runtime = new WebSocket(proxy.url);
    try {
      await once(runtime, "open");
      const [control] = (await connected) as [WebSocket];
      gate ??= proxy.loseNextAck("RunDevServer");
      const command = {
        kind: "command",
        commandId: "selected-command",
        command: { type: "RunDevServer" },
      };
      const forwarded = once(runtime, "message");
      control.send(JSON.stringify(command));
      expect(JSON.parse(String((await forwarded)[0]))).toEqual(command);
      expect(gate.commandId).toBe(command.commandId);

      const received: RawData[] = [];
      control.on("message", (bytes) => received.push(bytes));
      const unrelated = { kind: "commandAck", commandId: "another-command", accepted: true };
      const unrelatedAck = once(control, "message");
      runtime.send(JSON.stringify(unrelated));
      expect(JSON.parse(String((await unrelatedAck)[0]))).toEqual(unrelated);
      const closed = once(runtime, "close");
      runtime.send(
        JSON.stringify({ kind: "commandAck", commandId: command.commandId, accepted: true }),
      );
      await closed;
      expect(gate).toMatchObject({ commandId: command.commandId, accepted: true, lost: true });
      expect(received).toEqual([Buffer.from(JSON.stringify(unrelated))]);
      expect(proxy.stats.dropped).toBe(1);
    } finally {
      runtime.terminate();
      await proxy.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  },
);

it.each([
  [1, 7],
  [2, 7],
  [3, 7],
  [3, 130],
  [5, 66_000],
])(
  "arms ACK loss between chunks of an ordinary frame (split at %s, padding %s)",
  async (split, padding) => {
    const frame = (value: object) => {
      const body = Buffer.from(JSON.stringify(value));
      const header = Buffer.alloc(body.length < 126 ? 2 : body.length <= 65_535 ? 4 : 10);
      header[0] = 0x81;
      if (body.length < 126) header[1] = body.length;
      else if (body.length <= 65_535) {
        header[1] = 126;
        header.writeUInt16BE(body.length, 2);
      } else {
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(body.length), 2);
      }
      return Buffer.concat([header, body]);
    };
    const readBytes = (socket: Socket, length: number) =>
      new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        let received = 0;
        const read = (bytes: Buffer) => {
          chunks.push(bytes);
          received += bytes.length;
          if (received >= length) {
            socket.off("data", read);
            resolve(Buffer.concat(chunks));
          }
        };
        socket.on("data", read);
      });
    const server = createServer();
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no port");
    const proxy = await startRuntimeWsProxy(`ws://127.0.0.1:${String(address.port)}/ws/runtime`);
    proxies.push(proxy);
    const connected = once(server, "connection");
    const url = new URL(proxy.url);
    const runtime = createConnection({ host: url.hostname, port: Number(url.port) });
    sockets.push(runtime);
    await once(runtime, "connect");
    const [upstream] = (await connected) as [Socket];
    sockets.push(upstream);
    const request = Buffer.from("GET /ws/runtime HTTP/1.1\r\nUpgrade: websocket\r\n\r\n");
    const requestForwarded = readBytes(upstream, request.length);
    runtime.write(request);
    expect(await requestForwarded).toEqual(request);
    const response = Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
    const upgraded = readBytes(runtime, response.length);
    upstream.write(response);
    expect(await upgraded).toEqual(response);

    const first = frame({ kind: "noop", body: "x".repeat(padding) });
    const prefixForwarded = readBytes(runtime, split);
    upstream.write(first.subarray(0, split));
    expect(await prefixForwarded).toEqual(first.subarray(0, split));
    const gate = proxy.loseNextAck("RunDevServer");
    const command = frame({
      kind: "command",
      commandId: "selected-command",
      command: { type: "RunDevServer" },
    });
    const rest = Buffer.concat([first.subarray(split), command]);
    const restForwarded = readBytes(runtime, rest.length);
    upstream.write(rest);
    expect(await restForwarded).toEqual(rest);
    expect(gate.commandId).toBe("selected-command");

    const received: Buffer[] = [];
    upstream.on("data", (bytes: Buffer) => received.push(bytes));
    const closed = once(upstream, "close");
    runtime.write(frame({ kind: "commandAck", commandId: "selected-command", accepted: true }));
    await closed;
    expect(received).toEqual([]);
    expect(gate).toMatchObject({ commandId: "selected-command", accepted: true, lost: true });
    expect(proxy.stats.dropped).toBe(1);
  },
);

it.each([
  { upload: true, armed: false },
  { upload: true, armed: true },
  { upload: false, armed: false },
  { upload: false, armed: true },
])("passes ordinary HTTP without parsing WS frames: %j", async ({ upload, armed }) => {
  // Opaque HTTP body bytes must not become a WS header with a 64-bit length.
  const body = Buffer.from("\x81\x7f12345678", "latin1");
  const received: Buffer[] = [];
  const server = createHttpServer((request, response) => {
    request.on("data", (chunk: Buffer) => received.push(chunk));
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(body);
    });
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture has no port");
  const proxy = await startRuntimeWsProxy(`ws://127.0.0.1:${String(address.port)}/ws/runtime`);
  proxies.push(proxy);
  if (armed) proxy.loseNextAck("RunDevServer");
  const url = new URL("/api/runtime/diff-snapshots", proxy.url);
  url.protocol = "http:";
  const response = await fetch(url, {
    method: upload ? "POST" : "GET",
    body: upload ? body : undefined,
    signal: AbortSignal.timeout(5000),
  });
  expect(response.status).toBe(200);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
  expect(Buffer.concat(received)).toEqual(upload ? body : Buffer.alloc(0));
});

it("forwards KBS bootstrap HTTP at the bridge origin, preserving evidence, cookies and resources", async () => {
  const received: {
    method: string | undefined;
    path: string | undefined;
    body: string;
    cookie: string | undefined;
    authorization: string | undefined;
  }[] = [];
  const upstream = createHttpServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
      received.push({
        method: request.method,
        path: request.url,
        body: Buffer.concat(chunks).toString("utf8"),
        cookie: request.headers.cookie,
        authorization: request.headers.authorization,
      });
      response.setHeader("Cache-Control", "private, no-store");
      if (request.url === "/api/kbs/v0/auth") {
        response.setHeader("Set-Cookie", "kbs-session-id=fixture; HttpOnly; Path=/api/kbs/v0");
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end('{"nonce":"fixture-nonce"}');
      } else if (request.url === "/api/kbs/v0/attest") {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end('{"token":"fixture-token","accountId":"account"}');
      } else {
        response
          .writeHead(409, { "Content-Type": "application/json" })
          .end('{"error":"stale_admission"}');
      }
    })().catch(() => response.writeHead(500).end());
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("HTTP fixture has no port");
  const bridge = await startRuntimeProviderBridge(
    `ws://127.0.0.1:${String(address.port)}/ws/runtime`,
  );
  const origin = new URL(bridge.url);
  origin.protocol = "http:";
  const base = origin.origin + "/api/kbs/v0";
  try {
    const authBody =
      '{"version":"0.1.0","tee":"unc-software","extra-params":{"runtimeId":"runtime"}}';
    const auth = await fetch(base + "/auth", { method: "POST", body: authBody });
    expect(auth.status).toBe(200);
    expect(await auth.json()).toEqual({ nonce: "fixture-nonce" });
    expect(auth.headers.get("cache-control")).toBe("private, no-store");
    const cookie = auth.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toBe("kbs-session-id=fixture");
    const evidence =
      '{"tee-pubkey":{"kty":"OKP","crv":"X25519","x":"fixture"},"tee-evidence":{"runtimeId":"runtime","apiKey":"secret","nonce":"fixture-nonce"}}';
    const attest = await fetch(base + "/attest", {
      method: "POST",
      headers: { Cookie: cookie ?? "" },
      body: evidence,
    });
    expect(await attest.json()).toEqual({ token: "fixture-token", accountId: "account" });
    const resource = await fetch(base + "/resource/account/account-key/current", {
      headers: { Authorization: "Bearer fixture-token" },
    });
    expect(resource.status).toBe(409);
    expect(await resource.json()).toEqual({ error: "stale_admission" });
    expect(received).toEqual([
      {
        method: "POST",
        path: "/api/kbs/v0/auth",
        body: authBody,
        cookie: undefined,
        authorization: undefined,
      },
      {
        method: "POST",
        path: "/api/kbs/v0/attest",
        body: evidence,
        cookie: "kbs-session-id=fixture",
        authorization: undefined,
      },
      {
        method: "GET",
        path: "/api/kbs/v0/resource/account/account-key/current",
        body: "",
        cookie: undefined,
        authorization: "Bearer fixture-token",
      },
    ]);
    expect((await fetch(origin.origin + "/not-kbs")).status).toBe(404);
    expect(received).toHaveLength(3);
    bridge.assertNoErrors();
  } finally {
    await bridge.dispose();
    await new Promise<void>((resolve) =>
      upstream.close(() => {
        resolve();
      }),
    );
  }
});
