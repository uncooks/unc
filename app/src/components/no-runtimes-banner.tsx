"use client";

import { Unplug } from "lucide-react";
import { useSettingsModal } from "@/contexts/settings-modal";

export function NoRuntimesBanner() {
  // The profile lists assigned runtimes across accounts and offers creation to admins.
  const { openAccountSettings } = useSettingsModal();
  return (
    <div className="pointer-events-auto flex max-w-xs flex-col items-center gap-3 rounded-[var(--radius-12)] border border-[var(--line)] bg-[var(--content)] px-6 py-5 text-center shadow-[var(--shadow-md)]">
      <Unplug className="size-5 text-t3" />
      <div className="flex flex-col gap-1">
        <p className="text-14 text-t1">Runtime offline</p>
        <p className="text-13 text-t3">A connected runtime is required to run this task.</p>
      </div>
      <button
        type="button"
        onClick={() => {
          openAccountSettings("runtimes");
        }}
        className="btn btn-ghost"
      >
        Set up a runtime
      </button>
    </div>
  );
}
