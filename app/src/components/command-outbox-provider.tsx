"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { CommandOutbox } from "@/lib/command-outbox";
import { commandOverlay } from "@/lib/command-overlay";
import { planDecisionStatus } from "@/lib/plan-decision-status";

import { trpc } from "@/components/providers";
import { createCommandTransport } from "@/lib/command-transport";
import { toast } from "sonner";
import {
  isResultAcceptedAndClosedOutcome,
  isResultDocumentApplicationPendingOutcome,
  RESULT_ACCEPTED_AND_CLOSED_MESSAGE,
  RESULT_DOCUMENT_APPLICATION_PENDING_MESSAGE,
} from "@/lib/result-command-attempt";

const CommandQueueContext = createContext<string | undefined>(undefined);

export function CommandQueueScope({
  queueKey,
  children,
}: {
  queueKey: string;
  children: ReactNode;
}) {
  return <CommandQueueContext.Provider value={queueKey}>{children}</CommandQueueContext.Provider>;
}

export function useCommandQueueScope(): string | undefined {
  return useContext(CommandQueueContext);
}

const CommandOutboxContext = createContext<CommandOutbox | null>(null);

export function CommandOutboxProvider({
  outbox,
  children,
}: {
  outbox: CommandOutbox;
  children: ReactNode;
}) {
  useEffect(() => {
    const stopPlanDecisions = planDecisionStatus.observe(
      commandOverlay,
      (listener) => outbox.onRefused(listener),
      outbox.hasErrorNotifier()
        ? undefined
        : () => {
            toast.error("Plan decision failed");
          },
    );
    outbox.start();
    return () => {
      stopPlanDecisions();
      outbox.stop();
    };
  }, [outbox]);
  return (
    <CommandOutboxContext.Provider value={outbox}>
      <CommandLockWaitNotice outbox={outbox} />
      {children}
    </CommandOutboxContext.Provider>
  );
}

/** A queue lock wait longer than this reads as another tab holding it. */
export const COMMAND_LOCK_WAIT_NOTICE_MS = 10_000;
const LOCK_WAIT_TOAST_ID = "command-lock-wait";
const noLockWait = () => null;
/** Warnings explain what to wait for before retrying; they stay up long enough to read. */
const REFUSAL_WARNING_DURATION_MS = 10_000;

/** Persistent toast while this tab's commands wait on a queue lock another tab holds. */
export function CommandLockWaitNotice({ outbox }: { outbox: CommandOutbox }) {
  const since = useSyncExternalStore(outbox.subscribeLockWait, outbox.lockWaitSince, noLockWait);
  useEffect(() => {
    if (since === null) return;
    const timer = setTimeout(
      () => {
        toast.loading("Commands waiting on another tab", {
          id: LOCK_WAIT_TOAST_ID,
          description: "They send once that tab finishes its request.",
          duration: Infinity,
        });
      },
      Math.max(0, since + COMMAND_LOCK_WAIT_NOTICE_MS - Date.now()),
    );
    return () => {
      clearTimeout(timer);
      toast.dismiss(LOCK_WAIT_TOAST_ID);
    };
  }, [since]);
  return null;
}

export function useCommandOutbox(): CommandOutbox {
  const outbox = useContext(CommandOutboxContext);
  if (!outbox) throw new Error("CommandOutboxProvider is required");
  return outbox;
}

export function SignedInCommandOutbox({
  userId,
  children,
}: {
  userId: string;
  children: ReactNode;
}) {
  const utils = trpc.useUtils();
  const [outbox] = useState(() => {
    const instance = new CommandOutbox({
      userId,
      transport: createCommandTransport(utils.client, (message) => {
        toast.warning(message);
      }),
      notifyError: (message) => {
        toast.error(message);
      },
      notifyWarning: (message) => {
        toast.warning(message, { duration: REFUSAL_WARNING_DURATION_MS });
      },
      notifyAccepted: (row, outcome) => {
        if (
          row.taskId &&
          ((row.kind === "sendCoordinatorInput" &&
            Array.isArray(row.payload.channelRefs) &&
            row.payload.channelRefs.length > 0) ||
            (row.kind === "answerUserQuestion" &&
              Array.isArray(row.payload.attachChannelRefs) &&
              row.payload.attachChannelRefs.length > 0))
        ) {
          void utils.task.channels.list.invalidate({ taskId: row.taskId });
        }
        if (isResultDocumentApplicationPendingOutcome(row, outcome))
          toast.success(RESULT_DOCUMENT_APPLICATION_PENDING_MESSAGE, {
            id: `result-document-application:${row.commandId}`,
          });
        else if (isResultAcceptedAndClosedOutcome(row, outcome))
          toast.success(RESULT_ACCEPTED_AND_CLOSED_MESSAGE, {
            id: `result-accepted-and-closed:${row.commandId}`,
          });
      },
    });
    return instance;
  });
  return <CommandOutboxProvider outbox={outbox}>{children}</CommandOutboxProvider>;
}
