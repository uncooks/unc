import { ControlHint } from "@/components/ui/control-hint";

const GUIDANCE =
  "Ask an admin to add a Shared runtime or dedicate one to you in this organization.";

/** Stands in a form for a runtime picker with no eligible runtime; its tooltip says what to do. */
export function NoRuntimeAvailable({
  testId,
  error,
}: {
  testId?: string;
  /** Why the form was refused, shown before the guidance. */
  error?: string | null | undefined;
}) {
  return (
    <ControlHint
      hint={
        error ? (
          <>
            <span className="block">{error}</span> <span className="block">{GUIDANCE}</span>
          </>
        ) : (
          GUIDANCE
        )
      }
      {...(error ? { role: "alert" as const } : {})}
      focusLabel="No runtime available"
    >
      {() => (
        <span
          className={error ? "text-13 text-destructive" : "text-13 text-[var(--tone-attention)]"}
          data-testid={testId}
        >
          No runtime available
        </span>
      )}
    </ControlHint>
  );
}

/** The same guidance in full, for the open list of a picker with no eligible runtime. */
export function NoRuntimeOptions({ testId }: { testId?: string }) {
  return (
    <div className="flex flex-col gap-1 text-13" data-testid={testId}>
      <span className="text-[var(--tone-attention)]">No runtime available</span>
      <span className="text-t3">{GUIDANCE}</span>
    </div>
  );
}
