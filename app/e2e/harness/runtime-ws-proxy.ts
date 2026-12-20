import { createServer, createConnection, type Socket } from "node:net";
import type { CommandAckMessage } from "@/server/runtime/protocol";

export interface RuntimeWsProxy {
  url: string;
  drop: () => void;
  block: () => void;
  unblock: () => void;
  dispose: () => Promise<void>;
  /** Suppress only the acceptance ACK for the next matching runtime command. */
  loseNextAck: (commandType: string) => { commandId?: string; accepted?: boolean; lost: boolean };
  /**
   * Hold the next matching runtime command and every frame after it until
   * `release`; `entered` resolves once that command reaches the proxy.
   */
  holdNextCommand: (commandType: string) => { entered: Promise<void>; release: () => void };
  /** Opt-in read-only observation; frames retain their original wire bytes. */
  beginAudit: () => void;
  audit: readonly RuntimeWireAudit[];
  stats: { accepted: number; refused: number; active: number; dropped: number };
}

/** Inspect complete, uncompressed text frames while preserving their original wire bytes. */
export interface RuntimeWireAudit {
  sequence: number;
  direction: "command" | "runtime";
  message: ProxyMessage;
}
export interface ProxyMessage {
  kind?: string;
  commandId?: string;
  command?: {
    type?: string;
    agentId?: string;
    executionGeneration?: number;
    spawnIncarnationId?: string;
    sessionId?: string;
    expectedExecutionGeneration?: number;
    expectedSpawnIncarnationId?: string;
    keepWorktree?: boolean;
  };
  signal?: {
    type?: string;
    agentId?: string;
    executionGeneration?: number;
    spawnIncarnationId?: string;
  };
  accepted?: boolean;
  result?: CommandAckMessage["result"];
}

