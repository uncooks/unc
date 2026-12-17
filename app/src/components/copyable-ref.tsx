"use client";

import { useState, type ComponentProps } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

/** Clipboard write with a short-lived "copied" state. */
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
  action,
  linkProps,
  textProps,
  copyLabel = "Copy ref",
  className,
}: {
  value: string;
  display?: string;
  href?: string;
  action?: { open: () => void; pending: boolean; testId: string };
  linkProps?: Omit<ComponentProps<"a">, "href" | "children"> & { "data-testid"?: string };
  textProps?: Pick<ComponentProps<"span">, "title"> & { "data-testid"?: string };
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
      {action ? (
        <button
          type="button"
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 transition-colors hover:text-t1"
          data-testid={action.testId}
          aria-busy={action.pending}
          onClick={action.open}
        >
          <span className="min-w-0 truncate">{shown}</span>
          <ExternalLink className="size-[1em] shrink-0" aria-hidden="true" />
        </button>
      ) : href ? (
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
        <span
          className="min-w-0 truncate"
          title={display === undefined ? undefined : value}
          {...textProps}
        >
          {shown}
        </span>
      )}
      <button
        type="button"
        aria-label={copyLabel}
        data-copy-ref={value}
        className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-t3 opacity-0 group-hover/ref:opacity-100 hover:text-t1 focus-visible:opacity-100 focus-visible:[outline:var(--focus-ring)] [@media(hover:none)]:opacity-100"
        onClick={copy}
      >
        {copied ? <Check className="size-[1em]" /> : <Copy className="size-[1em]" />}
      </button>
    </span>
  );
}
