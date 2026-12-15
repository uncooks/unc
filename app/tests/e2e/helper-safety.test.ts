import { describe, expect, it, afterEach, vi } from "vitest";
import {
  describeTrpcResponseFailures,
  isChromiumNetworkChange,
} from "../../e2e/helpers/background-errors";
import { spawn, execFile } from "node:child_process";
import path, { join } from "node:path";
import { LOCAL_TSX_BIN, WEB_SERVER_COMMAND } from "../../e2e/harness/web-server-command";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { expectMergeParents, goalMergeCommand } from "../../e2e/helpers/behavioral-goal";

import {
  waitForPublishedResultCard,
  type SlackCardState,
} from "../../e2e/helpers/behavioral-slack";

describe("background-errors", () => {
  const URL = "http://127.0.0.1:3000/api/trpc/project.listRepoFiles?batch=1";

  describe("Playwright background tRPC error capture", () => {
    it("accepts a successful tRPC batch", () => {
      expect(
        describeTrpcResponseFailures({
          status: 200,
          url: URL,
          body: JSON.stringify([{ result: { data: { json: { files: [] } } } }]),
        }),
      ).toEqual([]);
    });

    it("reports an HTTP 401 even when the response is not JSON", () => {
      expect(describeTrpcResponseFailures({ status: 401, url: URL, body: "Unauthorized" })).toEqual(
        [`tRPC 401: ${URL}`],
      );
    });

    it("reports a mixed HTTP 207 batch and its BAD_REQUEST member", () => {
      const body = JSON.stringify([
        { result: { data: { json: { ok: true } } } },
        {
          error: {
            json: {
              message: "GitHub rejected the fixture token",
              data: { code: "BAD_REQUEST", httpStatus: 400 },
            },
          },
        },
      ]);

      expect(describeTrpcResponseFailures({ status: 207, url: URL, body })).toEqual([
        `tRPC 207: ${URL}`,
        `tRPC error BAD_REQUEST: GitHub rejected the fixture token: ${URL}`,
      ]);
    });

    it("reports a tRPC error payload even if an intermediary returns HTTP 200", () => {
      const body = JSON.stringify({
        error: {
          json: { message: "Background query failed", data: { code: "INTERNAL_SERVER_ERROR" } },
        },
      });

      expect(describeTrpcResponseFailures({ status: 200, url: URL, body })).toEqual([
        `tRPC error INTERNAL_SERVER_ERROR: Background query failed: ${URL}`,
      ]);
    });
  });

  it("treats only Chromium's network-change abort as a host event", () => {
    expect(
      isChromiumNetworkChange({
        type: "error",
        text: "Failed to load resource: net::ERR_NETWORK_CHANGED",
      }),
    ).toBe(true);
    for (const message of [
      { type: "error", text: "Failed to load resource: net::ERR_CONNECTION_REFUSED" },
      { type: "error", text: "Failed to load resource: the server responded with a status of 500" },
      { type: "error", text: "TypeError: Failed to fetch (net::ERR_NETWORK_CHANGED)" },
      { type: "warning", text: "Failed to load resource: net::ERR_NETWORK_CHANGED" },
    ])
      expect(isChromiumNetworkChange(message)).toBe(false);
  });
});

describe("web-server-command", () => {
  const APP_ROOT = path.resolve(import.meta.dirname, "../..");

  describe("Playwright web server command", () => {
    it("builds through the local shim and execs the compiled server in Node", () => {
      expect(WEB_SERVER_COMMAND).not.toContain("pnpm");
      expect(WEB_SERVER_COMMAND).toBe(
        `${LOCAL_TSX_BIN} e2e/harness/ensure-build.ts && NODE_ENV=production exec node --enable-source-maps .next/unc-server/server.cjs`,
      );
    });

    // Mirrors Playwright's webServer launch and teardown: a detached shell with
    // piped stdio, SIGKILL on its process group, then wait for `close`, which
    // fires only once every holder of the pipes has exited.
    it("keeps the Node server inside the process group Playwright kills", async () => {
      const child = spawn(
        `${LOCAL_TSX_BIN} -e "void 0" && exec node --enable-source-maps -e "setInterval(() => {}, 1000); console.log('ready')"`,
        { cwd: APP_ROOT, detached: true, shell: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      const pid = child.pid;
      if (pid === undefined) throw new Error("shell did not start");
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          resolve();
        });
      });
      child.stderr.resume();
      await new Promise<void>((resolve) => {
        child.stdout.on("data", (data: Buffer) => {
          if (data.toString().includes("ready")) resolve();
        });
      });

      process.kill(-pid, "SIGKILL");

      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        closed.then(() => "closed" as const),
        new Promise<"hung">((resolve) => {
          timer = setTimeout(() => {
            resolve("hung");
          }, 5_000);
        }),
      ]);
      clearTimeout(timer);
      expect(outcome).toBe("closed");
    }, 30_000);
  });
});

