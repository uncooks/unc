/** Shared guidance for binding forms with no picker-eligible runtime. */
export function NoRuntimeAvailable({ testId }: { testId?: string }) {
  return (
    <div className="flex flex-col gap-1 text-13" data-testid={testId}>
      <span className="text-[var(--tone-attention)]">No runtime available</span>
      <span className="text-t3">
        Ask an admin to add a Shared runtime or dedicate one to you in this organization.
      </span>
    </div>
  );
}
