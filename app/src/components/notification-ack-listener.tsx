"use client";

import { errorText } from "@/lib/error-text";
import { useEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { consumeNotificationAckUrl } from "@/lib/notification-card-store";

export function NotificationAckListener() {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const inFlight = useRef<string | null>(null);
  const { mutateAsync: acknowledge } = trpc.notifications.ackById.useMutation();
  const utils = trpc.useUtils();
  useEffect(() => {
    const consumed = consumeNotificationAckUrl(window.location.href);
    if (!consumed || inFlight.current === consumed.notificationId) return;
    inFlight.current = consumed.notificationId;
    void acknowledge({ notificationId: consumed.notificationId })
      .then(() => {
        const latest = consumeNotificationAckUrl(window.location.href);
        if (latest?.notificationId === consumed.notificationId)
          router.replace(latest.href, { scroll: false });
        void utils.notifications.list.invalidate();
      })
      .catch((error) => {
        toast.error(errorText(error, "Could not acknowledge notification"));
      })
      .finally(() => {
        inFlight.current = null;
      });
  }, [pathname, search, acknowledge, router, utils]);
  return null;
}
