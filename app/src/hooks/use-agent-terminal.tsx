"use client";

import { useCallback, useState } from "react";
import { PtyTerminalDialog } from "@/components/pty-terminal-dialog";
import type { PtyOutputCallback } from "@/hooks/use-task-ui-events";

/** A chat's menu and auth recovery share one PTY output subscriber. */
export function useAgentTerminal(
  wsSend: (data: string) => void,
  setOnPtyOutput: (callback: PtyOutputCallback | null) => void,
) {
  const [agentId, setAgentId] = useState<number | null>(null);
  const onOpenTerminal = useCallback((id: number) => {
    setAgentId(id);
  }, []);
  const terminal =
    agentId === null ? null : (
      <PtyTerminalDialog
        key={agentId}
        wsSend={wsSend}
        setOnPtyOutput={setOnPtyOutput}
        agentId={agentId}
        open
        onOpenChange={(open) => {
          if (!open) setAgentId(null);
        }}
      />
    );
  return { onOpenTerminal, terminal };
}
