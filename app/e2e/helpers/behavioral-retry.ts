import { expect } from "@playwright/test";
import { readAgentAudit, readAgentPrompts } from "./agent-script";
import type { BehavioralRuntime } from "./behavioral-runtime";

/** Age only the observed marker, then wait through real scheduler passes. */
export async function advanceAgentRetry(
  fixture: Pick<BehavioralRuntime, "seeded" | "task" | "fakeAgentDir" | "branch">,
  handle: string,
  options: { seconds?: number; expectReplacement?: boolean; timeoutMs?: number } = {},
) {
  const { client, projectId } = fixture.seeded;
  const taskId = fixture.task.id;
  const owner = { projectId, taskId };
  const find = async () =>
    (await client.e2e.agentRows.query(owner)).agents.find((agent) => agent.wireName === handle);
  const before = await find();
  if (!before) throw new Error(`Agent ${handle} is missing`);
  const input = { ...owner, agentId: before.id };
  const timeout = options.timeoutMs ?? 60_000;
  if (options.seconds !== undefined) {
    // A ladder step's stop and replacement passes each re-arm the runtime pass,
    // and consecutive self-rearms back off like failures. A pass with nothing
    // due completes clean and resets that backoff; a real retry delay always
    // leaves room for one, so take it here before aging the marker.
    const settle = await client.e2e.requestAgentRetryPass.mutate(input);
    await expect
      .poll(async () => client.e2e.agentRetryPassReceipt.query({ ...input, passFence: settle }), {
        timeout,
      })
      .not.toBeNull();
  }
  const branch = fixture.branch(handle);
  const auditBefore = await readAgentAudit(fixture.fakeAgentDir, branch);
  const sequence = auditBefore.at(-1)?.sequence ?? 0;
  const promptsBefore = await readAgentPrompts(fixture.fakeAgentDir, branch);
  let fence;
  if (options.seconds !== undefined) {
    if (!before.retryNotBefore) throw new Error(`Agent ${handle} has no retry marker`);
    const advanced = await client.e2e.advanceAgentRetry.mutate({
      ...input,
      seconds: options.seconds,
      expectedRetryNotBefore: before.retryNotBefore,
      expectedExecutionGeneration: before.executionGeneration,
    });
    fence = advanced.passFence;
  } else fence = await client.e2e.requestAgentRetryPass.mutate(input);
  if (options.expectReplacement === false) {
    await expect
      .poll(async () => client.e2e.agentRetryPassReceipt.query({ ...input, passFence: fence }), {
        timeout,
      })
      .not.toBeNull();
    const after = await find();
    expect(after?.executionGeneration).toBe(before.executionGeneration);
    expect(after?.pid).toBe(before.pid);
    expect(
      (await readAgentAudit(fixture.fakeAgentDir, branch)).filter(
        (row) =>
          row.sequence > sequence &&
          (row.path === "/process/start" ||
            row.path === "/process/exit" ||
            row.path === "/instance/dispose" ||
            row.path.endsWith("/abort")),
      ),
    ).toEqual([]);
    expect(await readAgentPrompts(fixture.fakeAgentDir, branch)).toEqual(promptsBefore);
    return after;
  }
  let rerequested = false;
  await expect
    .poll(
      async () => {
        const rows = (await readAgentAudit(fixture.fakeAgentDir, branch)).filter(
          (row) => row.sequence > sequence,
        );
        const stop = rows.find((row) => row.path === "/instance/dispose");
        const exit = rows.find(
          (row) => row.path === "/process/exit" && row.sequence > (stop?.sequence ?? Infinity),
        );
        if (exit && !rerequested) {
          await client.e2e.requestAgentRetryPass.mutate(input);
          rerequested = true;
        }
        const after = await find();
        const spawn = rows.find(
          (row) => row.path === "/process/start" && row.sequence > (exit?.sequence ?? Infinity),
        );
        return Boolean(
          exit &&
          spawn &&
          after?.pid !== null &&
          after?.executionGeneration !== undefined &&
          after.executionGeneration > before.executionGeneration,
        );
      },
      { timeout },
    )
    .toBe(true);
  return find();
}
