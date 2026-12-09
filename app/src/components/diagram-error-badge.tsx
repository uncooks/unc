"use client";

import { useState } from "react";
import { Check, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * The corner badge on a diagram block that failed to render. The parser's
 * message lives in the tooltip and on the clipboard, never in the prose.
 * Mermaid's message aligns a caret under the failing token, so it shows mono
 * with its line breaks kept.
 */
export function DiagramErrorBadge({ message }: { message: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="Copy diagram error"
            className="md-diagram-control md-diagram-error-badge"
            onClick={() => {
              void navigator.clipboard.writeText(message).then(
                () => {
                  setCopied(true);
                  window.setTimeout(() => {
                    setCopied(false);
                  }, 1500);
                },
                () => {
                  toast.error("Could not copy the error");
                },
              );
            }}
          >
            {copied ? <Check className="size-3.5" /> : <TriangleAlert className="size-3.5" />}
          </button>
        }
      />
      <TooltipContent side="left" align="start" className="max-w-md">
        <pre className="font-mono text-12 whitespace-pre-wrap">{message}</pre>
      </TooltipContent>
    </Tooltip>
  );
}
