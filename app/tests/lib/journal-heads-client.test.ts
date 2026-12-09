import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJournalHeadsRequester } from "@/lib/journal-heads-client";
import { parseUserSignalFrameJson } from "@/lib/user-event-wire";
import { journalHeadsRequestSchema, type JournalHeadsRequest } from "@/lib/journal-heads-wire";
import { createLatestWinsWriter } from "@/lib/latest-wins-writer";

describe("journal-heads-client", () => {
  function harness(open = true) {
    const sent: JournalHeadsRequest[] = [];
    const socket = { open };
    const requester = createJournalHeadsRequester({
      send: (message) => {
        if (!socket.open) return false;
        sent.push(journalHeadsRequestSchema.parse(JSON.parse(message)));
        return true;
      },
      timeoutMs: 1_000,
    });
    return { sent, socket, requester };
  }

  const cursors = [{ taskId: "t1", cursor: "01A" }];

  describe("createJournalHeadsRequester", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("settles with the stale ids of the matching result", async () => {
      const { sent, requester } = harness();
      const first = requester.request("verbose", cursors);
      const second = requester.request("concise", cursors);
      expect(sent.map((m) => m.verbosity)).toEqual(["verbose", "concise"]);
      const [a, b] = sent.map((m) => m.requestId);
      requester.onResult({ type: "journalHeadsResult", requestId: b ?? "", stale: [] });
      requester.onResult({ type: "journalHeadsResult", requestId: a ?? "", stale: ["t1"] });
      expect(await first).toEqual(new Set(["t1"]));
      expect(await second).toEqual(new Set());
    });

    it("holds a request made while closed until the socket opens", async () => {
      const { sent, socket, requester } = harness(false);
      const pending = requester.request("verbose", cursors);
      expect(sent).toHaveLength(0);
      socket.open = true;
      requester.onOpen();
      expect(sent).toHaveLength(1);
      requester.onResult({
        type: "journalHeadsResult",
        requestId: sent[0]?.requestId ?? "",
        stale: [],
      });
      expect(await pending).toEqual(new Set());
    });

    it("settles null on timeout, on disconnect after send, and on dispose", async () => {
      const { socket, requester } = harness();
      const timedOut = requester.request("verbose", cursors);
      vi.advanceTimersByTime(1_000);
      expect(await timedOut).toBeNull();

      const dropped = requester.request("verbose", cursors);
      requester.onDisconnect();
      expect(await dropped).toBeNull();

      socket.open = false;
      const unsent = requester.request("verbose", cursors);
      requester.onDisconnect();
      requester.dispose();
      expect(await unsent).toBeNull();
      expect(await requester.request("verbose", cursors)).toBeNull();
    });

    it("ignores a result for an unknown request", async () => {
      const { requester } = harness();
      const pending = requester.request("verbose", cursors);
      requester.onResult({ type: "journalHeadsResult", requestId: "other", stale: ["t1"] });
      vi.advanceTimersByTime(1_000);
      expect(await pending).toBeNull();
    });
  });

  describe("parseUserSignalFrameJson journalHeadsResult", () => {
    it("routes a result frame and rejects a malformed one", () => {
      expect(
        parseUserSignalFrameJson(
          JSON.stringify({ type: "journalHeadsResult", requestId: "jh-1", stale: ["t1"] }),
        ),
      ).toEqual({
        kind: "journalHeads",
        result: { type: "journalHeadsResult", requestId: "jh-1", stale: ["t1"] },
      });
      expect(
        parseUserSignalFrameJson(JSON.stringify({ type: "journalHeadsResult", requestId: "jh-1" })),
      ).toEqual({ kind: "invalid" });
    });
  });
});

describe("latest-wins-writer", () => {
  interface Pending {
    value: string;
    resolve: () => void;
    reject: (error: Error) => void;
  }

  /** A fake server: each request waits until the test settles it, and a
   *  settled write lands in `stored`. */
  function fakeServer() {
    const pending: Pending[] = [];
    const failures: string[] = [];
    let stored: string | null = null;
    const write = createLatestWinsWriter<string>({
      persist: (value) =>
        new Promise<void>((resolve, reject) => {
          pending.push({
            value,
            resolve: () => {
              stored = value;
              resolve();
            },
            reject,
          });
        }),
      onFailure: (_error, value) => {
        failures.push(value);
      },
    });
    return { pending, failures, write, stored: () => stored };
  }

  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  describe("createLatestWinsWriter", () => {
    it("never sends a second write while the first is delayed, and ends on the last value", async () => {
      const server = fakeServer();
      server.write("coordinator");
      server.write("team");
      server.write("coordinator");
      server.write("team");
      expect(server.pending.map((p) => p.value)).toEqual(["coordinator"]);

      server.pending[0]?.resolve();
      await flush();
      expect(server.pending.map((p) => p.value)).toEqual(["coordinator", "team"]);

      server.pending[1]?.resolve();
      await flush();
      expect(server.pending).toHaveLength(2);
      expect(server.stored()).toBe("team");
      expect(server.failures).toEqual([]);
    });

    it("skips the resend when the newest value is the one in flight", async () => {
      const server = fakeServer();
      server.write("light");
      server.write("full");
      server.write("light");
      server.pending[0]?.resolve();
      await flush();
      expect(server.pending.map((p) => p.value)).toEqual(["light"]);
      expect(server.stored()).toBe("light");
    });

    it("drops a superseded failure and sends the newer value", async () => {
      const server = fakeServer();
      server.write("light");
      server.write("full");
      server.pending[0]?.reject(new Error("boom"));
      await flush();
      expect(server.failures).toEqual([]);
      expect(server.pending.map((p) => p.value)).toEqual(["light", "full"]);
      server.pending[1]?.resolve();
      await flush();
      expect(server.stored()).toBe("full");
    });

    it("reports a failure of the newest value, then accepts new writes", async () => {
      const server = fakeServer();
      server.write("medium");
      server.pending[0]?.reject(new Error("boom"));
      await flush();
      expect(server.failures).toEqual(["medium"]);

      server.write("off");
      expect(server.pending.map((p) => p.value)).toEqual(["medium", "off"]);
      server.pending[1]?.resolve();
      await flush();
      expect(server.stored()).toBe("off");
    });
  });
});
