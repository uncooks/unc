import { bindCardCursor, type CursorRef } from "./card-cursor-intents";
import type { Tx } from "./tx";
import { AsyncLocalStorage } from "node:async_hooks";

export interface BrowserCommandMetadata {
  actorId: string;
  requestHash: string;
}
export interface BrowserCommandContext extends BrowserCommandMetadata {
  commandId: string;
  taskId: string;
  committedVersion: number | null;
  admissionRecorded?: boolean;
  lastVersion?: number;
  lastVersionRef?: CursorRef;
  committedVersionRef?: CursorRef;
  versionAfterAdmission?: boolean;
}

export const browserCommandContext = new AsyncLocalStorage<BrowserCommandContext>();

/** Metadata is scoped to the browser admission, including its nested transactions. */
export function browserCommandMetadata(commandId: string): BrowserCommandMetadata | undefined {
  const command = browserCommandContext.getStore();
  return command?.commandId === commandId
    ? { actorId: command.actorId, requestHash: command.requestHash }
    : undefined;
}

export function recordBrowserCommandVersion(taskId: string, version: number): void {
  const command = browserCommandContext.getStore();
  if (command?.taskId === taskId) {
    command.lastVersion = version;
    command.lastVersionRef = undefined;
    if (command.admissionRecorded && !command.versionAfterAdmission) {
      command.committedVersion = version;
      command.committedVersionRef = undefined;
      command.versionAfterAdmission = true;
    }
  }
}

export function recordBrowserCommandAdmission(metadata: BrowserCommandMetadata | undefined): void {
  const command = browserCommandContext.getStore();
  if (
    command &&
    metadata?.actorId === command.actorId &&
    metadata.requestHash === command.requestHash
  ) {
    command.admissionRecorded = true;
    if (command.committedVersion === null && !command.committedVersionRef) {
      command.committedVersionRef = command.lastVersionRef;
      command.committedVersion = command.lastVersionRef ? null : (command.lastVersion ?? null);
    }
  }
}

/** A retried database transaction discards the version observations of its rolled-back attempt. */
export async function withBrowserCommandAttempt<T>(operation: () => Promise<T>): Promise<T> {
  const command = browserCommandContext.getStore();
  const checkpoint = command
    ? {
        committedVersion: command.committedVersion,
        admissionRecorded: command.admissionRecorded,
        lastVersion: command.lastVersion,
        lastVersionRef: command.lastVersionRef,
        committedVersionRef: command.committedVersionRef,
        versionAfterAdmission: command.versionAfterAdmission,
      }
    : null;
  try {
    return await operation();
  } catch (error) {
    if (command && checkpoint) Object.assign(command, checkpoint);
    throw error;
  }
}

/** Audit admissions select their effect after the effect's card write. */
export function sealBrowserCommandVersion(): void {
  const command = browserCommandContext.getStore();
  if (command) command.versionAfterAdmission = true;
}

/** Observe logical mutation order now; bind only the selected command fence in the final phase. */
export function recordBrowserCommandCursor(tx: Tx, taskId: string, ref: CursorRef): void {
  const command = browserCommandContext.getStore();
  if (command?.taskId !== taskId) return;
  command.lastVersionRef = ref;
  if (command.admissionRecorded && !command.versionAfterAdmission) {
    command.committedVersionRef = ref;
    command.committedVersion = null;
    command.versionAfterAdmission = true;
  }
  bindCardCursor(tx, ref, (version) => {
    if (command.lastVersionRef === ref) command.lastVersion = version ?? undefined;
    if (command.committedVersionRef === ref) command.committedVersion = version;
  });
}

export function browserCommandCheckpoint(): (() => void) | undefined {
  const command = browserCommandContext.getStore();
  if (!command) return undefined;
  const checkpoint = {
    ...command,
    lastVersion: command.lastVersion,
    lastVersionRef: command.lastVersionRef,
    committedVersionRef: command.committedVersionRef,
    admissionRecorded: command.admissionRecorded,
    versionAfterAdmission: command.versionAfterAdmission,
  };
  return () => {
    Object.assign(command, checkpoint);
  };
}
