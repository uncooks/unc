/**
 * `task.setWorkerAgentOverrides` replaces the whole map and carries the map the
 * edit built on as `expected`. An editor that chains edits before the previous
 * one is stored sends them through here, so the server compares each `expected`
 * with the settled write before it.
 */

/** Sends a write after the write it builds on. When that write failed, this
 * edit is dropped without a request. */
export async function sendAfterOverrideWrite<Result>(
  predecessor: Promise<boolean> | undefined,
  send: () => Promise<Result>,
): Promise<void> {
  if (predecessor && !(await predecessor)) throw new Error("The previous settings edit failed");
  await send();
}

/** Whether a write was stored, for the next write to wait on. */
export function overrideWriteStored(write: Promise<void>): Promise<boolean> {
  return write.then(
    () => true,
    () => false,
  );
}

/** The stored map an editor starts from, once taskMetaSlice (which owns the
 * column) is confirmed in this document. Before that the task projection holds a
 * `null` placeholder that is not the stored map, so this returns undefined. */
export function storedOverridesForEditor<Config>(
  taskMeta: { task: { workerAgentOverrides: Record<string, Config> | null } } | undefined,
  taskMetaConfirmed: boolean,
): Record<string, Config> | undefined {
  if (!taskMetaConfirmed || taskMeta === undefined) return undefined;
  return taskMeta.task.workerAgentOverrides ?? {};
}
