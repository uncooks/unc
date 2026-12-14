"use client";

import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useCommandOutbox, useCommandQueueScope } from "@/components/command-outbox-provider";
import { browserCommandRequestHash } from "@/lib/browser-command";
import type { ChatRetryKind } from "@/lib/chat-retry-overlay";

export function useChatDeliveryActions({
  projectId,
  taskId,
  ownerRef,
  enabled = true,
}: {
  projectId: string;
  taskId?: string;
  ownerRef: string;
  enabled?: boolean;
}) {
  const outbox = useCommandOutbox();
  const queueKey = useCommandQueueScope();
  const [persisting, setPersisting] = useState(false);
  const persistingRef = useRef(false);
  const cancel = trpc.task.cancelPendingChatInput.useMutation({
    onSuccess: ({ alreadyDelivered }) => {
      if (alreadyDelivered) toast.info("Message was already delivered");
    },
    onError: (error) => {
      toast.error("Could not discard message", { description: error.message });
    },
  });
  const onCancel = useCallback(
    (eventId: string) => {
      if (!enabled || !taskId) return;
      cancel.mutate({ projectId, taskId, eventId });
    },
    [enabled, projectId, taskId, cancel],
  );
  const onRetry = useCallback(
    (eventId: string, kind: ChatRetryKind) => {
      if (!enabled || !taskId || persistingRef.current) return;
      persistingRef.current = true;
      setPersisting(true);
      const commandId = crypto.randomUUID();
      const payload = { projectId, taskId, eventId, commandId };
      void outbox
        .enqueue({
          commandId,
          queueKey,
          payload,
          requestHash: browserCommandRequestHash(payload),
          kind,
          projectId,
          taskId,
          ownerRef,
          surface: "chat",
          label: "Retrying delivery",
        })
        .catch((error: Error) => {
          toast.error("Could not retry message", { description: error.message });
        })
        .finally(() => {
          persistingRef.current = false;
          setPersisting(false);
        });
    },
    [enabled, projectId, taskId, ownerRef, outbox, queueKey],
  );
  return {
    onCancel,
    onRetry,
    retryDisabled: !enabled || !taskId || persisting,
    cancelDisabled: !enabled || !taskId || cancel.isPending,
  };
}
