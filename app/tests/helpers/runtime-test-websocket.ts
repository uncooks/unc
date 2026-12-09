import WsWebSocket, { type RawData } from "ws";
import { z } from "zod";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import { handshakeAckSchema } from "@/server/runtime/protocol";
import { authorityForRuntime, localReadySessions } from "@/server/runtime/connection";
import { waitFor } from "./assert";
import { type AppDb, getDb } from "@/server/db/client";
import { admissionProofFor, issueTestAdmissionToken } from "./runtime-admission";

const handshakeFrameSchema = z
  .object({
    signal: z
      .object({
        type: z.literal("Handshake"),
        runtimeId: z.string(),
        connectionId: z.string(),
        apiKey: z.string(),
      })
      .loose(),
  })
  .loose();

/** Runtime client for signal/command tests. Admission tests use raw ws clients. */
class WebSocket extends WsWebSocket {
  admissionKeyPair?: ReturnType<typeof generateAccountKeyPair>;
  admissionToken?: string;
  admissionPending = false;
  admissionRuntimeId?: string;
  admissionConnectionId?: string;
  private admissionCloseError?: Error;
  admissionQueue: (() => void)[] = [];

  /** Mint fixture credentials before recording SQL budgets for the WS lane. */
  async issueAdmission(db: AppDb, runtime: { runtimeId: string; apiKey: string }): Promise<void> {
    this.admissionKeyPair ??= generateAccountKeyPair();
    const pair = await this.admissionKeyPair;
    this.admissionToken = await issueTestAdmissionToken(db, runtime, pair.publicKey);
  }

  override send(data: Parameters<WsWebSocket["send"]>[0], cb?: (err?: Error) => void): void;
  override send(
    data: Parameters<WsWebSocket["send"]>[0],
    options: { mask?: boolean; binary?: boolean; compress?: boolean; fin?: boolean },
    cb?: (err?: Error) => void,
  ): void;
  override send(
    data: Parameters<WsWebSocket["send"]>[0],
    optionsOrCallback?:
      | { mask?: boolean; binary?: boolean; compress?: boolean; fin?: boolean }
      | ((err?: Error) => void),
    cb?: (err?: Error) => void,
  ): void {
    const send = (payload: typeof data) => {
      if (typeof optionsOrCallback === "function") super.send(payload, optionsOrCallback);
      else super.send(payload, optionsOrCallback ?? {}, cb);
    };
    let handshake: z.infer<typeof handshakeFrameSchema> | undefined;
    if (typeof data === "string") {
      try {
        const parsed = handshakeFrameSchema.safeParse(JSON.parse(data));
        if (parsed.success) handshake = parsed.data;
      } catch {
        // Malformed-frame tests send their original bytes.
      }
    }
    if (handshake) {
      this.admissionPending = true;
      const frame = handshake;
      this.admissionRuntimeId = frame.signal.runtimeId;
      this.admissionConnectionId = frame.signal.connectionId;
      this.admissionKeyPair ??= generateAccountKeyPair();
      void this.admissionKeyPair.then(async (pair) => {
        if (this.readyState !== WsWebSocket.OPEN) return;
        const { apiKey, ...signal } = frame.signal;
        this.admissionToken ??= await issueTestAdmissionToken(
          getDb(),
          { runtimeId: signal.runtimeId, apiKey },
          pair.publicKey,
        );
        send(
          JSON.stringify({
            ...frame,
            signal: {
              ...signal,
              admission: {
                kind: "local",
                admissionToken: this.admissionToken,
                runtimePublicKey: pair.publicKey,
              },
            },
          }),
        );
      });
      return;
    }
    if (this.admissionPending)
      this.admissionQueue.push(() => {
        send(data);
      });
    else send(data);
  }

  async waitForAdmission(): Promise<void> {
    let failure: Error | undefined;
    const onError = (error: Error) => {
      failure = new Error(`Runtime admission socket error: ${error.message}`, { cause: error });
    };
    const onClose = () => {
      failure = this.admissionCloseError;
    };
    this.on("error", onError);
    this.on("close", onClose);
    try {
      await waitFor(
        () => {
          if (failure) throw failure;
          if (this.readyState === WsWebSocket.CLOSED) {
            throw this.admissionCloseError ?? new Error("Runtime admission socket is closed");
          }
          return (
            this.admissionRuntimeId !== undefined &&
            this.admissionConnectionId !== undefined &&
            authorityForRuntime(this.admissionRuntimeId)?.connectionId ===
              this.admissionConnectionId
          );
        },
        { timeout: 10_000, message: "Runtime proof did not install its exact session" },
      );
    } finally {
      this.off("error", onError);
      this.off("close", onClose);
    }
  }

  async waitForReady(): Promise<void> {
    await waitFor(
      () =>
        localReadySessions().some(
          (session) =>
            session.runtimeId === this.admissionRuntimeId &&
            session.connectionId === this.admissionConnectionId,
        ),
      { timeout: 10_000, message: "Runtime snapshot did not reconcile its exact session" },
    );
  }

  // eslint-disable-next-line @typescript-eslint/no-restricted-types -- EventEmitter forwards arbitrary transport arguments.
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    if (event === "message" && this.admissionPending && this.admissionKeyPair) {
      const raw = args[0] as RawData;
      const text = Array.isArray(raw)
        ? Buffer.concat(raw).toString()
        : Buffer.from(raw as ArrayBuffer).toString();
      let ack: z.infer<typeof handshakeAckSchema> | undefined;
      try {
        const parsed = handshakeAckSchema.safeParse(JSON.parse(text));
        if (parsed.success) ack = parsed.data;
      } catch {
        // Non-JSON messages remain observable by the test.
      }
      if (ack) {
        const challenge = ack;
        void this.admissionKeyPair.then(async (pair) => {
          try {
            if (!this.admissionToken) throw new Error("Missing pre-issued admission token");
            const proof = await admissionProofFor(challenge, pair.privateKey, this.admissionToken);
            if (this.readyState !== WsWebSocket.OPEN) return;
            super.send(JSON.stringify(proof));
            this.admissionPending = false;
            for (const send of this.admissionQueue.splice(0)) send();
          } finally {
            pair.privateKey.fill(0);
          }
        });
        return true;
      }
    }
    if (event === "close") {
      const code = typeof args[0] === "number" ? args[0] : 1006;
      const reason = Buffer.isBuffer(args[1]) ? args[1].toString("utf8") : "";
      this.admissionCloseError = new Error(
        `Runtime admission socket closed (${String(code)}): ${reason || "no reason"}`,
      );
      this.admissionQueue.length = 0;
      void this.admissionKeyPair?.then((pair) => {
        pair.privateKey.fill(0);
      });
    }
    return super.emit(event, ...args);
  }
}

export default WebSocket;
