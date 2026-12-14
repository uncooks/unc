"use client";

import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";
import { getQueryKey } from "@trpc/react-query";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Bell, Trash2 } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import { trpc } from "@/components/providers";
import { Switch } from "@/components/ui/switch";
import {
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  NOTIFICATION_CATEGORY_LABELS,
  NOTIFICATION_CATEGORIES,
  type NotificationCategory,
} from "@/lib/notification-categories";
import { usePushNotifications } from "@/hooks/use-push-notifications";
import { cn } from "@/lib/utils";

interface IOSNavigator extends Navigator {
  standalone?: boolean;
}

const DEVICE_COLUMNS = [
  { key: "userAgent", label: "User agent" },
  { key: "added", label: "Added" },
  { key: "actions", label: "Actions", align: "end" as const },
];

function isMobileSafariNotStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent;
  const isIOS = /iphone|ipad|ipod/i.test(ua);
  const isSafari = /safari/i.test(ua) && !/chrome|crios|fxios|edgios/i.test(ua);
  if (!isIOS || !isSafari) return false;
  const standalone = (navigator as IOSNavigator).standalone;
  const mq = window.matchMedia("(display-mode: standalone)").matches;
  return standalone !== true && !mq;
}

export function NotificationsPanel() {
  const utils = trpc.useUtils();
  const {
    isSupported,
    permission,
    subscription,
    isLoading,
    publicKey,
    subscribeThisDevice,
    unsubscribeThisDevice,
  } = usePushNotifications();

  const { data: prefs, isLoading: prefsLoading } = trpc.pushSubscriptions.getPrefs.useQuery();
  const { data: devices } = trpc.pushSubscriptions.listDevices.useQuery();

  const removeDeviceMut = trpc.pushSubscriptions.removeDevice.useMutation({
    onSuccess: async () => {
      await utils.pushSubscriptions.listDevices.invalidate();
      toast.success("Device removed");
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  const vapidNotConfigured = publicKey === null;
  const isSubscribed = subscription !== null;
  const showIOSHint = !isSupported && isMobileSafariNotStandalone();

  async function handleToggleDevice(): Promise<void> {
    try {
      if (isSubscribed) {
        await unsubscribeThisDevice();
        toast.success("Push notifications disabled for this device");
      } else {
        await subscribeThisDevice();
        if (permission === "denied") {
          toast.error("Notification permission denied. Enable it in browser settings.");
        } else if (permission === "granted") {
          toast.success("Push notifications enabled for this device");
        }
      }
      await utils.pushSubscriptions.listDevices.invalidate();
    } catch (e) {
      toast.error(errorText(e, "Something went wrong"));
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Push notifications"
        description="Receive push notifications in your browser when something needs your attention."
      >
        {vapidNotConfigured ? (
          <p className="text-13 text-[var(--tone-error)]">
            Push notifications are not configured on this server. Contact your administrator to set
            up VAPID keys.
          </p>
        ) : showIOSHint ? (
          <p className="text-sm text-[var(--t3)]">
            On iOS, web push requires the app to be added to your Home Screen first. Open the share
            menu and tap <strong>Add to Home Screen</strong>, then come back here to enable
            notifications.
          </p>
        ) : !isSupported ? (
          <p className="text-sm text-[var(--t3)]">
            Your browser does not support push notifications.
          </p>
        ) : (
          <SettingsRow
            label={isSubscribed ? "Notifications enabled on this device" : "Enable on this device"}
            description={
              permission === "denied"
                ? "Permission denied — enable notifications in your browser settings."
                : isSubscribed
                  ? "You will receive push notifications on this device."
                  : "You will be asked for permission when you enable."
            }
          >
            <button
              type="button"
              className="btn btn-ghost"
              disabled={isLoading || permission === "denied" || publicKey === undefined}
              onClick={() => {
                void handleToggleDevice();
              }}
            >
              <PendingIcon pending={isLoading} icon={Bell} className="size-4" />
              {isSubscribed ? "Disable on this device" : "Enable on this device"}
            </button>
          </SettingsRow>
        )}
      </SettingsSection>

      {/* Muted as a whole when the server has no VAPID keys: these switches
          govern notifications that can never be delivered, so dimming only the
          controls left a full-strength heading and eight live-looking labels
          over a section that does nothing. The switches keep `disabled` —
          `pointer-events-none` stops the pointer but not the keyboard — and
          the description carries the reason, since a dimmed section with no
          explanation just reads as broken. */}
      <SettingsSection
        title="Notification categories"
        description={
          vapidNotConfigured
            ? "Unavailable until push notifications are configured on this server."
            : "Choose which events trigger a push notification."
        }
        className={cn(vapidNotConfigured && "pointer-events-none opacity-50")}
      >
        {prefsLoading ? (
          <SettingsLoading />
        ) : (
          NOTIFICATION_CATEGORIES.map((cat) => (
            <NotificationCategorySwitch
              key={cat}
              category={cat}
              enabled={prefs?.[cat] ?? true}
              disabled={vapidNotConfigured}
            />
          ))
        )}
      </SettingsSection>

      {devices && devices.length > 0 ? (
        <SettingsSection
          title="Registered devices"
          description="Devices currently subscribed to push notifications for your account."
        >
          <SettingsTable columns={DEVICE_COLUMNS}>
            {devices.map((device) => (
              <TableRow key={device.id}>
                <TableCell className="max-w-xs truncate font-mono text-sm text-[var(--t3)]">
                  {device.userAgent ?? "—"}
                </TableCell>
                <TableCell className="text-sm text-[var(--t3)]">
                  {formatDistanceToNow(device.createdAt, { addSuffix: true })}
                </TableCell>
                <TableCell className="text-end">
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={
                      removeDeviceMut.isPending && removeDeviceMut.variables.id === device.id
                    }
                    onClick={() => {
                      removeDeviceMut.mutate({ id: device.id });
                    }}
                  >
                    <PendingIcon
                      pending={
                        removeDeviceMut.isPending && removeDeviceMut.variables.id === device.id
                      }
                      icon={Trash2}
                    />
                    Remove
                  </button>
                </TableCell>
              </TableRow>
            ))}
          </SettingsTable>
        </SettingsSection>
      ) : null}
    </div>
  );
}

function NotificationCategorySwitch({
  category,
  enabled,
  disabled,
}: {
  category: NotificationCategory;
  enabled: boolean;
  disabled: boolean;
}) {
  const utils = trpc.useUtils();
  const mutation = trpc.pushSubscriptions.updatePrefs.useMutation();
  const remote = useAsyncControl({
    key: `notifications:${category}`,
    value: enabled,
    commit: (value) => mutation.mutateAsync({ [category]: value }),
    ...useSettingSource(
      getQueryKey(trpc.pushSubscriptions.getPrefs, undefined, "query"),
      () => utils.pushSubscriptions.getPrefs.getData()?.[category],
    ),
  });
  return (
    <SettingsRow label={NOTIFICATION_CATEGORY_LABELS[category]}>
      <Switch
        {...remote.asyncProps}
        checked={remote.value}
        disabled={disabled}
        onCheckedChange={(value) => {
          void remote.set(value);
        }}
      />
    </SettingsRow>
  );
}
