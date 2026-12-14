import type { ComponentType, ReactNode } from "react";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/** Use the same icon slot in both states; the action label stays in place. */
export function PendingIcon({
  pending,
  icon: Icon,
  idleIcon,
  className,
  "data-icon": dataIcon,
}: {
  pending: boolean;
  icon: ComponentType<{ className?: string; "aria-hidden"?: true; "data-icon"?: string }>;
  idleIcon?: ReactNode;
  className?: string;
  "data-icon"?: "inline-start" | "inline-end";
}) {
  const size = cn("size-4", className);
  if (pending) return <Spinner className={size} data-icon={dataIcon} />;
  if (idleIcon != null) return <>{idleIcon}</>;
  return <Icon aria-hidden className={size} data-icon={dataIcon} />;
}
