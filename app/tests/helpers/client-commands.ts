import { vi } from "vitest";
import type { ClientCommandOutcome, CommandOverlayEntry, CommandRow } from "@/lib/command-contract";
import { clientCacheGeneration } from "@/lib/client-cache/generation";
import type { CommandStorage, NewClientCommand } from "@/lib/command-outbox";

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function command(overrides: Partial<NewClientCommand> = {}): NewClientCommand {
  return {
    commandId: "command-1",
    kind: "approvePlan",
    taskId: "task-1",
    projectId: "project-1",
    ownerRef: "plan-1",
    surface: "plan",
    label: "Approving",
    payload: { planId: "plan-1", feedback: "hello" },
    requestHash: "hash-1",
    ...overrides,
  };
}

export function entry(overrides: Partial<CommandOverlayEntry> = {}): CommandOverlayEntry {
  return {
    ...command(),
    requestHash: "hash-1",
    userId: "user-1",
    authGeneration: clientCacheGeneration(),
    createdAt: 1,
    state: "queued",
    attempts: 0,
    outcome: null,
    error: null,
    ...overrides,
  };
}

export function outcome(overrides: Partial<ClientCommandOutcome> = {}): ClientCommandOutcome {
  return {
    commandId: "command-1",
    kind: "approvePlan",
    replayed: false,
    committedVersion: 5,
    ...overrides,
  };
}

export function commandStorage(initial: CommandRow[] = []) {
  const rows = new Map(initial.map((row) => [row.commandId, structuredClone(row)]));
  const storage = {
    put: vi.fn<CommandStorage["put"]>((row) => {
      rows.set(row.commandId, structuredClone(row));
      return Promise.resolve(true);
    }),
    update: vi.fn<NonNullable<CommandStorage["update"]>>((row) => {
      if (!rows.has(row.commandId)) return Promise.resolve(false);
      rows.set(row.commandId, structuredClone(row));
      return Promise.resolve(true);
    }),
    read: vi.fn<CommandStorage["read"]>((userId) =>
      Promise.resolve(
        [...rows.values()]
          .filter((row) => row.userId === userId)
          .sort((a, b) => a.createdAt - b.createdAt)
          .map((row) => structuredClone(row)),
      ),
    ),
    remove: vi.fn<CommandStorage["remove"]>((commandId) => {
      rows.delete(commandId);
      return Promise.resolve();
    }),
  };
  return { storage, rows };
}
