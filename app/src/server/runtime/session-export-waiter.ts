/** Process-local completion hints. Durable export state and authorization live in session_exports. */
export const SESSION_EXPORT_TIMEOUT_MS = 120_000;
export interface PendingSessionExport {
  exportId: string;
  taskId: string;
  agentId: number;
  /** The user whose request created the export; only they can download it. */
  requestedBy: string;
  accountId: string;
  projectId: string;
  filename: string;
  createdAt: number;
}
export function createSessionExportWaiter() {
  const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  return {
    register(meta: PendingSessionExport): Promise<void> {
      const id = meta.exportId;
      if (pending.has(id))
        return Promise.reject(new Error("Session export hint already registered"));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("Session export timed out"));
        }, SESSION_EXPORT_TIMEOUT_MS);
        timer.unref();
        pending.set(id, {
          resolve: () => {
            clearTimeout(timer);
            pending.delete(id);
            resolve();
          },
          reject: (error) => {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
          },
        });
      });
    },
    resolve(id: string) {
      pending.get(id)?.resolve();
    },
    reject(id: string, message: string) {
      pending.get(id)?.reject(new Error(message));
    },
    count() {
      return pending.size;
    },
  };
}
export type SessionExportWaiter = ReturnType<typeof createSessionExportWaiter>;
const globalWaiter = globalThis as { __sessionExportHints?: SessionExportWaiter };
let waiter =
  process.env.VITEST === "true"
    ? createSessionExportWaiter()
    : (globalWaiter.__sessionExportHints ??= createSessionExportWaiter());
export function setSessionExportWaiterForTests(instance: SessionExportWaiter): void {
  waiter = instance;
}
export function registerSessionExport(meta: PendingSessionExport): Promise<void> {
  return waiter.register(meta);
}
export function resolveSessionExport(id: string): void {
  waiter.resolve(id);
}
export function rejectSessionExport(id: string, message: string): void {
  waiter.reject(id, message);
}
