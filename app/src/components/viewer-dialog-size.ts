import { cn } from "@/lib/utils";

/**
 * Size of a full viewer dialog (an artifact preview, an expanded diagram):
 * edge-to-edge on a phone, a large height-capped card from `sm`, and nearly
 * the whole window when maximized.
 *
 * No padding: the ref header runs edge to edge, and the body under it pads
 * itself (`VIEWER_DIALOG_BODY_CLASS`).
 */
export function viewerDialogClass(maximized: boolean): string {
  return cn(
    // Mobile: edge-to-edge full screen (no wasted margins).
    "h-[100dvh] max-h-[100dvh] w-screen max-w-[100vw] rounded-none p-0",
    // >= sm: a large floating card, height-capped so any aspect ratio fits.
    "sm:h-[80vh] sm:max-h-[80vh] sm:w-[90vw] sm:max-w-[80rem] sm:rounded-xl",
    // Maximized (desktop only — mobile is already full screen).
    maximized && "sm:h-[96vh] sm:max-h-[96vh] sm:w-[96vw] sm:max-w-none",
  );
}

/** The padded body under a viewer dialog's header. */
export const VIEWER_DIALOG_BODY_CLASS = "flex min-h-0 flex-1 flex-col gap-3 p-3 sm:p-4";
