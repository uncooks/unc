/**
 * Process-local completion hints for PresentFile commands.
 *
 * `present_file` mints a `presentId`, registers a hint here, and sends the
 * `PresentFile` command. The `AgentArtifact` handler stores `presentId` on the
 * artifact row and resolves the hint on the replica that handled the signal.
 * HTTP uploads and durable failure receipts also wake local callers. The hint
 * only shortens polling: `waitForPresentedArtifact` reads success/failure rows,
 * so a completion handled by another replica still settles the call.
 *
 * The default instance is pinned to globalThis so it survives Next.js dev-mode
 * HMR and is shared across the WS handler and MCP route module contexts.
 */

export interface ArtifactHint {
  /** Settles when the local signal handler resolves or rejects this id, or on timeout. */
  settled: Promise<void>;
  /** Resize the hint from the original dispatch clock after the ACK reports file size. */
  setDeadline: (deadline: number) => void;
  /** Drop the pending entry from the instance that registered it. */
  release: () => void;
}

export function createArtifactWaiter() {
  const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  return {
    register(presentId: string, timeoutMs: number): ArtifactHint {
      let entry!: { resolve: () => void; reject: (error: Error) => void };
      let timer: ReturnType<typeof setTimeout>;
      const schedule = (delay: number) => {
        timer = setTimeout(
          () => {
            entry.reject(
              new Error(`Artifact ${presentId} timed out after ${String(Math.max(0, delay))}ms`),
            );
          },
          Math.max(0, delay),
        );
        timer.unref();
      };
      const settled = new Promise<void>((resolve, reject) => {
        schedule(timeoutMs);
        const finish = () => {
          clearTimeout(timer);
          if (pending.get(presentId) === entry) pending.delete(presentId);
        };
        entry = {
          resolve: () => {
            finish();
            resolve();
          },
          reject: (error) => {
            finish();
            reject(error);
          },
        };
      });
      pending.set(presentId, entry);
      return {
        settled,
        setDeadline: (deadline) => {
          if (pending.get(presentId) !== entry) return;
          clearTimeout(timer);
          schedule(deadline - Date.now());
        },
        release: () => {
          entry.reject(new Error("present_file settled"));
        },
      };
    },
    resolve(presentId: string): void {
      pending.get(presentId)?.resolve();
    },
    reject(presentId: string, error: string): void {
      pending.get(presentId)?.reject(new Error(error));
    },
    count(): number {
      return pending.size;
    },
  };
}

export type ArtifactWaiter = ReturnType<typeof createArtifactWaiter>;

const g = globalThis as { __artifactWaiters?: ArtifactWaiter };
let waiter: ArtifactWaiter =
  process.env.VITEST === "true"
    ? createArtifactWaiter()
    : (g.__artifactWaiters ??= createArtifactWaiter());

/** Test hook: model a replica by switching the active process-local instance. */
export function setArtifactWaiterForTests(instance: ArtifactWaiter): void {
  if (process.env.VITEST !== "true") throw new Error("test-only artifact waiter override");
  waiter = instance;
}

/** Register a hint before sending `PresentFile`; the signal can never beat registration. */
export function registerArtifactHint(presentId: string, timeoutMs: number): ArtifactHint {
  return waiter.register(presentId, timeoutMs);
}

/** Called by the `AgentArtifact` handler after the artifact row commits. */
export function resolveArtifactWaiter(presentId: string): void {
  waiter.resolve(presentId);
}

/** Test hook: pending hints on the active instance (0 when no present_file is in flight). */
export function pendingArtifactWaiterCount(): number {
  return waiter.count();
}
