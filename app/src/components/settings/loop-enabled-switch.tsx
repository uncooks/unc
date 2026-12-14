"use client";

import type { ComponentProps } from "react";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { senderLinkUnavailableLoopCopy } from "@/lib/sender-linking";

export function LoopEnabledSwitch({
  unsupportedReason,
  provider,
  ...props
}: ComponentProps<typeof Switch> & {
  unsupportedReason: "sender_link_unavailable" | null | undefined;
  provider: string | null | undefined;
}) {
  if (!unsupportedReason || (provider !== "github" && provider !== "gitlab"))
    return <Switch {...props} />;

  return (
    <Tooltip>
      <TooltipTrigger
        render={<span tabIndex={0} className="inline-flex shrink-0" />}
        onClick={(event) => {
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
        }}
      >
        <Switch {...props} checked={false} disabled />
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        {senderLinkUnavailableLoopCopy(provider)}
      </TooltipContent>
    </Tooltip>
  );
}
