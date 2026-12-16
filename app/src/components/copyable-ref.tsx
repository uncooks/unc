"use client";

import { useState, type ComponentProps } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { Tooltip, TooltipContent, TooltipTrigger, useCoarsePointer } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Clipboard write with a short-lived "copied" state shared by both ref controls. */
function useCopyRef(value: string) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true);
        window.setTimeout(() => {
          setCopied(false);
        }, 1500);
      },
      () => {
        toast.error("Could not copy the reference");
      },
    );
  };
  return { copied, copy };
}

/**
 * A canonical entity ref in a drawer subheader. The copy button appears while the ref
 * is hovered or focused, and stays visible on devices without hover.
 *
 * `display` shows a shorter form while the full `value` is what gets copied (a
 * commit's short sha). `href` turns the shown text into an external link, for a
 * ref that also has a page elsewhere (a commit or branch on the git provider).
 */
export function CopyableRef({
  value,
  display,
  href,
  linkProps,
  copyLabel = "Copy ref",
  className,
}: {
  value: string;
  display?: string;
  href?: string;
  linkProps?: Omit<ComponentProps<"a">, "href" | "children"> & { "data-testid"?: string };
  copyLabel?: string;
  className?: string;
}) {
  const { copied, copy } = useCopyRef(value);
  const shown = display ?? value;
  return (
    <span
      className={cn(
        "group/ref inline-flex min-w-0 items-center gap-1 font-mono text-t3",
        className,
      )}
    >
      {href ? (
        <a
          target="_blank"
          rel="noopener noreferrer"
          {...linkProps}
          href={href}
          className={cn(
            "inline-flex min-w-0 items-center gap-1 transition-colors hover:text-t1",
            linkProps?.className,
          )}
        >
          <span className="min-w-0 truncate">{shown}</span>
          <ExternalLink className="size-[1em] shrink-0" aria-hidden="true" />
        </a>
      ) : (
        <span className="min-w-0 truncate" title={display === undefined ? undefined : value}>
          {shown}
        </span>
      )}
      <button
        type="button"
        aria-label={copyLabel}
        className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-t3 opacity-0 group-hover/ref:opacity-100 hover:text-t1 focus-visible:opacity-100 focus-visible:[outline:var(--focus-ring)] [@media(hover:none)]:opacity-100"
        onClick={copy}
      >
        {copied ? <Check className="size-[1em]" /> : <Copy className="size-[1em]" />}
      </button>
    </span>
  );
}

/**
 * A bare copy icon for a drawer's corner controls; the ref shows in its hover
 * tooltip. Touch copies on the first tap, so the tooltip is mouse-only.
 */
export function CopyRefButton({ value, label }: { value: string; label: string }) {
  const { copied, copy } = useCopyRef(value);
  const coarse = useCoarsePointer();
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label={label}
            data-copy-ref={value}
            className="iconbtn size-7 shrink-0"
            onClick={copy}
          />
        }
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-72">
        <span className="font-medium">{label}</span>
        <span className="block font-mono text-11 break-all opacity-80">{value}</span>
      </TooltipContent>
    </Tooltip>
  );
}
