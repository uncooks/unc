import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { createTunnelRegistry } from "@/server/preview/tunnel-registry";
import { PreviewCoordinator, type PreviewCommands } from "@/server/preview/coordinator";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaTestNetwork } from "./replica";
import {
  decodeFrame,
  encodeFrame,
  rawDataToBuffer,
  type FrameHeader,
} from "@/server/preview/frame";
import type { PreviewRecord } from "@/server/preview/state";

export class PreviewTestSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Buffer[] = [];
  readonly text: string[] = [];
  readonly pings: string[] = [];
  autoPong = true;
  onSend?: (header: FrameHeader, payload: Buffer) => void;
  send(data: Buffer | string): void {
    if (typeof data === "string") this.text.push(data);
    else {
      this.sent.push(data);
      const { header, payload } = decodeFrame(data);
      this.onSend?.(header, payload);
    }
  }
  receive(header: FrameHeader, payload?: Buffer): void {
    this.emit("message", encodeFrame(header, payload));
  }
  ping(nonce = ""): void {
    this.pings.push(nonce);
    if (this.autoPong) this.emit("pong", Buffer.from(nonce));
  }
  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
  terminate(): void {
    this.close();
  }
  ws(): WebSocket {
    return this as never as WebSocket;
  }
}

export async function previewReplicaPair() {
  const network = replicaTestNetwork();
  const ioA = network.endpoint(),
    ioB = network.endpoint();
  const ta = new ReplicaTransport(ioA.io),
    tb = new ReplicaTransport(ioB.io);
  await ta.start();
  await tb.start();
  const starts: PreviewRecord[] = [],
    stops: PreviewRecord[] = [];
  const sockets = new Map<string, PreviewTestSocket>();
  const upstream = { alive: true };
  const commands: PreviewCommands = {
    start: async (record) => {
      starts.push(record);
      const admission = await b.state.admit(record);
      if (!admission) throw new Error("admission refused");
      const ws = new PreviewTestSocket();
      sockets.set(record.tunnelId, ws);
      ws.onSend = (header, payload) => {
        if (!upstream.alive) return;
        if (header.type === "httpReqEnd") {
          ws.receive({ type: "httpResHead", id: header.id, status: 200, headers: {} });
          ws.receive({ type: "httpResBody", id: header.id }, Buffer.from("dashboard"));
          ws.receive({ type: "httpResEnd", id: header.id });
        }
        if (header.type === "wsOpen") ws.receive({ type: "wsOpenAck", id: header.id });
        if (header.type === "wsData") ws.receive(header, payload);
      };
      if (!(await b.install(admission, ws.ws()))) throw new Error("ready refused");
    },
    stop: (record) => {
      stops.push(record);
      if (record.service === "playwright") upstream.alive = false;
      return Promise.resolve();
    },
  };
  const a = new PreviewCoordinator(ta, createTunnelRegistry(), commands);
  const b = new PreviewCoordinator(tb, createTunnelRegistry(), commands);
  return {
    a,
    b,
    ta,
    tb,
    ioA,
    ioB,
    starts,
    stops,
    sockets,
    upstream,
    network,
    async close() {
      await a.close();
      await b.close();
      await ta.close();
      await tb.close();
    },
  };
}

/** Actual shared HTTP/WS dashboard, including the runtime's agent-wide stop side effect. */
export async function sharedPreviewDashboard(pair: Awaited<ReturnType<typeof previewReplicaPair>>) {
  const { createServer } = await import("node:http");
  const { WebSocketServer } = await import("ws");
  const server = createServer((req, res) => {
    const body: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      body.push(chunk);
    });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("dashboard");
      res.end(Buffer.concat(body));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) =>
    ws.on("message", (data, binary) => {
      ws.send(data, { binary });
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing dashboard address");
  const base = `http://127.0.0.1:${String(address.port)}`;
  const stop = pair.a.commands.stop.bind(pair.a.commands);
  pair.a.commands.stop = async (record) => {
    await stop(record);
    if (record.service === "playwright") {
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      server.close();
    }
  };
  const clients = new Set<WebSocket>();
  function attach(socket: PreviewTestSocket): void {
    const requests = new Map<
      string,
      { header: Extract<FrameHeader, { type: "httpReq" }>; body: Buffer[]; abort: AbortController }
    >();
    const streams = new Map<string, WebSocket>();
    socket.onSend = (header, payload) => {
      if (header.type === "httpReq")
        requests.set(header.id, { header, body: [], abort: new AbortController() });
      if (header.type === "httpReqBody") requests.get(header.id)?.body.push(payload);
      if (header.type === "httpAbort") {
        requests.get(header.id)?.abort.abort();
        requests.delete(header.id);
      }
      if (header.type === "httpReqEnd") {
        const request = requests.get(header.id);
        if (!request) return;
        void (async () => {
          try {
            const response = await fetch(base + request.header.path, {
              method: request.header.method,
              headers: request.header.headers,
              ...(request.header.method === "GET" ? {} : { body: Buffer.concat(request.body) }),
              signal: request.abort.signal,
            });
            socket.receive({
              type: "httpResHead",
              id: header.id,
              status: response.status,
              headers: Object.fromEntries(response.headers),
            });
            if (response.body)
              for await (const chunk of response.body)
                socket.receive({ type: "httpResBody", id: header.id }, Buffer.from(chunk));
            socket.receive({ type: "httpResEnd", id: header.id });
          } catch {
            socket.receive({ type: "httpError", id: header.id, message: "upstream unavailable" });
          } finally {
            requests.delete(header.id);
          }
        })();
      }
      if (header.type === "wsOpen") {
        const ws = new WebSocket(base.replace("http:", "ws:") + header.path);
        streams.set(header.id, ws);
        clients.add(ws);
        ws.on("open", () => {
          socket.receive({ type: "wsOpenAck", id: header.id });
        });
        ws.on("message", (data, binary) => {
          socket.receive({ type: "wsData", id: header.id, binary }, rawDataToBuffer(data));
        });
        ws.on("error", () => {
          socket.receive({ type: "wsOpenErr", id: header.id, message: "upstream unavailable" });
        });
        ws.on("close", () => {
          clients.delete(ws);
          streams.delete(header.id);
        });
      }
      if (header.type === "wsData")
        streams.get(header.id)?.send(payload, { binary: header.binary });
      if (header.type === "wsClose") streams.get(header.id)?.close();
    };
    socket.once("close", () => {
      for (const request of requests.values()) request.abort.abort();
      for (const ws of streams.values()) ws.terminate();
    });
  }
  return {
    attach,
    base,
    async close() {
      for (const ws of clients) ws.terminate();
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
      wss.close();
    },
  };
}
