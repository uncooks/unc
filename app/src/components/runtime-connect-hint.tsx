"use client";

import { usePublicOrigin } from "@/components/providers";
import { CopyIcon, Terminal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { buildAptsRuntimeConnectCommand } from "@/lib/public-app-origin";

/**
 * Row-level `unc connect …` template popover for a runtime table.
 *
 * Shared rather than per-page because the flag list has to track the CLI's
 * actual argument parser (`runtime/src/main.rs`). This existed as three
 * hand-copies — org page, account page and the now-deleted project settings
 * Runtimes tab — which had already drifted apart in styling; a fourth divergence
 * would eventually have been a wrong `unc connect` line rather than a cosmetic
 * one.
 */
export function RuntimeConnectHint({ runtimeId }: { runtimeId: string }) {
  const template = buildAptsRuntimeConnectCommand({
    runtimeId,
    apiKey: "<your saved API key>",
    serverOrigin: usePublicOrigin(),
  });

  return (
    <Popover>
      {/* Ghost with a leading icon, matching Env: both are row-level
          controls in the runtime detail panel. */}
      <PopoverTrigger
        render={<button type="button" className="btn btn-ghost" />}
        data-testid="runtime-connect-hint"
      >
        <Terminal width={14} height={14} />
        CLI args
      </PopoverTrigger>
      {/* Open below the trigger to keep the popover aligned with the
          detail panel. Use `--shadow-md` for menus and popovers; reserve
          `--shadow-lg` for dialogs. */}
      <PopoverContent className="w-80" align="end" side="bottom">
        <p className="mb-2 text-[var(--t3)] text-xs">
          Replace the API key placeholder with the key shown to you on runtime creation.
          <br />
          Create a new runtime if you lost it.
        </p>
        {/* text-11 is the floor of the type scale — the copies used an
            off-scale text-[10px]. */}
        <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--bubble)] p-2 font-mono text-11 text-[var(--t1)]">
          {template}
        </pre>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2"
          onClick={() => {
            void navigator.clipboard.writeText(template).then(
              () => {
                toast.success("Template copied");
              },
              () => {
                toast.error("Could not copy");
              },
            );
          }}
        >
          <CopyIcon data-icon="inline-start" />
          Copy
        </Button>
      </PopoverContent>
    </Popover>
  );
}
