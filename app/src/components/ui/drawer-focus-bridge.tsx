"use client";

import type { ReactNode } from "react";
import { FocusScope } from "@radix-ui/react-focus-scope";

/**
 * Pauses a Vaul drawer's Radix focus trap while a body-portaled Base UI popup
 * is mounted. Without it the drawer snaps keyboard focus back into itself, so
 * a rationale typed in the dialog lands in the drawer instead. Autofocus is
 * left to the popup.
 *
 * Without children it is a bare pause marker, for popups that stay mounted
 * while closed (`keepMounted`): render it only while the popup is open, or the
 * drawer stays unguarded after the popup closes.
 */
export function DrawerFocusBridge({ children }: { children?: ReactNode }) {
  return (
    <FocusScope
      trapped={false}
      onMountAutoFocus={(event) => {
        event.preventDefault();
      }}
      onUnmountAutoFocus={(event) => {
        event.preventDefault();
      }}
      className="contents"
    >
      {children}
    </FocusScope>
  );
}
