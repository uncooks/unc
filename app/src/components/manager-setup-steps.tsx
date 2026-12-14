import { Check } from "lucide-react";

export type ManagerSetupStepKey = "kinds" | "memories" | "workflows" | "tasks";

const SETUP_STEPS: { key: ManagerSetupStepKey; title: string; body: string }[] = [
  {
    key: "kinds",
    title: "Memory and document kinds",
    body: "Kinds decide where agents file memories and documents and where they look them up. Ask the manager to analyse the project and propose both, and split any kind broad enough to become a catch-all.",
  },
  {
    key: "memories",
    title: "Memories",
    body: "Ask the manager to seed them from the code and your docs. Seed generously: a thin set leaves your first few dozen tasks with little to draw on.",
  },
  {
    key: "workflows",
    title: "Workflows",
    body: "Ask the manager to propose workflows that match how you ship, or set them up in project settings.",
  },
  {
    key: "tasks",
    title: "Tasks",
    body: "Describe a feature to the manager. It can split a large one into tasks on your workflows, or make a small change itself and submit it as a Result. @-mention a role to bring in a colleague.",
  },
];

/** The kinds step of a memory-off project: document kinds only. */
const DOCUMENT_KINDS_STEP = {
  key: "kinds",
  title: "Document kinds",
  body: "Kinds decide where agents file documents and where they look them up. Ask the manager to analyse the project and propose them, and split any kind broad enough to become a catch-all.",
} as const;

/** The steps a project shows: with memory off, no memory kinds and no Memories step. */
function setupSteps(memoryEnabled: boolean) {
  if (memoryEnabled) return SETUP_STEPS;
  return SETUP_STEPS.filter((step) => step.key !== "memories").map((step) =>
    step.key === "kinds" ? DOCUMENT_KINDS_STEP : step,
  );
}

/**
 * Done per shown step, cascading backwards: the steps are an order, so once a
 * later step is done every earlier one reads done too. A project that already
 * has tasks is past setting up kinds, whether or not it ever did.
 */
export function effectiveSetupDone(
  done: Readonly<Partial<Record<ManagerSetupStepKey, boolean>>> | undefined,
  memoryEnabled: boolean,
): Record<ManagerSetupStepKey, boolean> {
  const out: Record<ManagerSetupStepKey, boolean> = {
    kinds: false,
    memories: false,
    workflows: false,
    tasks: false,
  };
  let laterDone = false;
  for (const step of [...setupSteps(memoryEnabled)].reverse()) {
    laterDone ||= done?.[step.key] === true;
    out[step.key] = laterDone;
  }
  return out;
}

/** True when every setup step is done; the project page then drops the list. */
export function allManagerSetupStepsDone(
  done: Readonly<Record<ManagerSetupStepKey, boolean>>,
  memoryEnabled: boolean,
) {
  const effective = effectiveSetupDone(done, memoryEnabled);
  return setupSteps(memoryEnabled).every((step) => effective[step.key]);
}

/** Numbered how-to for setting a project up through the manager; `done` comes from project data. */
export function ManagerSetupSteps({
  done,
  memoryEnabled,
}: {
  done?: Readonly<Partial<Record<ManagerSetupStepKey, boolean>>>;
  memoryEnabled: boolean;
}) {
  const effective = effectiveSetupDone(done, memoryEnabled);
  return (
    <div className="flex flex-col gap-4">
      <h2 className="shead">Getting started</h2>
      <ol className="flex flex-col gap-3">
        {setupSteps(memoryEnabled).map((step, i) => {
          const isDone = effective[step.key];
          return (
            <li
              key={step.key}
              className="flex gap-3"
              data-done={isDone ? "" : undefined}
              data-testid={`manager-setup-step-${step.key}`}
            >
              {/* Mono in a tint square — the step number is an identifier, and a
                  fixed 20px box keeps every title on one optical axis regardless
                  of digit width. The box matches the title's 20px line box, so
                  the two share a top edge without a nudge. A done step trades
                  the number for a check in the active wash, the same pair
                  `.chip.active` uses. */}
              {isDone ? (
                <span className="flex size-5 shrink-0 items-center justify-center rounded-[var(--radius-6)] bg-[var(--tone-active-soft)] text-[var(--tone-active)]">
                  <Check className="size-3.5" aria-label="Done" />
                </span>
              ) : (
                <span className="flex size-5 shrink-0 items-center justify-center rounded-[var(--radius-6)] bg-[var(--tint)] font-mono text-11 text-t2">
                  {i + 1}
                </span>
              )}
              {/* `SetupRow`'s tiers: a 14px t1 label over a 13px t3
                  description. A done step drops its description, so the list
                  shrinks toward what is left. */}
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-14 leading-5 text-t1">{step.title}</span>
                {isDone ? null : <span className="text-13 text-t3">{step.body}</span>}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
