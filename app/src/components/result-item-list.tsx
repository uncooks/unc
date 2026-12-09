"use client";

import { Fragment, type ReactNode } from "react";
import { SectionMoreRow } from "@/components/sidebar-section-more-row";
import { cn } from "@/lib/utils";

/**
 * What a Result item row does when chosen. Each surface resolves it: the web
 * card opens drawers and dialogs, the Slack embed links out.
 */
export type ResultItemRowAction =
  | { kind: "link"; href: string; newTab: boolean }
  | { kind: "button"; onClick: () => void; expanded?: boolean }
  | { kind: "inert" };

/**
 * One Result item row: the shared look of every surface that lists a Result,
 * as a link, a button or plain text. Provider-free.
 */
export function ResultItemRow({
  action,
  nested = false,
  focused = false,
  rowRef,
  testId,
  children,
}: {
  action: ResultItemRowAction;
  /** Under the supporting disclosure: the text starts where its count does. */
  nested?: boolean;
  /** The item an exact `resultItem` ref named. */
  focused?: boolean;
  rowRef?: (node: HTMLElement | null) => void;
  testId?: string;
  children: ReactNode;
}) {
  const className = cn(
    "flex min-w-0 flex-col gap-0.5 rounded-8 px-2 py-2 text-left font-sans text-13 leading-[18px] transition-colors",
    // The disclosure's label edge: its 8px padding, 14px chevron, 8px gap.
    nested && "pl-7.5",
    action.kind !== "inert" && "cursor-pointer hover:bg-[var(--hover-soft)]",
    focused && "bg-[var(--hover-soft)] ring-1 ring-accent",
  );
  const common = {
    ref: rowRef,
    "data-focused": focused ? "true" : undefined,
    "data-testid": testId,
  };
  if (action.kind === "link") {
    return (
      <a
        {...common}
        href={action.href}
        className={className}
        target={action.newTab ? "_blank" : undefined}
        rel={action.newTab ? "noopener noreferrer" : undefined}
      >
        {children}
      </a>
    );
  }
  if (action.kind === "button") {
    return (
      <button
        {...common}
        type="button"
        className={cn(className, "w-full")}
        aria-expanded={action.expanded}
        onClick={(event) => {
          event.stopPropagation();
          action.onClick();
        }}
      >
        {children}
      </button>
    );
  }
  return (
    <div {...common} className={className}>
      {children}
    </div>
  );
}

/**
 * What an attempt submitted: primary items bare, the rest behind the
 * sidebar's "N supporting" disclosure. Each surface renders its own lines.
 */
export function ResultItemList<T extends { id: string; role: string }>({
  items,
  renderLine,
  tailOpen,
  onToggleTail,
  className,
}: {
  items: readonly T[];
  renderLine: (item: T, options: { nested: boolean }) => ReactNode;
  tailOpen: boolean;
  onToggleTail: () => void;
  className?: string;
}) {
  if (items.length === 0) {
    return <p className="px-2 text-13 text-t3">No submitted item.</p>;
  }
  const primary = items.filter((item) => item.role === "primary");
  const rest = items.filter((item) => item.role !== "primary");
  return (
    <div className={cn("flex min-w-0 flex-col", className)} data-testid="result-items">
      {primary.map((item) => (
        <Fragment key={item.id}>{renderLine(item, { nested: false })}</Fragment>
      ))}
      {rest.length ? (
        <>
          <SectionMoreRow
            variant="row"
            testId="result-items-more"
            noun="supporting"
            hiddenCount={rest.length}
            open={tailOpen}
            onToggle={onToggleTail}
          />
          {tailOpen
            ? rest.map((item) => (
                <Fragment key={item.id}>{renderLine(item, { nested: true })}</Fragment>
              ))
            : null}
        </>
      ) : null}
    </div>
  );
}
