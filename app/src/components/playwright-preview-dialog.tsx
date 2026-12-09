"use client";

import { useState } from "react";
import { Maximize2, MonitorPlay, MoveHorizontal, RotateCw, XIcon } from "lucide-react";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { usePreviewSession } from "@/hooks/use-preview-session";
import { cn } from "@/lib/utils";

export interface PlaywrightPreviewDialogProps {
  /** Numeric agent id used to create/close the playwright preview session. */
  agentId: number;
}

/**
 * MonitorPlay button that opens a right-docked, full-height mini-browser Sheet
 * rendering the agent's Playwright dashboard (inspector/report).
 *
 * On open:  calls `preview.createSession({ agentId, service: "playwright" })` to
 *           mint a signed URL and loads it in an iframe.
 * On close: calls `preview.closeSession` (best-effort, non-blocking).
 *
 * Modeled on `DevServerPreviewDialog` — same Session lifecycle, same Sheet
 * chrome, different service discriminator and trigger icon.
 */
export function PlaywrightPreviewDialog({ agentId }: PlaywrightPreviewDialogProps) {
  const [open, setOpen] = useState(false);
  const { iframeUrl, errorMsg, pending } = usePreviewSession(open, agentId, "playwright");
  // Drawer width toggle (yellow/green traffic lights). true = widest (95vw).
  const [wide, setWide] = useState(true);
  // Bumped to force a fresh iframe mount (cross-origin frames can't be reloaded
  // via contentWindow), used by the reload button.
  const [reloadKey, setReloadKey] = useState(0);

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                setReloadKey(0);
                setWide(true);
                setOpen(true);
              }}
              className={cn(
                "inline-flex cursor-pointer items-center justify-center rounded p-0.5",
                // Violet tone to distinguish from the dev-server globe (emerald).
                "text-violet-400 hover:text-violet-300 transition-colors",
              )}
              aria-label="Open Playwright browser preview"
            />
          }
        >
          <MonitorPlay className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent>Open Playwright preview</TooltipContent>
      </Tooltip>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className={cn(
            // Include opacity+transform so the base SheetContent open/close
            // slide+fade animation survives twMerge (transition-property group).
            "gap-0 p-0 transition-[width,max-width,opacity,transform] duration-200",
            wide
              ? "data-[side=right]:w-[95vw] data-[side=right]:sm:max-w-[95vw]"
              : "data-[side=right]:w-[60vw] data-[side=right]:sm:max-w-[60vw]",
          )}
        >
          <SheetTitle className="sr-only">Playwright browser preview</SheetTitle>

          {/* Browser chrome */}
          <div className="flex shrink-0 items-center gap-3 border-b bg-[var(--bubble)]/40 px-3 py-2">
            {/* macOS traffic lights: red = close, yellow = toggle width, green = widest */}
            <div className="group hidden shrink-0 items-center gap-1.5 sm:flex">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                }}
                className="flex size-3 cursor-pointer items-center justify-center rounded-full bg-[#ff5f57] transition hover:brightness-95"
                aria-label="Close preview"
                title="Close"
              >
                <XIcon className="reveal-fade size-2 text-black/60" strokeWidth={3} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setWide((w) => !w);
                }}
                className="flex size-3 cursor-pointer items-center justify-center rounded-full bg-[#febc2e] transition hover:brightness-95"
                aria-label="Toggle drawer width"
                title="Toggle drawer width"
              >
                <MoveHorizontal className="reveal-fade size-2 text-black/60" strokeWidth={3} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setWide(true);
                }}
                className="flex size-3 cursor-pointer items-center justify-center rounded-full bg-[#28c840] transition hover:brightness-95"
                aria-label="Widest drawer"
                title="Widest drawer"
              >
                <Maximize2 className="reveal-fade size-2 text-black/60" strokeWidth={3} />
              </button>
            </div>

            {/* Reload */}
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    disabled={!iframeUrl}
                    onClick={() => {
                      setReloadKey((k) => k + 1);
                    }}
                    className={cn(
                      "inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-8)]",
                      "text-[var(--t3)] transition-colors hover:bg-bubble",
                      "disabled:pointer-events-none disabled:opacity-40",
                    )}
                    aria-label="Reload preview"
                  />
                }
              >
                <PendingIcon pending={pending} icon={RotateCw} className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>Reload</TooltipContent>
            </Tooltip>

            {/* URL bar (read-only) */}
            <div
              className={cn(
                "flex h-7 min-w-0 flex-1 items-center gap-2 rounded-[var(--radius-8)] border bg-[var(--content)] px-3",
                "text-xs text-[var(--t3)]",
              )}
            >
              <MonitorPlay className="size-3 shrink-0 text-violet-400" />
              <span className="truncate font-mono">
                {iframeUrl ?? "Starting Playwright preview…"}
              </span>
            </div>

            {/* Close */}
            <SheetClose
              render={
                <button
                  type="button"
                  className={cn(
                    "inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--radius-8)]",
                    "text-[var(--t3)] transition-colors hover:bg-bubble",
                  )}
                  aria-label="Close preview"
                />
              }
            >
              <XIcon className="size-4" />
            </SheetClose>
          </div>

          {/* Viewport */}
          <div className="relative flex min-h-0 flex-1 justify-center overflow-hidden bg-[var(--bubble)]/30">
            {pending && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3">
                <Spinner />
                <p className="text-13 text-[var(--t3)]">Starting Playwright preview…</p>
              </div>
            )}
            {!pending && errorMsg && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-8 text-center">
                <p className="text-13 font-medium text-destructive">Preview unavailable</p>
                <p className="max-w-md text-13 text-[var(--t3)]">{errorMsg}</p>
              </div>
            )}
            {iframeUrl && (
              <div className="h-full w-full bg-[var(--content)]">
                <iframe
                  key={reloadKey}
                  src={iframeUrl}
                  title="Playwright browser preview"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                  className="size-full border-none"
                />
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
