"use client";

import type { ReactNode } from "react";
import { DiffPane, type DiffPaneProps } from "@/components/diff-review/diff-pane";
import { lazyComponent } from "@/components/lazy-component";

/**
 * A reviewed field. `label` names it when the surface shows several; `bare`
 * drops the card for a field that is the surface's whole reading column.
 */
export function FieldSection({
  label,
  testId,
  bare = false,
  children,
}: {
  label?: string;
  testId: string;
  bare?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="min-w-0 space-y-2" data-testid={testId}>
      {label === undefined ? null : (
        <h3 className="text-12 font-medium text-t2 capitalize">{label}</h3>
      )}
      {bare ? (
        <div className="min-w-0">{children}</div>
      ) : (
        <div className="overflow-hidden rounded-8 border border-line bg-content">{children}</div>
      )}
    </section>
  );
}

/** One changed field uses the same review chrome for documents and memories. */
export function FieldDiffSection({
  label,
  testId,
  ...pane
}: DiffPaneProps & { label?: string; testId: string }) {
  return (
    <FieldSection label={label} testId={testId}>
      <DiffPane {...pane} />
    </FieldSection>
  );
}

// Expanded diffs are also embedded under a strict CSP. Load the Markdown
// renderer and its app-only dependencies only when the collapsed branch mounts.
export const RenderedFieldDiffSection = lazyComponent(() =>
  import("./rendered-field-diff-section").then((module) => module.RenderedFieldDiffSection),
);
