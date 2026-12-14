import type { ReactNode } from "react";
import { KindBadge, type KindBadgeProps } from "@/components/ui/kind-badge";
import { cn } from "@/lib/utils";

export const sidebarSectionLabel = "sect mb-1.5";

/** Shared document and memory row content; the caller owns its real navigation target.
 *  Anatomy: kind badge, optional `#N` id, title. Nothing trails the title. */
export function SidebarChangeRowContent({
  badge,
  id,
  title,
  discarded = false,
}: {
  badge: KindBadgeProps;
  /** The entity's number as `#N`, between the badge and the title. */
  id?: ReactNode;
  title: string;
  discarded?: boolean;
}) {
  return (
    <>
      <KindBadge {...badge} />
      {id !== undefined && <span className="shrink-0 font-mono text-12 text-t3">{id}</span>}
      <span
        className={cn("min-w-0 flex-1 truncate", discarded ? "text-t3 line-through" : "text-t1")}
      >
        {title}
      </span>
    </>
  );
}
