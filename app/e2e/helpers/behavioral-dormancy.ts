import { stat } from "node:fs/promises";
import { expect } from "@playwright/test";
import { readAgentTurns } from "./agent-script";
import { MEMORY_REVIEW } from "./behavioral-programs";
import type { BehavioralRuntime } from "./behavioral-runtime";
import { behavioralState } from "./behavioral-state";

type EffectKind = Parameters<
  BehavioralRuntime["seeded"]["client"]["e2e"]["dispatchTaskEffects"]["mutate"]
>[0]["kinds"][number];

// A busy runtime asks the service worker to retry after one minute.
const AGENT_DATA_REMOVAL_SETTLEMENT_TIMEOUT_MS = 120_000;

export function sendBehavioralChat(fixture: BehavioralRuntime, text: string) {
  return fixture.seeded.client.task.sendCoordinatorInput.mutate({
    ...behavioralState(fixture).owner,
    text,
    commandId: crypto.randomUUID(),
  });
}

export function runDormancyPass(fixture: BehavioralRuntime) {
  return fixture.seeded.client.e2e.runDormancySweep.mutate({
    ...behavioralState(fixture).owner,
    ttlMs: 1,
  });
}

/** The real clock keeps review-completed timestamps inside the rest cycle. */
export async function waitForDormancyPark(fixture: BehavioralRuntime) {
  await expect
    .poll(async () => (await runDormancyPass(fixture)).phase, { timeout: 40_000 })
    .toBe("parked");
  expect((await behavioralState(fixture).task())?.taskState).toMatchObject({
    phase: "assess",
    assessMode: "dormant",
  });
}

/** Wait for every requested kind to succeed, optionally within one lifecycle origin. */
export async function settleTaskEffects(
  fixture: BehavioralRuntime,
  kinds: EffectKind[],
  originKey?: string,
) {
  const dispatch = () =>
    fixture.seeded.client.e2e.dispatchTaskEffects
      .mutate({
        ...behavioralState(fixture).owner,
        kinds,
        limit: 128,
      })
      .then((rows) => rows.filter((row) => originKey === undefined || row.originKey === originKey));
  let rows = await dispatch();
  await expect
    .poll(
      async () => {
        rows = await dispatch();
        return {
          missingKinds: kinds.filter((kind) => !rows.some((row) => row.kind === kind)),
          unfinished: rows.filter((row) => row.state !== "succeeded"),
        };
      },
      { timeout: 40_000 },
    )
    .toEqual({ missingKinds: [], unfinished: [] });
  return rows;
}

export async function settleAgentDataRemovals(fixture: Pick<BehavioralRuntime, "seeded" | "task">) {
  const { remaining } = await fixture.seeded.client.e2e.settleTaskAgentDataRemovals.mutate({
    ...behavioralState(fixture).owner,
    timeoutMs: AGENT_DATA_REMOVAL_SETTLEMENT_TIMEOUT_MS,
  });
  expect(remaining, "Runtime confirmed task agent data removals").toEqual([]);
}

export async function expectRemovedPaths(paths: readonly string[]) {
  expect(paths).not.toHaveLength(0);
  for (const path of paths) {
    expect(path).not.toBe("");
    await expect(stat(path), `Runtime removed ${path}`).rejects.toMatchObject({ code: "ENOENT" });
  }
}

/** The runtime confirms a removal once the files are moved, then deletes conversations. */
export async function expectConversationDeleted(path: string) {
  await expect
    .poll(
      () =>
        stat(path).then(
          () => "present",
          (error: NodeJS.ErrnoException) => error.code,
        ),
      { message: `Provider deleted ${path}`, timeout: 40_000 },
    )
    .toBe("ENOENT");
}

/** A completed provider turn plus the cleared control-plane review owner. */
export async function waitForMemoryReviewCompletion(
  fixture: BehavioralRuntime,
  handle = "coordinator",
  count = 1,
) {
  const state = behavioralState(fixture);
  await expect
    .poll(
      async () => {
        const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
        return turns.filter((turn) => {
          if (turn.error !== null) return false;
          if (handle === "coordinator") return MEMORY_REVIEW.test(turn.input);
          return turn.input.includes("Session ending.") && turn.matcher !== "fallback";
        }).length;
      },
      { timeout: 40_000 },
    )
    .toBe(count);
  await expect
    .poll(async () => (await state.agents()).agents.find((row) => row.wireName === handle), {
      timeout: 40_000,
    })
    .toMatchObject({ state: "idle", dreamingRequestedAt: null });
}