describe("behavioral-goal", () => {
  const exec = promisify(execFile);
  const directories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  it("merges an exact child head and preserves both parents when the head is already ancestral", async () => {
    const root = await mkdtemp(join(tmpdir(), "unc-goal-merge-test-"));
    directories.push(root);
    const git = async (...args: string[]) =>
      (await exec("git", ["-C", root, ...args])).stdout.trim();
    await git("init", "--initial-branch=main");
    await git("config", "user.name", "Goal fixture");
    await git("config", "user.email", "goal@example.test");
    await git("commit", "--allow-empty", "-m", "Initial goal");
    const base = await git("rev-parse", "HEAD");
    await git("checkout", "-b", "child");
    await writeFile(join(root, "child.txt"), "Child Result\n");
    await git("add", "child.txt");
    await git("commit", "-m", "Submit child work");
    const frozen = await git("rev-parse", "HEAD");
    await git("checkout", "main");
    const message = "Merge child's Result; $(touch unintended)";
    await exec("bash", ["-c", goalMergeCommand(frozen, message)], { cwd: root });
    const merged = await git("rev-parse", "HEAD");
    await expectMergeParents(root, merged, [base, frozen]);
    expect(await git("show", "-s", "--format=%s", merged)).toBe(message);
    expect(await readFile(join(root, "child.txt"), "utf8")).toBe("Child Result\n");
    await expect(readFile(join(root, "unintended"))).rejects.toMatchObject({ code: "ENOENT" });

    await exec("bash", ["-c", goalMergeCommand(frozen)], { cwd: root });
    const mergedAgain = await git("rev-parse", "HEAD");
    expect(mergedAgain).not.toBe(merged);
    await expectMergeParents(root, mergedAgain, [merged, frozen]);
    expect(await git("rev-parse", `${mergedAgain}^{tree}`)).toBe(
      await git("rev-parse", `${merged}^{tree}`),
    );
    await expect(expectMergeParents(root, mergedAgain, [frozen, merged])).rejects.toThrow();
  });

  it.each(["child", "a".repeat(39), "a".repeat(41), "A".repeat(40), `$(touch unintended)`])(
    "rejects a merge input that is not a frozen SHA: %s",
    (head) => {
      expect(() => goalMergeCommand(head)).toThrow("Expected a frozen Result commit SHA");
    },
  );
});

describe("command confirmation evidence", () => {
  it("holds entity heals, snapshots and every versioned detail slice independently of mutation admission", async () => {
    const { isCommandEvidenceRequest } = await import("../../e2e/helpers/command-outbox");
    for (const procedure of [
      "task.snapshot",
      "task.entity",
      "task.actions",
      "task.planSlice",
      "task.todoSlice",
      "task.resultSlice",
      "task.artifactSlice",
      "task.agentSlice",
      "task.validationSlice",
      "task.taskMetaSlice",
      "task.runtimeSlice",
      "task.goalSlice",
      "task.documentsSlice",
      "task.getValidationTarget",
      "task.projectSetupSlice",
      "task.childrenSlice",
      "task.joinableRolesSlice",
      "task.agentCommandAttempts",
      "project.getResultView",
    ]) {
      expect(isCommandEvidenceRequest("GET", `/api/trpc/${procedure}`, "task"), procedure).toBe(
        true,
      );
      expect(
        isCommandEvidenceRequest("GET", `/api/trpc/task.commandOutcomes,${procedure}`, "task"),
        procedure,
      ).toBe(true);
    }
  });

  it("leaves admission outcomes, mutations and unrelated paths flowing and scopes event reads", async () => {
    const { isCommandEvidenceRequest } = await import("../../e2e/helpers/command-outbox");
    expect(isCommandEvidenceRequest("GET", "/api/trpc/task.commandOutcomes", "task")).toBe(false);
    expect(isCommandEvidenceRequest("POST", "/api/trpc/task.snapshot", "task")).toBe(false);
    expect(isCommandEvidenceRequest("GET", "/api/trpc/task.planSliceHistory", "task")).toBe(false);
    expect(isCommandEvidenceRequest("GET", "/other/task.planSlice", "task")).toBe(false);
    expect(isCommandEvidenceRequest("GET", "/api/task-events/task", "task")).toBe(true);
    expect(isCommandEvidenceRequest("GET", "/api/task-events/other", "task")).toBe(false);
    expect(isCommandEvidenceRequest("GET", "/api/task-events/task")).toBe(false);
  });
});

