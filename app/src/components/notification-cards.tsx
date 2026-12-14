"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { X } from "lucide-react";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { XIcon } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useSidebar } from "@/components/ui/sidebar";
import { useVisibleNotificationCards } from "@/contexts/notification-cards";
import { useTenantHost } from "@/contexts/tenant-host";
import { hrefFor } from "@/lib/tenant-host";
import { useIsMobile } from "@/hooks/use-mobile";
import type { NotificationSeverity } from "@/lib/notification-categories";
import { notificationCardText } from "@/lib/notification-display";
import { cn } from "@/lib/utils";

export const NOTIFICATION_TONE_VAR: Record<NotificationSeverity, string> = {
  amber: "var(--tone-attention)",
  green: "var(--tone-active)",
  red: "var(--tone-error)",
};

/** Muted severity tint and border, laid over the stack's sidebar-coloured backing. */
function cardTone(severity: NotificationSeverity) {
  const tone = NOTIFICATION_TONE_VAR[severity];
  return {
    ink: tone,
    bg: `color-mix(in srgb, ${tone} 12%, transparent)`,
    border: `color-mix(in srgb, ${tone} 25%, transparent)`,
  };
}

export function NotificationCards() {
  const cards = useVisibleNotificationCards();
  const tenant = useTenantHost();
  const router = useRouter();
  const mobile = useIsMobile();
  const { setOpenMobile } = useSidebar();
  const utils = trpc.useUtils();
  const afterAck = () => {
    void utils.notifications.list.invalidate();
  };
  const ack = trpc.notifications.ack.useMutation({
    onSuccess: afterAck,
    onError: (error) => {
      toast.error(error.message);
    },
  });
  const ackAll = trpc.notifications.ackAll.useMutation({
    onSuccess: afterAck,
    onError: (error) => {
      toast.error(error.message);
    },
  });
  if (!cards.length) return null;

  // An overlay on the sidebar's top: the rail and rows underneath keep their
  // place. The backing is the surface it covers, the shell on desktop and the
  // drawer's content surface on mobile.
  return (
    <section
      aria-label="Notifications"
      data-testid="notification-sidebar-stack"
      className={cn(
        "absolute inset-x-0 top-2 z-20 flex max-h-[calc(100%_-_16px)] flex-col gap-1.5 overflow-y-auto px-2",
        mobile ? "bg-[var(--content)]" : "bg-[var(--shell)]",
      )}
    >
      {cards.length > 1 && (
        <div className="row-host flex h-9 shrink-0 items-center gap-1 px-2">
          <span className="sect min-w-0 flex-1 truncate">{String(cards.length)} notifications</span>
          <button
            type="button"
            className="btn btn-ghost shrink-0"
            disabled={ackAll.isPending}
            onClick={() => {
              ackAll.mutate();
            }}
          >
            <PendingIcon pending={ackAll.isPending} icon={X} />
            Dismiss all
          </button>
        </div>
      )}
      {cards.map((card) => {
        const ackUrl = new URL(card.url, "https://unc.invalid");
        ackUrl.searchParams.set("unc_ack", card.id);
        const href = hrefFor({ accountSlug: card.accountSlug, canonicalPath: card.url }, tenant);
        const withAck = hrefFor(
          {
            accountSlug: card.accountSlug,
            canonicalPath: `${ackUrl.pathname}${ackUrl.search}${ackUrl.hash}`,
          },
          tenant,
        );
        const tone = cardTone(card.severity);
        const text = notificationCardText(card);
        return (
          <div
            key={card.id}
            data-testid="notification-card"
            data-notification-id={card.id}
            data-severity={card.severity}
            className="relative shrink-0 rounded-8 border"
            style={{ background: tone.bg, borderColor: tone.border }}
          >
            <Link
              href={withAck}
              prefetch={false}
              className="block min-w-0 rounded-8 px-3 py-1.5 pr-9 outline-offset-2"
              onNavigate={
                withAck.startsWith("/") && !withAck.startsWith("//")
                  ? (event) => {
                      event.preventDefault();
                      router.push(href);
                      ack.mutate({ taskId: card.taskId });
                      if (mobile) setOpenMobile(false);
                    }
                  : undefined
              }
            >
              <div className="sect truncate" style={{ color: tone.ink }}>
                {text.eyebrow}
              </div>
              <div
                className="flex min-w-0 items-baseline gap-2"
                title={`#${String(card.taskNumber)} ${text.taskTitle}`}
              >
                <span className="shrink-0 font-mono text-xs text-t2">
                  #{String(card.taskNumber)}
                </span>
                <span className="min-w-0 flex-1 truncate text-sm text-t2">{text.taskTitle}</span>
              </div>
              {text.body !== null && (
                <div className="truncate text-xs text-t3" title={text.body}>
                  {text.body}
                </div>
              )}
            </Link>
            <button
              type="button"
              className="iconbtn absolute top-1 right-1 size-6 shrink-0"
              aria-label={`Dismiss ${text.eyebrow} for task ${String(card.taskNumber)}`}
              disabled={ack.isPending && ack.variables.taskId === card.taskId}
              onClick={() => {
                ack.mutate({ taskId: card.taskId });
              }}
            >
              <PendingIcon
                pending={ack.isPending && ack.variables.taskId === card.taskId}
                icon={XIcon}
                className="size-3.5"
              />
            </button>
          </div>
        );
      })}
    </section>
  );
}
