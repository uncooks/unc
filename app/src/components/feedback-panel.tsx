"use client";

import { useState, useCallback } from "react";
import type { WireFeedbackRequest } from "@/server/runtime/protocol";
import { cn } from "@/lib/utils";

interface FeedbackPanelProps {
  request: WireFeedbackRequest;
  onSubmit: (option: string) => void;
  disabled?: boolean;
}

export function FeedbackPanel({ request, onSubmit, disabled = false }: FeedbackPanelProps) {
  const [submitted, setSubmitted] = useState(false);

  const handleClick = useCallback(
    (key: string) => {
      if (disabled || submitted) return;
      setSubmitted(true);
      onSubmit(key);
    },
    [submitted, onSubmit, disabled],
  );

  if (submitted) {
    return <div className="py-2 pl-6 text-xs text-t3/60">Feedback submitted</div>;
  }

  return (
    <div className="flex flex-col gap-1 py-2 pl-6 max-w-[min(100%,56rem)]">
      <p className="text-sm text-t3">{request.question}</p>
      <div className="flex items-center gap-2 mt-1">
        {request.options.map((opt) => (
          <button
            key={opt.key}
            type="button"
            disabled={disabled}
            onClick={() => {
              handleClick(opt.key);
            }}
            className={cn(
              "rounded-lg border border-line/40 px-3 py-1.5 text-xs font-medium",
              "cursor-pointer text-t1/80 hover:bg-bubble/50 transition-colors",
            )}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}
