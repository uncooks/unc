import { jsonValueSchema } from "@/lib/json-value";
import type { GithubGitProxy } from "./github-git-proxy";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  controlPlaneToRuntimeMessageSchema,
  signalEnvelopeSchema,
  RUNTIME_PROTOCOL_VERSION,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import { buildFakeRuntimeResult, type FakeProviderOpResults } from "../helpers/fake-runtime";

/** Provider I/O only is scripted; admission, agents, sessions and Git run on the real runtime. */
export async function startRuntimeProviderBridge(
  upstreamURL: string,
  gitProxy?: GithubGitProxy,
  options?: {
    scriptGithub?: boolean;
    beforePushReport?: (pushId: string) => Promise<void>;
    beforeForward?: (message: ControlPlaneToRuntimeMessage) => Promise<void>;
    /** Awaited before a GitPush frame reaches the runtime. */
    beforeGitPush?: (commandId: string) => Promise<void>;
  },
) {
  const upstream = new URL(upstreamURL);
  if (upstream.protocol !== "ws:" || !["127.0.0.1", "localhost"].includes(upstream.hostname))
    throw new Error("The provider bridge requires a loopback control plane");
  const httpOrigin = new URL(upstream);
  httpOrigin.protocol = "http:";
  const httpServer = createServer((request, response) => {
    const snapshot = request.method === "POST" && request.url === "/api/runtime/diff-snapshots";
    if (!request.url || (!snapshot && !request.url.startsWith("/api/kbs/v0/"))) {
      response.writeHead(404).end();
      return;
    }
    // Admission uses the WS origin. Forward its HTTP exchanges unchanged to the real CP.
    const forwarded = httpRequest(
      new URL(request.url, httpOrigin),
      {
        method: request.method,
        headers: { ...request.headers, host: httpOrigin.host },
      },
      (remote) => {
        response.writeHead(remote.statusCode ?? 502, remote.headers);
        remote.on("error", () => response.destroy());
        remote.pipe(response);
      },
    );
    forwarded.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.on("aborted", () => forwarded.destroy());
    response.on("close", () => {
      if (!response.writableFinished) forwarded.destroy();
    });
    request.pipe(forwarded);
  });
  const server = new WebSocketServer({ server: httpServer });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Provider bridge has no port");
  const sockets = new Set<WebSocket>();
  const errors: Error[] = [];
  const operations: string[] = [];
  const gitPushes: string[] = [];
  const repositories = new Map<string, string>();
  let results: FakeProviderOpResults | undefined;
  const bytes = (data: RawData) =>
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  server.on("connection", (runtime) => {
    const remote = new WebSocket(upstream);
    sockets.add(runtime);
    sockets.add(remote);
    const pending: Buffer[] = [];
    remote.on("open", () => {
      for (const data of pending.splice(0)) remote.send(data, { binary: false });
    });
    runtime.on("message", (data) => {
      const chunk = bytes(data);
      const forward = () => {
        if (remote.readyState === WebSocket.OPEN) remote.send(chunk, { binary: false });
        else if (remote.readyState === WebSocket.CONNECTING) pending.push(chunk);
      };
      if (options?.beforePushReport) {
        const frame = signalEnvelopeSchema.safeParse(JSON.parse(chunk.toString("utf8"))).data;
        if (frame?.signal.type === "GitPushFinished") {
          void options
            .beforePushReport(frame.signal.pushId)
            .then(forward)
            .catch((error: Error) => {
              errors.push(error);
              runtime.terminate();
            });
          return;
        }
      }
      forward();
    });
    remote.on("message", (data) => {
      void (async () => {
        const raw = jsonValueSchema.parse(JSON.parse(bytes(data).toString("utf8")));
        const parsed = controlPlaneToRuntimeMessageSchema.safeParse(raw);
        if (
          parsed.success &&
          options?.scriptGithub !== false &&
          parsed.data.command.type === "ProviderOp" &&
          parsed.data.command.provider === "github"
        ) {
          const { commandId, command } = parsed.data;
          operations.push(command.op.type);
          try {
            const result = await buildFakeRuntimeResult(command, { ProviderOp: results });
            remote.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId,
                accepted: true,
                result,
              }),
            );
          } catch (error) {
            errors.push(
              error instanceof Error ? error : new Error("Provider bridge operation failed"),
            );
            remote.send(
              JSON.stringify({
                v: RUNTIME_PROTOCOL_VERSION,
                kind: "commandAck",
                commandId,
                accepted: false,
                error: "Provider fixture operation failed",
              }),
            );
          }
        } else {
          if (parsed.success) await options?.beforeForward?.(parsed.data);
          if (parsed.success && parsed.data.command.type === "GitPush") {
            await options?.beforeGitPush?.(parsed.data.commandId);
            gitPushes.push(parsed.data.commandId);
          }
          // All execution and credentialed Git commands retain their original bytes.
          // A local CONNECT fixture serves the canonical GitHub URL without URL rewriting.
          runtime.send(bytes(data), { binary: false });
        }
      })().catch((error: Error) => {
        errors.push(error);
        runtime.terminate();
        remote.terminate();
      });
    });
    runtime.on("ping", (data) => {
      if (remote.readyState === WebSocket.OPEN) remote.ping(data);
    });
    remote.on("ping", (data) => {
      if (runtime.readyState === WebSocket.OPEN) runtime.ping(data);
    });
    for (const socket of [runtime, remote]) {
      socket.on("error", (error) => {
        errors.push(error);
        runtime.terminate();
        remote.terminate();
      });
      socket.on("close", () => {
        sockets.delete(socket);
        runtime.terminate();
        remote.terminate();
      });
    }
  });
  let disposal: Promise<void> | undefined;
  return {
    url: `ws://127.0.0.1:${String(address.port)}/ws/runtime`,
    operations,
    gitPushes,
    setResults(value: FakeProviderOpResults) {
      results = value;
    },
    bindRepository(canonical: string, local: string, apiOrigin?: string) {
      const source = new URL(canonical);
      const target = new URL(local);
      if (
        source.protocol !== "https:" ||
        source.hostname !== "github.com" ||
        target.protocol !== "https:" ||
        target.hostname !== "127.0.0.1" ||
        source.username ||
        source.password ||
        target.username ||
        target.password
      )
        throw new Error(
          "Expected a credential-free GitHub fixture and HTTPS loopback smart-Git backing",
        );
      if (repositories.has(canonical) && repositories.get(canonical) !== local)
        throw new Error("Fixture repository binding is immutable");
      gitProxy?.bindRepository(canonical, local, apiOrigin);
      repositories.set(canonical, local);
      repositories.set(`${canonical}.git`, `${local}.git`);
    },
    failureMessages: () => errors.map((error) => error.message.slice(0, 500)),
    assertNoErrors() {
      if (errors.length) throw new AggregateError(errors, "Runtime provider bridge failed");
    },
    dispose() {
      disposal ??= new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.terminate();
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          httpServer.close((httpError) => {
            if (httpError) reject(httpError);
            else resolve();
          });
          httpServer.closeIdleConnections();
        });
      });
      return disposal;
    },
  };
}

export type RuntimeProviderBridge = Awaited<ReturnType<typeof startRuntimeProviderBridge>>;
