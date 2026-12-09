"use client";

import { useState } from "react";
import {
  Globe,
  Maximize2,
  Monitor,
  MoveHorizontal,
  RotateCw,
  Smartphone,
  Tablet,
  XIcon,
} from "lucide-react";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { usePreviewSession } from "@/hooks/use-preview-session";
import { cn } from "@/lib/utils";

export interface DevServerPreviewDialogProps {
  /** Numeric agent id used to create/close the preview session. */
  agentId: number;
}

type Device = "desktop" | "tablet" | "mobile";

/** Width of the iframe viewport per simulated device. `desktop` fills the sheet. */
const DEVICE_WIDTH: Record<Device, string> = {
  desktop: "w-full",
  tablet: "w-[820px] max-w-full",
  mobile: "w-[390px] max-w-full",
};

/** Cycle order for the yellow traffic-light button. `desktop` is the widest. */
const DEVICE_ORDER: Device[] = ["desktop", "tablet", "mobile"];

/**
 * Globe button that opens a right-docked, full-height mini-browser Sheet rendering
 * the agent's dev server.
 *
 * On open:  calls `preview.createSession` to mint a signed URL and loads it in an iframe.
 * On close: calls `preview.closeSession` (best-effort, non-blocking).
 *
 * The iframe uses `sandbox` for defence-in-depth; the subdomain already provides
 * origin/cookie isolation so the session cookie doesn't bleed to the main app.
 */
export function DevServerPreviewDialog({ agentId }: DevServerPreviewDialogProps) {
  const [open, setOpen] = useState(false);
  const { iframeUrl, errorMsg, pending } = usePreviewSession(open, agentId, "dev-server");
  const [device, setDevice] = useState<Device>("desktop");
  // Bumped to force a fresh iframe mount (cross-origin frames can't be reloaded
  // via contentWindow), used by the reload button.
  const [reloadKey, setReloadKey] = useState(0);

  const cycleDevice = () => {
    setDevice(
      (d) => DEVICE_ORDER[(DEVICE_ORDER.indexOf(d) + 1) % DEVICE_ORDER.length] ?? "desktop",
    );
  };

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => {
                setDevice("desktop");
                setReloadKey(0);
                setOpen(true);
              }}
              className={cn(
                "inline-flex cursor-pointer items-center justify-center rounded p-0.5",
                // Emerald active/planning tone (see status-tone.ts).
                "text-emerald-400 hover:text-emerald-300 transition-colors",
              )}
              aria-label="Open dev server preview"
            />
          }
        >
          <Globe className="size-3.5" />
        </TooltipTrigger>
        <TooltipContent>Open dev server preview</TooltipContent>
      </Tooltip>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          className="gap-0 p-0 data-[side=right]:w-[95vw] data-[side=right]:sm:max-w-[95vw]"
        >
          <SheetTitle className="sr-only">Dev server preview</SheetTitle>

          {/* Browser chrome */}
          <div className="flex shrink-0 items-center gap-3 border-b bg-[var(--bubble)]/40 px-3 py-2">
            {/* macOS traffic lights: red = close, yellow = cycle viewport, green = widest */}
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
                onClick={cycleDevice}
                className="flex size-3 cursor-pointer items-center justify-center rounded-full bg-[#febc2e] transition hover:brightness-95"
                aria-label="Cycle viewport size"
                title="Cycle viewport size"
              >
                <MoveHorizontal className="reveal-fade size-2 text-black/60" strokeWidth={3} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setDevice("desktop");
                }}
                className="flex size-3 cursor-pointer items-center justify-center rounded-full bg-[#28c840] transition hover:brightness-95"
                aria-label="Widest viewport"
                title="Widest viewport"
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
              <Globe className="size-3 shrink-0 text-emerald-400" />
              <span className="truncate font-mono">{iframeUrl ?? "Starting preview…"}</span>
            </div>

            {/* Device toggle */}
            <ToggleGroup
              value={[device]}
              onValueChange={(v) => {
                if (v.length === 0) return;
                setDevice(v[v.length - 1] as Device);
              }}
              className="hidden shrink-0 sm:flex"
              aria-label="Viewport size"
            >
              <ToggleGroupItem value="desktop" aria-label="Desktop">
                <Monitor className="size-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="tablet" aria-label="Tablet">
                <Tablet className="size-3.5" />
              </ToggleGroupItem>
              <ToggleGroupItem value="mobile" aria-label="Mobile">
                <Smartphone className="size-3.5" />
              </ToggleGroupItem>
            </ToggleGroup>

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
                <p className="text-13 text-[var(--t3)]">Starting preview…</p>
              </div>
            )}
            {!pending && errorMsg && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-8 text-center">
                <p className="text-13 font-medium text-destructive">Preview unavailable</p>
                <p className="max-w-md text-13 text-[var(--t3)]">{errorMsg}</p>
              </div>
            )}
            {iframeUrl && (
              <div
                className={cn(
                  "h-full bg-[var(--content)] transition-[width] duration-200",
                  DEVICE_WIDTH[device],
                  device !== "desktop" && "border-x",
                )}
              >
                <iframe
                  key={reloadKey}
                  src={iframeUrl}
                  title="Dev server preview"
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
