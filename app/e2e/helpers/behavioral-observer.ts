import { expect, type Page, type WebSocket } from "@playwright/test";
import { parseUserSignalJson } from "../../tests/helpers/user-signals";
import {
  readAgentAudit,
  readAgentTurns,
  waitForAgentAudit,
  type AgentAuditRecord,
} from "./agent-script";
import type { createTrpcClient } from "./trpc-client";
import { readTaskEventRows } from "./client-db";
import type { BehavioralRuntime, BehavioralTask } from "./behavioral-runtime";

export function observeBehavioralNotifications(
  page: Page,
  fixture: BehavioralRuntime,
  task: BehavioralTask = fixture.task,
) {
  const signals: ReturnType<typeof parseUserSignalJson>[] = [];
  const sockets = new Set<WebSocket>();
  const receive = (frame: { payload: string | Buffer }) => {
    const signal = parseUserSignalJson(String(frame.payload));
    if (signal) signals.push(signal);
  };
  const observe = (socket: WebSocket) => {
    if (new URL(socket.url()).pathname !== "/ws/user") return;
    sockets.add(socket);
    socket.on("framereceived", receive);
  };
  page.on("websocket", observe);
  return {
    signals,
    cards: async (client: ReturnType<typeof createTrpcClient> = fixture.seeded.client) =>
      (await client.notifications.list.query()).accounts.flatMap((account) => account.cards),
    events: async () => (await readTaskEventRows(page)).filter((row) => row.taskId === task.id),
    waitForPrompt: (handle: string, promptText: string | RegExp, afterSequence = 0) =>
      waitForAgentAudit(
        fixture.fakeAgentDir,
        fixture.branch(handle, task),
        {
          method: "POST",
          path: /^\/session\/[^/]+\/prompt_async$/,
          promptText,
          afterSequence,
        },
        { timeoutMs: 40_000 },
      ),
    prompts: async (handle: string, promptText: string | RegExp, afterSequence = 0) =>
      (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task))).filter((row) => {
        if (!/^\/session\/[^/]+\/prompt_async$/.test(row.path) || row.sequence <= afterSequence)
          return false;
        if (typeof promptText === "string") return row.promptText === promptText;
        promptText.lastIndex = 0;
        return promptText.test(row.promptText ?? "");
      }),
    waitForTurn: async (handle: string, input: string | RegExp) => {
      await expect
        .poll(
          async () =>
            (await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle, task))).some(
              (row) => {
                if (typeof input === "string") return row.input.includes(input);
                input.lastIndex = 0;
                return input.test(row.input);
              },
            ),
          { timeout: 40_000 },
        )
        .toBe(true);
    },
    /** Call after a later positive turn to bound the absence assertion. */
    assertNoAbortAfter: async (handle: string, prompt: AgentAuditRecord) => {
      expect(
        (await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle, task))).filter(
          (row) =>
            row.pid === prompt.pid &&
            row.sequence > prompt.sequence &&
            /^\/session\/[^/]+\/abort$/.test(row.path),
        ),
      ).toEqual([]);
    },
    dispose: () => {
      page.off("websocket", observe);
      for (const socket of sockets) socket.off("framereceived", receive);
    },
  };
}