describe("Published Result card delivery barrier", () => {
  function delivery() {
    const card: SlackCardState["cards"][number] = {
      id: "card",
      attemptId: "attempt",
      frozenTaskRefId: "channel-row",
      state: "posted",
      messageTs: "1.2",
      desiredRevision: 3,
      sentRevision: 2,
      pendingOp: "update",
      failureCode: null,
      channel: "channel",
      thread: "1.1",
    };
    const message = {
      channel: "channel",
      ts: "1.2",
      threadTs: "1.1",
      op: "update",
      updates: 1,
      entity: {
        entityType: null,
        url: null,
        externalRefId: "card",
        externalRefType: null,
        title: null,
        description: "Draft — Publishing",
        displayId: null,
        displayType: null,
        status: null,
        statusColor: null,
        primaryActions: [],
        overflowActions: [],
      },
    } satisfies SlackCardState["messages"][number];
    const state: SlackCardState = {
      task: { id: "task", number: 1, phase: "execute", outcome: null },
      attempts: [],
      items: [],
      cards: [card],
      messages: [message],
      deliveryEvidence: [],
      presentedDetails: [],
      fakeSlack: {
        postedMessages: 1,
        updates: 1,
        deletes: 0,
        viewsOpened: 0,
        canvasCreates: 1,
        noReactions: true,
        noCanvasCalls: false,
      },
    };
    const slack = {
      sweep: vi.fn((_documentId: string) => Promise.resolve(undefined)),
      cardPass: vi.fn(() => Promise.resolve(undefined)),
      cardState: vi.fn((_taskId: string) => Promise.resolve(state)),
    };
    return { slack, card, message };
  }
  const input = { taskId: "task", documentId: "document", cardId: "card", title: "Draft" };

  it("waits beyond proof and a single drain until the Published generation is delivered", async () => {
    const { slack, card, message } = delivery();
    slack.cardPass.mockImplementation(() => {
      if (slack.cardPass.mock.calls.length === 2) {
        // Provider message visibility can precede the local sent receipt.
        message.entity.description = "Draft — Published to Canvas";
      }
      if (slack.cardPass.mock.calls.length === 3) {
        card.sentRevision = 3;
        card.pendingOp = null;
      }
      return Promise.resolve(undefined);
    });
    await waitForPublishedResultCard(slack, input);
    expect(slack.cardPass).toHaveBeenCalledTimes(3);
    expect(slack.sweep).toHaveBeenCalledTimes(3);
    expect(slack.sweep).toHaveBeenCalledWith("document");
    expect(slack.cardState).toHaveBeenCalledWith("task");
  });

  it("requires the Published message at the exact projection coordinates", async () => {
    const { slack, card, message } = delivery();
    card.sentRevision = 3;
    card.pendingOp = null;
    message.entity.description = "Draft — Published to Canvas";
    message.ts = "wrong-message";
    slack.cardPass.mockImplementation(() => {
      if (slack.cardPass.mock.calls.length === 2) message.ts = "1.2";
      return Promise.resolve(undefined);
    });
    await waitForPublishedResultCard(slack, input);
    expect(slack.cardPass).toHaveBeenCalledTimes(2);
  });

  it("does not accept a stuck Publishing render even with current delivery receipts", async () => {
    const { slack, card } = delivery();
    card.sentRevision = card.desiredRevision;
    card.pendingOp = null;
    const endObservation = new Error("end stuck Publishing observation");
    slack.cardPass.mockImplementation(() => {
      if (slack.cardPass.mock.calls.length === 2) throw endObservation;
      return Promise.resolve(undefined);
    });
    await expect(waitForPublishedResultCard(slack, input)).rejects.toBe(endObservation);
    expect(slack.cardPass).toHaveBeenCalledTimes(2);
  });

  it("does not retry RPC or lock failures", async () => {
    const { slack } = delivery();
    const error = new Error("deadlock detected");
    slack.cardPass.mockRejectedValue(error);
    await expect(waitForPublishedResultCard(slack, input)).rejects.toBe(error);
    expect(slack.cardPass).toHaveBeenCalledTimes(1);
  });

  it("reports a persisted provider failure immediately", async () => {
    const { slack, card } = delivery();
    card.state = "failed";
    card.failureCode = "provider_error";
    await expect(waitForPublishedResultCard(slack, input)).rejects.toThrow("provider_error");
    expect(slack.cardPass).toHaveBeenCalledTimes(1);
  });
});
