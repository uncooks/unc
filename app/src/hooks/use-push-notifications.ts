"use client";

import { useEffect, useState, useCallback } from "react";
import { trpc } from "@/components/providers";

/** Convert a VAPID base64url public key to a Uint8Array for pushManager.subscribe. */
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

export interface PushNotificationsState {
  /** True when the browser supports service workers and the Push API. */
  isSupported: boolean;
  /** Current Notification permission. */
  permission: NotificationPermission;
  /** Active push subscription for this device, or null if not subscribed. */
  subscription: PushSubscription | null;
  /** True during async subscribe/unsubscribe operations. */
  isLoading: boolean;
  /**
   * VAPID public key from server.
   * - undefined = still loading
   * - null      = VAPID not configured
   * - string    = ready
   */
  publicKey: string | null | undefined;
  /** Subscribe this device and register it server-side. */
  subscribeThisDevice: () => Promise<void>;
  /** Unsubscribe this device locally and remove it server-side. */
  unsubscribeThisDevice: () => Promise<void>;
}

export function usePushNotifications(): PushNotificationsState {
  const isSupported =
    typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;

  const [permission, setPermission] = useState<NotificationPermission>(() =>
    typeof window !== "undefined" && "Notification" in window ? Notification.permission : "default",
  );
  const [subscription, setSubscription] = useState<PushSubscription | null>(null);
  const [swRegistration, setSwRegistration] = useState<ServiceWorkerRegistration | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  const { data: publicKeyData } = trpc.pushSubscriptions.getPublicKey.useQuery(undefined, {
    enabled: isSupported,
  });

  const subscribeMut = trpc.pushSubscriptions.subscribe.useMutation();
  const unsubscribeMut = trpc.pushSubscriptions.unsubscribe.useMutation();

  useEffect(() => {
    if (!isSupported) return;

    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        setSwRegistration(reg);
        return reg.pushManager.getSubscription();
      })
      .then((sub) => {
        setSubscription(sub);
      })
      .catch(() => {
        console.error("[push] SW registration failed");
      });
  }, [isSupported]);

  const subscribeThisDevice = useCallback(async () => {
    if (!swRegistration || !publicKeyData) return;
    setIsLoading(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") return;

      const applicationServerKey = urlBase64ToUint8Array(publicKeyData);
      const sub = await swRegistration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      setSubscription(sub);

      const json = sub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!p256dh || !auth) {
        throw new Error(
          "Push subscription is missing encryption keys — browser may not support Web Push.",
        );
      }
      await subscribeMut.mutateAsync({
        endpoint: sub.endpoint,
        keys: { p256dh, auth },
        userAgent: navigator.userAgent,
      });
    } finally {
      setIsLoading(false);
    }
  }, [swRegistration, publicKeyData, subscribeMut]);

  const unsubscribeThisDevice = useCallback(async () => {
    if (!subscription) return;
    setIsLoading(true);
    try {
      const endpoint = subscription.endpoint;
      await subscription.unsubscribe();
      setSubscription(null);
      await unsubscribeMut.mutateAsync({ endpoint });
    } finally {
      setIsLoading(false);
    }
  }, [subscription, unsubscribeMut]);

  return {
    isSupported,
    permission,
    subscription,
    isLoading,
    // undefined = still loading; null = not configured; string = ready
    publicKey: publicKeyData === undefined ? undefined : (publicKeyData ?? null),
    subscribeThisDevice,
    unsubscribeThisDevice,
  };
}
