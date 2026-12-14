export interface CheckPresentationItem {
  name: string;
  status: "failed" | "passed";
}

export interface CheckPresentation {
  failed: boolean;
  summary: string;
  checks: CheckPresentationItem[];
}

export function checkStatusIconClass(status: "failed" | "passed"): string {
  return status === "failed" ? "text-[var(--tone-error)]" : "text-[var(--tone-active)]";
}

export function checkEventPresentation(
  succeeded: readonly string[],
  failed: readonly string[],
): CheckPresentation {
  const summary = [
    succeeded.length > 0 ? `${String(succeeded.length)} passed` : null,
    failed.length > 0 ? `${String(failed.length)} failed` : null,
  ]
    .filter((part): part is string => part != null)
    .join(" · ");

  return {
    failed: failed.length > 0,
    summary: summary || "No checks reported",
    checks: [
      ...failed.map((name) => ({ name, status: "failed" as const })),
      ...succeeded.map((name) => ({ name, status: "passed" as const })),
    ],
  };
}
