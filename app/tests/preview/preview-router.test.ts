import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { previewReplicaPair, PreviewTestSocket, sharedPreviewDashboard } from "../helpers/preview";
import { bindPreviewViewer } from "@/server/preview/viewer-connection";
import { ulid } from "ulid";
import { decodeFrame, encodeFrame, type FrameHeader } from "@/server/preview/frame";
import type { ReplicaTransport } from "@/server/replica/transport";
import { signTunnelToken, verifyTunnelToken } from "@/server/preview/token";
import { PREVIEW_START_MS } from "@/server/preview/state";
import { useFakeContentionClock } from "../helpers/contention-clock";

afterEach(() => vi.useRealTimers());
describe("cross-replica preview ownership", () => {
  it.each(["dev-server", "playwright"] as const)(
    "fences delayed %s dialbacks and preserves current HTTP/WS streams",
    async (service) => {
      const replicas = await previewReplicaPair();
      const dashboard = await sharedPreviewDashboard(replicas);
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        const t1 = (await replicas.a.state.begin("42", service, "runtime")).record;
        const token = await signTunnelToken({ ...t1 });
        now.mockReturnValue(t1.deadline + 1);
        const t2 = await replicas.a.createViewer("42", service, "runtime", "user", "viewer");
        const current = replicas.sockets.get(t2.tunnelId);
        const handle = await replicas.a.lookup("42", service);
        if (!handle || !current) throw new Error("missing tunnel");
        dashboard.attach(current);
        const frames: string[] = [];
        const closed = vi.fn();
        handle.registerStream("websocket", {
          onFrame: (header, payload) => {
            frames.push(header.type + payload.toString());
          },
          onClose: closed,
        });
        handle.send(encodeFrame({ type: "wsOpen", id: "websocket", path: "/", headers: {} }));
        await vi.waitFor(() => {
          expect(frames).toContain("wsOpenAck");
        });
        const oldClaims = await verifyTunnelToken(token);
        expect(await replicas.b.state.admit(oldClaims)).toBeNull();
        await replicas.a.state.cancel(t1);
        expect(replicas.stops).toHaveLength(0);
        expect(replicas.upstream.alive).toBe(true);
        expect(current.readyState).toBe(WebSocket.OPEN);
        expect((await replicas.b.state.read("42", service))?.viewers.viewer).toBeDefined();
        handle.send(
          encodeFrame(
            { type: "wsData", id: "websocket", binary: false },
            Buffer.from("still live"),
          ),
        );
        await vi.waitFor(() => {
          expect(frames).toContain("wsDatastill live");
        });
        const http: string[] = [];
        handle.registerStream("http", {
          onFrame: (header, payload) => {
            http.push(header.type + payload.toString());
          },
          onClose: vi.fn(),
        });
        handle.send(
          encodeFrame({ type: "httpReq", id: "http", method: "POST", path: "/", headers: {} }),
        );
        handle.send(encodeFrame({ type: "httpReqBody", id: "http" }, Buffer.from("request")));
        handle.send(encodeFrame({ type: "httpReqEnd", id: "http" }));
        await vi.waitFor(() => {
          expect(http).toContain("httpResEnd");
        });
        expect(
          http
            .filter((frame) => frame.startsWith("httpResBody"))
            .map((frame) => frame.slice("httpResBody".length))
            .join(""),
        ).toBe("dashboardrequest");
        expect(await (await fetch(dashboard.base)).text()).toBe("dashboard");
        expect(closed).not.toHaveBeenCalled();
        handle.unregisterStream("http");
        handle.unregisterStream("websocket");
        await vi.waitFor(() => {
          expect(replicas.b.relay.counts().outgoing).toBe(0);
        });
      } finally {
        now.mockRestore();
        await replicas.close();
        await dashboard.close();
      }
    },
  );

  it.each(["dev-server", "playwright"] as const)(
    "cannot advertise %s T1 after its admission expires across installation",
    async (service) => {
      const r = await previewReplicaPair();
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        const t1 = (await r.a.state.begin("42", service, "runtime")).record;
        const admitted = await r.a.state.admit(t1);
        if (!admitted) throw new Error("missing admission");
        const gate = Promise.withResolvers<undefined>();
        const installing = r.a.install(admitted, new PreviewTestSocket().ws(), () => gate.promise);
        now.mockReturnValue(t1.deadline + 1);
        const t2 = await r.b.createViewer("42", service, "runtime", "user", "viewer");
        gate.resolve(undefined);
        expect(await installing).toBe(false);
        expect((await r.a.state.read("42", service))?.tunnelId).toBe(t2.tunnelId);
        expect(r.stops).toHaveLength(0);
        expect(r.upstream.alive).toBe(true);
        expect(r.a.registry.getTunnelById(t1.tunnelId)).toBeUndefined();
        expect(r.b.registry.getTunnelById(t2.tunnelId)?.isAlive()).toBe(true);
      } finally {
        now.mockRestore();
        await r.close();
      }
    },
  );

  it("renews an idle viewer beyond its initial TTL and isolates a second viewer's close", async () => {
    vi.useFakeTimers();
    const r = await previewReplicaPair();
    const viewer = new PreviewTestSocket();
    try {
      r.a.start();
      r.b.start();
      const owner = await r.a.createViewer("42", "playwright", "runtime", "user", "first");
      await bindPreviewViewer(
        viewer.ws(),
        r.a,
        { agentId: "42", service: "playwright", sessionId: "first" },
        () => Promise.resolve("user"),
      );
      await vi.advanceTimersByTimeAsync(150_000);
      expect(viewer.readyState).toBe(WebSocket.OPEN);
      const registered = await r.b.state.read("42", "playwright");
      expect(registered?.viewers.first?.expiresAt).toBeGreaterThan(Date.now());
      expect(viewer.text.length).toBeGreaterThan(3);
      await r.b.createViewer("42", "playwright", "runtime", "user", "second");
      await r.b.closeViewer("42", "playwright", "second", "user");
      await r.b.closeViewer("42", "playwright", "second", "user");
      await r.a.closeViewer("42", "playwright", "missing", "user");
      expect(r.stops).toHaveLength(0);
      expect(r.sockets.get(owner.tunnelId)?.readyState).toBe(WebSocket.OPEN);
      expect((await r.a.state.read("42", "playwright"))?.viewers.first).toBeDefined();
    } finally {
      viewer.close();
      await r.close();
    }
  });

  it("retries a viewer whose owner keeps changing until the startup deadline, then refuses", async () => {
    const r = await previewReplicaPair();
    const clock = useFakeContentionClock();
    try {
      const addViewer = vi.spyOn(r.a.state, "addViewer").mockResolvedValue(false);
      await expect(
        r.a.createViewer("42", "dev-server", "runtime", "user", "viewer"),
      ).rejects.toThrow("Preview tunnel changed while opening viewer");
      expect(clock.elapsed()).toBe(PREVIEW_START_MS);
      expect(addViewer.mock.calls.length).toBeGreaterThan(5);
      expect(r.starts).toHaveLength(1);
      addViewer.mockRestore();
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      expect((await r.a.state.read("42", "dev-server"))?.viewers.viewer).toBeDefined();
      expect(owner.tunnelId).toBe(r.starts[0]?.tunnelId);
    } finally {
      clock.restore();
      await r.close();
    }
  });

  it("rebinds on another replica and rejects close/renew resurrection and old tokens", async () => {
    const r = await previewReplicaPair();
    try {
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      expect(
        await r.a.state.bindViewer("42", "dev-server", "viewer", "user", "old"),
      ).not.toBeNull();
      expect(
        await r.b.state.bindViewer("42", "dev-server", "viewer", "user", "new"),
      ).not.toBeNull();
      expect(await r.a.state.renewViewer(owner, "viewer", "user", "old")).toBe(false);
      expect(await r.b.state.renewViewer(owner, "viewer", "user", "new")).toBe(true);
      await r.a.closeViewer("42", "dev-server", "viewer", "other-user");
      expect(r.stops).toHaveLength(0);
      await r.a.closeViewer("42", "dev-server", "viewer", "user");
      expect(await r.b.state.renewViewer(owner, "viewer", "user", "new")).toBe(false);
      expect(r.stops).toHaveLength(1);
    } finally {
      await r.close();
    }
  });

  it("expires viewers after missed pongs and reaps a dead viewer replica", async () => {
    vi.useFakeTimers();
    const r = await previewReplicaPair();
    const viewer = new PreviewTestSocket();
    viewer.autoPong = false;
    try {
      r.b.start();
      await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      await bindPreviewViewer(
        viewer.ws(),
        r.a,
        { agentId: "42", service: "dev-server", sessionId: "viewer" },
        () => Promise.resolve("user"),
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(viewer.readyState).toBe(WebSocket.CLOSED);
      expect(r.stops).toHaveLength(0);
      await r.a.close();
      await r.ioA.disconnect();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await r.b.state.read("42", "dev-server")).toBeNull();
      expect(r.stops).toHaveLength(1);
    } finally {
      viewer.close();
      await r.close();
    }
  });

  it("delivers a relayed stream's terminal close code to the owner tunnel before its own close", async () => {
    const r = await previewReplicaPair();
    try {
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      const handle = await r.a.lookup("42", "dev-server");
      const socket = r.sockets.get(owner.tunnelId);
      if (!handle || !socket) throw new Error("missing tunnel");
      const frames: string[] = [];
      handle.registerStream("ws", {
        onFrame: (header) => {
          frames.push(header.type);
        },
        onClose: vi.fn(),
      });
      handle.send(encodeFrame({ type: "wsOpen", id: "ws", path: "/", headers: {} }));
      await vi.waitFor(() => {
        expect(frames).toContain("wsOpenAck");
      });
      handle.unregisterStream("ws", { code: 4001, reason: "bye" });
      const closes = () =>
        socket.sent.map((buf) => decodeFrame(buf).header).filter((h) => h.type === "wsClose");
      await vi.waitFor(() => {
        expect(r.b.relay.counts().outgoing).toBe(0);
        expect(closes().length).toBeGreaterThan(0);
      });
      expect(closes()[0]).toEqual({ type: "wsClose", id: "ws", code: 4001, reason: "bye" });
    } finally {
      await r.close();
    }
  });

  it("closes relayed streams on owner loss and refuses admission during transport loss", async () => {
    const r = await previewReplicaPair();
    try {
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      const handle = await r.a.lookup("42", "dev-server");
      if (!handle) throw new Error("missing handle");
      const closed = vi.fn();
      handle.registerStream("stream", { onFrame: vi.fn(), onClose: closed });
      await vi.waitFor(() => {
        expect(r.b.relay.counts().outgoing).toBe(1);
      });
      await r.ioA.disconnect();
      expect(closed).toHaveBeenCalledOnce();
      expect(r.a.relay.counts().remote).toBe(0);
      await expect(r.a.state.admit(owner)).rejects.toThrow("unavailable");
    } finally {
      await r.close();
    }
  });
  it("joins simultaneous starts and preserves service isolation through duplicate close", async () => {
    const r = await previewReplicaPair();
    try {
      const [a, b] = await Promise.all([
        r.a.createViewer("42", "dev-server", "runtime", "user", "a"),
        r.b.createViewer("42", "dev-server", "runtime", "user", "b"),
      ]);
      expect(a.tunnelId).toBe(b.tunnelId);
      expect(r.starts).toHaveLength(1);
      const playwright = await r.b.createViewer("42", "playwright", "runtime", "user", "p");
      await r.a.closeViewer("42", "dev-server", "a", "user");
      await r.a.closeViewer("42", "dev-server", "a", "user");
      expect(r.stops).toHaveLength(0);
      await Promise.all([
        r.a.closeViewer("42", "dev-server", "b", "user"),
        r.b.closeViewer("42", "dev-server", "b", "user"),
      ]);
      expect(r.stops).toHaveLength(1);
      expect((await r.a.state.read("42", "playwright"))?.tunnelId).toBe(playwright.tunnelId);
    } finally {
      await r.close();
    }
  });

  it.each(["gap", "overflow"] as const)("closes both sides of a stream on %s", async (mode) => {
    const r = await previewReplicaPair();
    try {
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      const handle = await r.a.lookup("42", "dev-server");
      if (!handle) throw new Error("missing handle");
      const closed = vi.fn();
      handle.registerStream("bounded", { onFrame: vi.fn(), onClose: closed });
      await vi.waitFor(() => {
        expect(r.b.relay.counts().outgoing).toBe(1);
      });
      if (mode === "gap")
        await r.ta.broadcast(
          "preview.request",
          {
            to: r.tb.id,
            tunnelId: owner.tunnelId,
            socketToken: owner.socketToken,
            streamId: "bounded",
            sequence: 10,
            frame: encodeFrame({ type: "httpReqEnd", id: "bounded" }).toString("base64"),
          },
          Date.now() + 5000,
          "preview",
        );
      else
        handle.send(
          encodeFrame({ type: "httpReqBody", id: "bounded" }, Buffer.alloc(5 * 1024 * 1024)),
        );
      await vi.waitFor(() => {
        expect(closed).toHaveBeenCalledOnce();
      });
      await vi.waitFor(() => {
        expect(r.b.relay.counts().outgoing).toBe(0);
      });
      expect(r.a.relay.counts()).toMatchObject({ remote: 0, queuedBytes: 0 });
      expect(r.b.registry.getTunnelById(owner.tunnelId)?.streams.size).toBe(0);
    } finally {
      await r.close();
    }
  });

  it("refuses expired bindings and stops renewal after authorization is revoked", async () => {
    vi.useFakeTimers();
    const r = await previewReplicaPair();
    const viewer = new PreviewTestSocket();
    let authorized = true;
    try {
      r.b.start();
      await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      expect(await r.a.state.bindViewer("42", "dev-server", "viewer", "intruder", "x")).toBeNull();
      await bindPreviewViewer(
        viewer.ws(),
        r.a,
        { agentId: "42", service: "dev-server", sessionId: "viewer" },
        () => Promise.resolve(authorized ? "user" : null),
      );
      await vi.advanceTimersByTimeAsync(0);
      authorized = false;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(viewer.readyState).toBe(WebSocket.CLOSED);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await r.a.state.bindViewer("42", "dev-server", "viewer", "user", "new")).toBeNull();
      expect(r.stops).toHaveLength(1);
    } finally {
      viewer.close();
      await r.close();
    }
  });

  describe("relay WebSocket size parity", () => {
    const MAX = 4 * 1024 * 1024;
    type Pair = Awaited<ReturnType<typeof previewReplicaPair>>;
    /**
     * Holds the first `topic` publication until released; later ones queue behind it.
     * `started` resolves once that publication is in flight.
     */
    function holdFirst(transport: ReplicaTransport, topic: string) {
      const gate = Promise.withResolvers<undefined>();
      const started = Promise.withResolvers<undefined>();
      const original = transport.broadcast.bind(transport);
      let held = false;
      vi.spyOn(transport, "broadcast").mockImplementation(async (...args) => {
        if (!held && args[0] === topic) {
          held = true;
          started.resolve(undefined);
          await gate.promise;
        }
        return original(...args);
      });
      return {
        started: started.promise,
        release: () => {
          gate.resolve(undefined);
        },
      };
    }
    async function relayedStream(r: Pair, open: "ws" | "http") {
      const owner = await r.a.createViewer("42", "dev-server", "runtime", "user", "viewer");
      const handle = await r.a.lookup("42", "dev-server");
      const socket = r.sockets.get(owner.tunnelId);
      if (!handle || !socket) throw new Error("missing tunnel");
      const id = ulid();
      const frames: { header: FrameHeader; length: number; index: number }[] = [];
      const closed = vi.fn();
      handle.registerStream(id, {
        onFrame: (header, payload) => {
          frames.push({
            header,
            length: payload.length,
            index: payload.length >= 4 ? payload.readUInt32BE(0) : -1,
          });
        },
        onClose: closed,
      });
      if (open === "ws") {
        handle.send(encodeFrame({ type: "wsOpen", id, path: "/", headers: {} }));
        await vi.waitFor(() => {
          expect(frames.map((f) => f.header.type)).toContain("wsOpenAck");
        });
      }
      await vi.waitFor(() => {
        expect(r.b.relay.counts().outgoing).toBe(1);
      });
      frames.length = 0;
      const data = (payload: Buffer) => {
        socket.receive({ type: "wsData", id, binary: true }, payload);
      };
      return { handle, socket, id, frames, closed, data };
    }
    async function drained(r: Pair) {
      await vi.waitFor(() => {
        expect(r.b.relay.counts()).toMatchObject({ outgoing: 0, queuedBytes: 0 });
        expect(r.a.relay.counts()).toMatchObject({ remote: 0, queuedBytes: 0 });
      });
    }

    it("relays runtime messages up to the local 4 MiB payload limit from an empty queue", async () => {
      const r = await previewReplicaPair();
      try {
        const s = await relayedStream(r, "ws");
        const overhead = encodeFrame({ type: "wsData", id: s.id, binary: true }).length;
        for (const size of [MAX - overhead - 1, MAX - overhead + 1, MAX]) {
          s.data(Buffer.alloc(size));
          await vi.waitFor(() => {
            expect(s.frames.at(-1)?.length).toBe(size);
            expect(r.b.relay.counts().queuedBytes).toBe(0);
          });
        }
        expect(s.frames.map((f) => f.header.type)).toEqual(["wsData", "wsData", "wsData"]);
        expect(s.closed).not.toHaveBeenCalled();
      } finally {
        await r.close();
      }
    });

    it("admits a burst of small messages behind a held publication", async () => {
      const r = await previewReplicaPair();
      let release: () => void = () => undefined;
      try {
        const s = await relayedStream(r, "ws");
        const hold = holdFirst(r.tb, "preview.response");
        release = hold.release;
        for (let i = 0; i < 1000; i++) {
          const payload = Buffer.alloc(1024);
          payload.writeUInt32BE(i, 0);
          s.data(payload);
          if (i === 0) await hold.started;
        }
        release();
        await vi.waitFor(() => {
          expect(s.frames).toHaveLength(1000);
        });
        expect(s.frames.map((f) => f.index)).toEqual([...Array(1000).keys()]);
        expect(s.closed).not.toHaveBeenCalled();
      } finally {
        release();
        await r.close();
      }
    });

    it("delivers a normal close in order behind a held 4 MiB message", async () => {
      const r = await previewReplicaPair();
      let release: () => void = () => undefined;
      try {
        const s = await relayedStream(r, "ws");
        const hold = holdFirst(r.tb, "preview.response");
        release = hold.release;
        s.data(Buffer.alloc(MAX));
        await hold.started;
        s.socket.receive({ type: "wsClose", id: s.id, code: 1000, reason: "done" });
        release();
        await vi.waitFor(() => {
          expect(s.frames).toHaveLength(2);
        });
        expect(s.frames[0]).toMatchObject({ header: { type: "wsData" }, length: MAX });
        expect(s.frames[1]?.header).toEqual({
          type: "wsClose",
          id: s.id,
          code: 1000,
          reason: "done",
        });
        expect(s.closed).not.toHaveBeenCalled();
      } finally {
        release();
        await r.close();
      }
    });

    it.each([
      ["a message over 4 MiB", [MAX + 1]],
      ["queued payload over 4 MiB", [MAX, 1]],
      ["queued framing over the header allowance", [MAX, ...Array<number>(64).fill(0)]],
    ])("closes the relayed stream on %s", async (_, [first = 0, ...rest]) => {
      const r = await previewReplicaPair();
      let release: () => void = () => undefined;
      try {
        const s = await relayedStream(r, "ws");
        // An individually oversized message is rejected without any publication in flight.
        const hold = rest.length ? holdFirst(r.tb, "preview.response") : null;
        if (hold) release = hold.release;
        s.data(Buffer.alloc(first));
        if (hold) await hold.started;
        for (const size of rest) s.data(Buffer.alloc(size));
        await vi.waitFor(() => {
          expect(s.closed).toHaveBeenCalledOnce();
        });
        release();
        await drained(r);
      } finally {
        release();
        await r.close();
      }
    });

    it("keeps the 4 MiB encoded limit for queued HTTP response bodies", async () => {
      const r = await previewReplicaPair();
      let release: () => void = () => undefined;
      try {
        const s = await relayedStream(r, "http");
        const hold = holdFirst(r.tb, "preview.response");
        release = hold.release;
        s.socket.receive({ type: "httpResHead", id: s.id, status: 200, headers: {} });
        await hold.started;
        for (let i = 0; i < 4; i++)
          s.socket.receive({ type: "httpResBody", id: s.id }, Buffer.alloc(MAX / 4));
        await vi.waitFor(() => {
          expect(s.closed).toHaveBeenCalledOnce();
        });
        release();
        await drained(r);
      } finally {
        release();
        await r.close();
      }
    });

    it("never publishes a browser message whose encoded frame exceeds 4 MiB", async () => {
      const r = await previewReplicaPair();
      try {
        const s = await relayedStream(r, "ws");
        const published = vi.spyOn(r.ta, "broadcast");
        const overhead = encodeFrame({ type: "wsData", id: s.id, binary: true }).length;
        s.handle.send(
          encodeFrame({ type: "wsData", id: s.id, binary: true }, Buffer.alloc(MAX - overhead + 1)),
        );
        expect(s.closed).toHaveBeenCalledOnce();
        await drained(r);
        const data = published.mock.calls.filter(([topic, value]) => {
          if (topic !== "preview.request") return false;
          const frame = (value as { frame: string }).frame;
          return decodeFrame(Buffer.from(frame, "base64")).header.type === "wsData";
        });
        expect(data).toHaveLength(0);
      } finally {
        await r.close();
      }
    });
  });
});
