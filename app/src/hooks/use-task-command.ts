"use client";

import { errorText } from "@/lib/error-text";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { useCommandOutbox, useCommandQueueScope } from "@/components/command-outbox-provider";
import { useTaskCommandReconciliation } from "@/hooks/use-task-command-reconciliation";
import { unknownStartCommandIds, useCommandOverlay } from "@/hooks/use-command-overlay";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import { commandOverlay } from "@/lib/command-overlay";
import { useCommandDraftStore } from "@/components/command-draft-provider";
import type { JsonObject } from "@/lib/json-value";
import { browserCommandRequestHash, type BrowserCommandKind } from "@/lib/browser-command";

/** A removed or failed command has no confirmed success to announce. */
export class CommandConfirmationEnded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandConfirmationEnded";
  }
}

/** A mounted Result owner supplies network evidence even when its frame is lost. */
export function useTaskCommand(
  projectId: string,
  taskId: string,
  surface: "result" | "agent" | "task",
  ownerRef: string,
) {
  const outbox = useCommandOutbox();
  const drafts = useCommandDraftStore();
  const [persisting, setPersisting] = useState(false);
  const queueKey = useCommandQueueScope();
  const reconciliation = useTaskCommandReconciliation(projectId, taskId);
  const entries = useCommandOverlay(surface, ownerRef, reconciliation);

  function enqueue(
    kind: BrowserCommandKind,
    payload: JsonObject,
    label: string,
    commandId = crypto.randomUUID(),
    draft?: JsonObject,
    options?: { draftFields?: readonly string[] },
  ) {
    setPersisting(true);
    return outbox
      .enqueue({
        commandId,
        queueKey,
        kind,
        projectId,
        taskId,
        ownerRef,
        surface,
        payload: { ...payload, commandId },
        label,
        draft: { ...drafts.capture(ownerRef, commandId, {}, options?.draftFields), ...draft },
        requestHash: browserCommandRequestHash({ ...payload, commandId }),
      })
      .then((result) => {
        // A folded click joins a live command and leaves its own draft unused.
        if (!result.ok || result.id !== commandId) drafts.forget(commandId);
        return result;
      })
      .finally(() => {
        setPersisting(false);
      });
  }
  function enqueueAndWait(kind: BrowserCommandKind, payload: JsonObject, label: string) {
    const commandId = crypto.randomUUID();
    return new Promise<void>((resolve, reject) => {
      // A folded enqueue waits on the live command it joined.
      let target = commandId;
      let installed = false;
      const unsubscribeSettled = commandOverlay.onSettled((entry, failure) => {
        if (entry.commandId !== target) return;
        unsubscribeSettled();
        unsubscribeRemoved();
        if (failure) reject(new CommandConfirmationEnded(failure));
        else resolve();
      });
      const unsubscribeRemoved = commandOverlay.subscribe(() => {
        if (commandOverlay.get(target)) installed = true;
        if (!installed) return;
        queueMicrotask(() => {
          if (commandOverlay.get(target)) return;
          unsubscribeSettled();
          unsubscribeRemoved();
          reject(new CommandConfirmationEnded("Command ended without confirmation"));
        });
      });
      try {
        void enqueue(kind, payload, label, commandId).then((result) => {
          if (result.ok) {
            target = result.id;
            if (commandOverlay.get(target)) installed = true;
            return;
          }
          unsubscribeSettled();
          unsubscribeRemoved();
          reject(new CommandConfirmationEnded(result.error));
        });
      } catch (error) {
        unsubscribeSettled();
        unsubscribeRemoved();
        reject(
          error instanceof Error ? error : new Error(errorText(error, "Could not enqueue command")),
        );
      }
    });
  }
  return {
    entries,
    enqueueAndWait,
    persisting,
    pending: persisting || entries.length > 0,
    enqueue,
    discard: (commandId: string) => {
      drafts.forget(commandId);
      outbox.discard(commandId);
    },
  };
}

/**
 * Drops the task's start command when its outcome is unknown, so a command
 * queued next is not held behind the start's retries. Reads the overlay when
 * called; it neither subscribes nor mounts the start's reconciliation, which
 * the right sidebar keeps mounted.
 */
export function useDiscardUnknownStart(taskId: string): () => void {
  const outbox = useCommandOutbox();
  const drafts = useCommandDraftStore();
  return useCallback(() => {
    for (const commandId of unknownStartCommandIds(commandOverlay.getSnapshot(), taskId)) {
      drafts.forget(commandId);
      outbox.discard(commandId);
    }
  }, [outbox, drafts, taskId]);
}

const EMPTY_COMMANDS: readonly CommandOverlayEntry[] = [];
const serverCommands = () => EMPTY_COMMANDS;

export function useTaskAgentCommandLabels(taskId: string | null | undefined) {
  const entries = useSyncExternalStore(
    commandOverlay.subscribe,
    commandOverlay.getSnapshot,
    serverCommands,
  );
  return useMemo(
    () =>
      new Map(
        entries
          .filter((entry) => entry.taskId === taskId && entry.surface === "agent")
          .map((entry) => [entry.ownerRef, entry.label]),
      ),
    [entries, taskId],
  );
}
