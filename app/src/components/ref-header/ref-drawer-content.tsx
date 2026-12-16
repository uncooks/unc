"use client";

import { useCallback, useMemo, useState, type ComponentProps, type ReactNode } from "react";
import { DrawerContent } from "@/components/ui/drawer";
import { RefDrawerContext, type RefDrawerContextValue } from "./ref-contexts";

type DrawerContentProps = ComponentProps<typeof DrawerContent>;

/**
 * The drawer shell under a `RefHeader`.
 *
 * `DrawerContent`'s corner cluster is switched off: the header's strip holds
 * expand (and, on touch, close) instead, reading them from `RefDrawerContext`.
 * That is what lets a header rendered deep inside a body, as the document
 * editor's is, still drive the drawer it sits in.
 *
 * Expand is uncontrolled unless `expanded`/`onExpandedChange` are passed, for a
 * host that renders a different body per width (the commit drawer). Either
 * way the state reaches `DrawerContent`, which owns the expanded width.
 */
export function RefDrawerContent({
  header,
  expandable = true,
  expanded: expandedProp,
  onExpandedChange,
  expandLabel,
  children,
  ...props
}: Omit<DrawerContentProps, "expandControls" | "expandable"> & {
  /** Rendered first. Omit it when the body renders its own `RefHeader`. */
  header?: ReactNode;
  /** False for a drawer whose wider layout has nothing to show. */
  expandable?: boolean;
}) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const expanded = expandedProp ?? uncontrolled;
  const setExpanded = useCallback(
    (next: boolean) => {
      if (onExpandedChange) onExpandedChange(next);
      else setUncontrolled(next);
    },
    [onExpandedChange],
  );
  const context = useMemo<RefDrawerContextValue>(
    () => ({ expanded, setExpanded, expandable, expandLabel }),
    [expanded, setExpanded, expandable, expandLabel],
  );
  return (
    <DrawerContent {...props} expanded={expanded} onExpandedChange={setExpanded} expandable={false}>
      <RefDrawerContext.Provider value={context}>
        {header}
        {children}
      </RefDrawerContext.Provider>
    </DrawerContent>
  );
}
