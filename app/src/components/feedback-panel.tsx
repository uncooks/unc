"use client";

import { useState, type ReactNode } from "react";
import { feedbackDismissKey } from "@/lib/feedback";
import type { FeedbackOutcome } from "@/lib/ui-event-wire";
import type { PendingFeedback } from "@/lib/working-activity-from-ui-events";
import type { useTaskUiEvents } from "@/hooks/use-task-ui-events";
import { cn } from "@/lib/utils";

type TaskUiEvents = ReturnType<typeof useTaskUiEvents>;

interface FeedbackPanelsProps {
  children?: ReactNode;
  surveys: PendingFeedback[];
  agents: readonly {
    id: number;
    wireName: string;
    runtimeId: string | null;
    executionGeneration: number;
    spawnIncarnationId: string | null;
  }[];
  connectedRuntimeIds: ReadonlySet<string>;
  hidden: boolean;
  disabled: boolean;
  provideFeedback: TaskUiEvents["provideFeedback"];
  dismissFeedback: TaskUiEvents["dismissFeedback"];
}

export function FeedbackPanels({
  children,
  surveys,
  agents,
  connectedRuntimeIds,
  hidden,
  disabled,
  provideFeedback,
  dismissFeedback,
}: FeedbackPanelsProps) {
  return (
    <>
      {children}
      <div
        hidden={hidden}
        className="max-h-[30dvh] overflow-y-auto divide-y divide-line/40 empty:hidden"
      >
        {surveys.map(({ id, request, agentId, executionGeneration, spawnIncarnationId }) => {
          const agent = agents.find((a) => String(a.id) === agentId);
          if (
            !agent ||
            agent.executionGeneration !== executionGeneration ||
            agent.spawnIncarnationId !== spawnIncarnationId
          )
            return null;
          const step = { agentId, executionGeneration, spawnIncarnationId, eventId: id };
          return (
            <FeedbackPanel
              key={id}
              name={agent.wireName}
              // Dismissal is recorded by the control plane even when the runtime is away.
              dismissDisabled={hidden || disabled}
              answerDisabled={
                hidden || disabled || !agent.runtimeId || !connectedRuntimeIds.has(agent.runtimeId)
              }
              request={request}
              onAnswer={(option) => provideFeedback({ ...step, option })}
              onDismiss={() => dismissFeedback(step)}
            />
          );
        })}
      </div>
    </>
  );
}

// The chosen answer is marked through `aria-pressed`, so no view changes the classes.
const BUTTON_CLASS = cn(
  "rounded-lg border border-line/40 px-3 py-1.5 text-xs font-medium aria-pressed:bg-bubble/50",
  "cursor-pointer text-t1/80 hover:bg-bubble/50 transition-colors disabled:cursor-not-allowed disabled:opacity-50",
);

const STATUS: Record<FeedbackOutcome | "ready" | "sending", string> = {
  ready: "",
  sending: "Sending…",
  retry: "Could not confirm feedback. Try again.",
  submitted: "Feedback submitted",
  cancelled: "",
};

/**
 * Each event is a separate step, including the transcript-sharing follow-up.
 * Every view renders the same legend, option row and one-line status, so the
 * panel keeps its height whatever happens to the answer. Every step can be
 * dismissed: one without its own Dismiss option gets a panel-level one that
 * types nothing into the terminal.
 */
function FeedbackPanel({
  name,
  request,
  onAnswer,
  onDismiss,
  answerDisabled,
  dismissDisabled,
}: {
  name: string;
  request: PendingFeedback["request"];
  onAnswer: (option: string) => Promise<FeedbackOutcome>;
  onDismiss: () => Promise<FeedbackOutcome>;
  answerDisabled: boolean;
  dismissDisabled: boolean;
}) {
  const [state, setState] = useState<FeedbackOutcome | "ready" | "sending">("ready");
  const [chosen, setChosen] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  if (dismissed || state === "cancelled") return null;

  const dismissKey = feedbackDismissKey(request);
  // An answer in flight or confirmed holds every button, Dismiss included.
  const settling = state === "sending" || state === "submitted";
  const answerBlocked = answerDisabled || settling;
  const dismissBlocked = dismissDisabled || settling;
  const dismiss = () => {
    if (dismissBlocked) return;
    setDismissed(true);
    void onDismiss();
  };
  return (
    <fieldset className="min-w-0 py-2 pl-6 max-w-[min(100%,56rem)]">
      <legend className="text-sm text-t3">
        <strong>{name}</strong>: {request.question}
      </legend>
      <div className="flex flex-wrap items-center gap-2">
        {request.options.map((opt) => {
          const isDismiss = opt.key === dismissKey;
          const blocked = isDismiss ? dismissBlocked : answerBlocked;
          return (
            <button
              key={opt.key}
              type="button"
              disabled={blocked}
              aria-pressed={chosen === opt.key}
              onClick={() => {
                if (isDismiss) {
                  dismiss();
                  return;
                }
                if (blocked) return;
                setChosen(opt.key);
                setState("sending");
                void onAnswer(opt.key).then(setState, () => {
                  setState("retry");
                });
              }}
              className={BUTTON_CLASS}
            >
              {opt.label}
            </button>
          );
        })}
        {dismissKey === null ? (
          <button
            type="button"
            disabled={dismissBlocked}
            onClick={dismiss}
            className={BUTTON_CLASS}
          >
            Dismiss
          </button>
        ) : null}
      </div>
      <p role="status" className="mt-1 h-4 truncate text-xs leading-4 text-t3">
        {STATUS[state]}
      </p>
    </fieldset>
  );
}
