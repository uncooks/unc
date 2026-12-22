"use client";

import { useEffect, useRef, useState } from "react";
import { TerminalSquare, XIcon } from "lucide-react";
import {
  Dialog,
  DialogClose,
  DialogOverlay,
  DialogPopup,
  DialogPortal,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { PtyOutputCallback } from "@/hooks/use-task-ui-events";
import { cn } from "@/lib/utils";
import { serializeUiWsMessage } from "@/lib/ui-event-wire";

interface PtyTerminalDialogProps {
  /** Send a raw JSON string on the shared UI WebSocket. */
  wsSend: (data: string) => void;
  /** Register/unregister the PtyOutput callback on the shared hook. */
  setOnPtyOutput: (cb: PtyOutputCallback | null) => void;
  /** Target agent ID for PTY commands. */
  agentId: number;
  /**
   * Controlled open state. When provided the component renders the overlay
   * ONLY — no trigger button — so a caller that already owns an affordance
   * (the per-agent actions menu) can open it without a second button.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Minimal terminal dialog that streams raw PTY output via xterm.js.
 * Uncontrolled, it renders its own small icon button; controlled, it is the
 * overlay alone. Uses the parent's shared WebSocket connection (no extra WS).
 */
export function PtyTerminalDialog({
  wsSend,
  setOnPtyOutput,
  agentId,
  open: controlledOpen,
  onOpenChange,
}: PtyTerminalDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = controlledOpen !== undefined;
  const open = controlled ? controlledOpen : uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (!controlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const termRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<import("@xterm/xterm").Terminal | null>(null);
  const fitAddonRef = useRef<import("@xterm/addon-fit").FitAddon | null>(null);
  const wsSendRef = useRef(wsSend);
  useEffect(() => {
    wsSendRef.current = wsSend;
  });

  useEffect(() => {
    if (!open) return;

    let terminal: import("@xterm/xterm").Terminal | null = null;
    let fitAddon: import("@xterm/addon-fit").FitAddon | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let disposed = false;

    // Start streaming
    const aid = String(agentId);
    wsSendRef.current(serializeUiWsMessage({ type: "ptyStreamStart", agentId: aid }));

    // Register PtyOutput callback
    setOnPtyOutput((base64: string) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      xtermRef.current?.write(bytes);
    });

    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Load xterm in the browser only when the terminal opens.
        import("@xterm/xterm"),
        // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Load the browser-only xterm addon when the terminal opens.
        import("@xterm/addon-fit"),
      ]);
      // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Fetch terminal styles only when the terminal opens.
      await import("@xterm/xterm/css/xterm.css");

      if (disposed) return; // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- async race

      fitAddon = new FitAddon();
      terminal = new Terminal({
        cursorBlink: true,
        disableStdin: false,
        convertEol: false,
        scrollback: 5000,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
        fontSize: 13,
        theme: {
          background: "#0a0a0a",
          foreground: "#e4e4e7",
          cursor: "#e4e4e7",
          selectionBackground: "#3b82f640",
        },
      });
      terminal.loadAddon(fitAddon);
      xtermRef.current = terminal;
      fitAddonRef.current = fitAddon;

      if (termRef.current) {
        terminal.open(termRef.current);

        // Initial fit + resize
        fitAddon.fit();
        wsSendRef.current(
          serializeUiWsMessage({
            type: "ptyResize",
            agentId: aid,
            rows: terminal.rows,
            cols: terminal.cols,
          }),
        );

        // Focus xterm's internal textarea so keystrokes go to the terminal
        // immediately on dialog open. The popup's `initialFocus={termRef}`
        // only focuses the wrapper div; xterm's input target is a child
        // textarea attached after `terminal.open()` runs.
        // Re-check `disposed` in case the dialog was closed during the async
        // import/open above.
        if (!disposed) terminal.focus(); // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- async race

        // Watch for container resizes
        resizeObserver = new ResizeObserver(() => {
          if (fitAddonRef.current && xtermRef.current) {
            const prevRows = xtermRef.current.rows;
            const prevCols = xtermRef.current.cols;
            fitAddonRef.current.fit();
            if (xtermRef.current.rows !== prevRows || xtermRef.current.cols !== prevCols) {
              wsSendRef.current(
                serializeUiWsMessage({
                  type: "ptyResize",
                  agentId: aid,
                  rows: xtermRef.current.rows,
                  cols: xtermRef.current.cols,
                }),
              );
            }
          }
        });
        resizeObserver.observe(termRef.current);
      }

      terminal.onData((data: string) => {
        const encoder = new TextEncoder();
        const bytes = encoder.encode(data);
        const b64 = btoa(String.fromCharCode(...bytes));
        wsSendRef.current(serializeUiWsMessage({ type: "ptyInput", agentId: aid, data: b64 }));
      });
    })();

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      setOnPtyOutput(null);
      wsSendRef.current(serializeUiWsMessage({ type: "ptyStreamStop", agentId: aid }));
      if (terminal) {
        terminal.dispose();
        xtermRef.current = null;
        fitAddonRef.current = null;
      }
    };
  }, [open, setOnPtyOutput, agentId]);

  return (
    <>
      {!controlled && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                onClick={() => {
                  setOpen(true);
                }}
                className={cn(
                  "inline-flex cursor-pointer items-center justify-center rounded p-0.5",
                  "text-t3/50 hover:text-t1/80 transition-colors",
                )}
                aria-label="Open terminal"
              />
            }
          >
            <TerminalSquare className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>Open terminal</TooltipContent>
        </Tooltip>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPortal>
          <DialogOverlay />
          <DialogPopup
            initialFocus={termRef}
            className={cn(
              "fixed z-50 overflow-clip bg-[#0a0a0a] outline-none duration-100",
              "data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
              // Mobile: fullscreen
              "inset-0",
              // Desktop: centered dialog, resizable
              "sm:inset-auto sm:top-1/2 sm:left-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2",
              "sm:w-[min(960px,90vw)] sm:h-[min(600px,80vh)]",
              "sm:min-w-[400px] sm:min-h-[250px] sm:max-w-[95vw] sm:max-h-[95vh]",
              "sm:resize sm:rounded-xl sm:ring-1 sm:ring-white/10",
              "sm:data-open:zoom-in-95 sm:data-closed:zoom-out-95",
            )}
          >
            <div ref={termRef} tabIndex={-1} className="size-full p-2 outline-none" />
            <DialogClose
              className={cn(
                "absolute top-2 right-2 z-100 flex size-6 items-center justify-center rounded",
                "bg-white/10 text-white/60 backdrop-blur-sm",
                "hover:bg-white/20 hover:text-white transition-colors",
                "cursor-pointer outline-none focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1",
              )}
            >
              <XIcon className="size-3.5" />
              <span className="sr-only">Close</span>
            </DialogClose>
          </DialogPopup>
        </DialogPortal>
      </Dialog>
    </>
  );
}
