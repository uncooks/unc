"use client";
import { useEffect, useRef, useState } from "react";
import { trpc } from "@/components/providers";
import { createPreviewSessionLifecycle, type PreviewSessionState } from "@/lib/preview-session";

export function usePreviewSession(
  open: boolean,
  agentId: number,
  service: "dev-server" | "playwright",
) {
  const create = trpc.preview.createSession.useMutation();
  const close = trpc.preview.closeSession.useMutation();
  const operations = useRef({ create: create.mutateAsync, close: close.mutate });
  useEffect(() => {
    operations.current = { create: create.mutateAsync, close: close.mutate };
  });
  const [state, setState] = useState<PreviewSessionState>({
    iframeUrl: null,
    errorMsg: null,
    pending: false,
  });
  useEffect(() => {
    if (!open) return;
    const lifecycle = createPreviewSessionLifecycle({
      agentId,
      service,
      create: () => operations.current.create({ agentId, service }),
      close: (sessionId) => {
        operations.current.close({ agentId, service, sessionId });
      },
      socketUrl: () =>
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/preview-viewer`,
      createSocket: (url) => new WebSocket(url),
      changed: setState,
    });
    lifecycle.start();
    return () => {
      lifecycle.dispose();
    };
  }, [open, agentId, service]);
  return state;
}