function inspectFrames(
  inspecting: () => boolean,
  onFrame: (message: ProxyMessage) => boolean,
  forward: (bytes: Buffer) => void,
) {
  let upgradeHead: Buffer = Buffer.alloc(0);
  let passthrough = false;
  let upgraded = false;
  let header: Buffer = Buffer.alloc(0);
  let headerSize = 2;
  let remaining: number | null = null;
  let inspect = false;
  let parts: Buffer[] = [];
  return (bytes: Buffer) => {
    if (passthrough) {
      forward(bytes);
      return;
    }
    const output: Buffer[] = [];
    let cursor = 0;
    if (!upgraded) {
      const combined = Buffer.concat([upgradeHead, bytes]);
      const end = combined.indexOf("\r\n\r\n");
      if (end < 0) {
        upgradeHead = combined;
        forward(bytes);
        return;
      }
      // Runtime-origin HTTP uploads (for example diff snapshots) share this
      // host. Only an actual WebSocket upgrade admits frame parsing; ordinary
      // HTTP headers and bodies remain an opaque byte stream in both directions.
      const head = combined.subarray(0, end + 4).toString("latin1");
      const websocket = /(?:^|\r\n)upgrade:\s*websocket\s*\r\n/i.test(head);
      const upgrade = /^(?:GET .+ HTTP\/1\.[01]\r\n|HTTP\/1\.[01] 101\b)/i.test(head);
      if (!websocket || !upgrade) {
        passthrough = true;
        upgradeHead = Buffer.alloc(0);
        forward(bytes);
        return;
      }
      cursor = end + 4 - upgradeHead.length;
      output.push(bytes.subarray(0, cursor));
      upgradeHead = Buffer.alloc(0);
      upgraded = true;
    }
    const finishFrame = () => {
      if (inspect) {
        const frame = Buffer.concat(parts);
        let send = true;
        const first = header.readUInt8(0);
        if ((first & 15) === 1) {
          if ((first & 0xc0) !== 0x80)
            throw new Error("ACK-loss proxy requires unfragmented, uncompressed text");
          const masked = (header.readUInt8(1) & 128) !== 0;
          const payload = Buffer.from(frame.subarray(headerSize));
          if (masked)
            for (let i = 0; i < payload.length; i++)
              payload[i] = payload.readUInt8(i) ^ header.readUInt8(headerSize - 4 + (i % 4));
          send = onFrame(JSON.parse(payload.toString("utf8")));
        }
        if (send) output.push(frame);
      }
      header = Buffer.alloc(0);
      headerSize = 2;
      remaining = null;
      parts = [];
    };
    while (cursor < bytes.length) {
      if (remaining === null) {
        // Freeze inspection at the frame's first byte. Arming mid-frame only
        // affects the following frame; forwarded prefixes cannot be retracted.
        if (header.length === 0) inspect = inspecting();
        const end = Math.min(bytes.length, cursor + headerSize - header.length);
        const chunk = bytes.subarray(cursor, end);
        header = Buffer.concat([header, chunk]);
        if (inspect) parts.push(chunk);
        else output.push(chunk);
        cursor = end;
        if (header.length < headerSize) continue;
        const second = header.readUInt8(1);
        const shortLength = second & 127;
        headerSize =
          2 +
          (shortLength === 126 ? 2 : shortLength === 127 ? 8 : 0) +
          ((second & 128) !== 0 ? 4 : 0);
        if (header.length < headerSize) continue;
        if (shortLength === 127) {
          const wide = header.readBigUInt64BE(2);
          if (wide > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Oversized WS frame");
          remaining = Number(wide);
        } else remaining = shortLength === 126 ? header.readUInt16BE(2) : shortLength;
      }
      const end = Math.min(bytes.length, cursor + remaining);
      const chunk = bytes.subarray(cursor, end);
      if (inspect) parts.push(chunk);
      else output.push(chunk);
      remaining -= chunk.length;
      cursor = end;
      if (remaining === 0) finishFrame();
    }
    // Retain raw chunk forwarding, including HTTP plus frames in one write.
    if (output.length > 0) forward(Buffer.concat(output));
  };
}

/** Forward the HTTP upgrade and WS frames, with an opt-in one-shot command ACK loss. */
export async function startRuntimeWsProxy(upstreamURL: string): Promise<RuntimeWsProxy> {
  const upstream = new URL(upstreamURL);
  if (upstream.protocol !== "ws:") throw new Error("Runtime TCP proxy requires ws:// upstream");
  const stats = { accepted: 0, refused: 0, active: 0, dropped: 0 };
  const sockets = new Set<Socket>();
  let blocked = false;
  let auditing = false;
  const audit: RuntimeWireAudit[] = [];
  let gate: { type: string; commandId?: string; accepted?: boolean; lost: boolean } | undefined;
  let hold: { type: string; held: boolean; queue: (() => void)[]; entered: () => void } | undefined;
  const server = createServer((downstream) => {
    if (blocked) {
      stats.refused++;
      downstream.destroy();
      return;
    }
    stats.accepted++;
    stats.active++;
    const remote = createConnection({ host: upstream.hostname, port: Number(upstream.port || 80) });
    sockets.add(downstream);
    sockets.add(remote);
    remote.on(
      "data",
      inspectFrames(
        () => auditing || (gate !== undefined && !gate.lost) || (hold !== undefined && !hold.held),
        (message) => {
          if (auditing) audit.push({ sequence: audit.length, direction: "command", message });
          const row = message;
          if (gate && !gate.commandId && row.kind === "command" && row.command?.type === gate.type)
            gate.commandId = row.commandId;
          if (hold && !hold.held && row.kind === "command" && row.command?.type === hold.type) {
            hold.held = true;
            hold.entered();
          }
          return true;
        },
        (bytes) => {
          if (hold?.held) hold.queue.push(() => downstream.write(bytes));
          else downstream.write(bytes);
        },
      ),
    );
    downstream.on(
      "data",
      inspectFrames(
        () => auditing || (gate !== undefined && !gate.lost),
        (message) => {
          if (auditing) audit.push({ sequence: audit.length, direction: "runtime", message });
          const row = message;
          if (
            gate?.commandId &&
            !gate.lost &&
            row.kind === "commandAck" &&
            row.commandId === gate.commandId
          ) {
            gate.accepted = row.accepted;
            gate.lost = true;
            stats.dropped++;
            // Keep reconnects available: only this command's ACK is lost.
            downstream.destroy();
            remote.destroy();
            return false;
          }
          return true;
        },
        (bytes) => remote.write(bytes),
      ),
    );
    const close = () => {
      downstream.destroy();
      remote.destroy();
    };
    downstream.on("error", close);
    remote.on("error", close);
    downstream.on("close", () => {
      stats.active--;
      sockets.delete(downstream);
      close();
    });
    remote.on("close", () => {
      sockets.delete(remote);
      close();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Runtime proxy has no TCP port");
  const drop = () => {
    stats.dropped += stats.active;
    for (const socket of sockets) socket.destroy();
  };
  let disposal: Promise<void> | undefined;
  return {
    url: `ws://127.0.0.1:${String(address.port)}${upstream.pathname}${upstream.search}`,
    stats,
    audit,
    beginAudit: () => {
      auditing = true;
    },
    loseNextAck: (type) => {
      if (gate && !gate.lost) throw new Error("ACK-loss gate already armed");
      gate = { type, lost: false };
      return gate;
    },
    holdNextCommand: (type) => {
      if (hold) throw new Error("Command hold already armed");
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const armed = { type, held: false, queue: [] as (() => void)[], entered };
      hold = armed;
      return {
        entered: reached,
        release: () => {
          if (hold !== armed) return;
          hold = undefined;
          for (const write of armed.queue) write();
        },
      };
    },
    drop,
    block: () => {
      blocked = true;
    },
    unblock: () => {
      blocked = false;
    },
    dispose: () => {
      blocked = true;
      drop();
      disposal ??= new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return disposal;
    },
  };
}
