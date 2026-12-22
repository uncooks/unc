"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { InfoIcon, OctagonXIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useCanonicalTaskHref } from "@/contexts/tenant-host";
import type { Notice, NoticeLevel } from "@/lib/notices";

/**
 * One global notice, as a flush full-width strip filling the notice well
 * (`notice-shell.tsx`): the level's tone wash, a tone line along the bottom.
 *
 * Everything it is handed is meant to be shown — the server resolves mutes, so
 * there is no filtering here.
 */

/** The card's whole appearance per severity.
 *
 *  The glyphs are the ones `ui/sonner.tsx` already maps to the matching toast
 *  type, so a warning notice and a warning toast wear the same mark.
 *
 *  **The tone colours the CARD, not just the glyph.** An error rendered as a
 *  white card with a small red icon reads as a note; an error is an alarm and
 *  has to look like one at a glance, from across the room, before any word is
 *  read. Use the existing danger vocabulary:
 *  a tone WASH plus a tone border and tone label, not a filled
 *  red slab, which is reserved for a dialog's final confirm.
 *
 *  The washes are `color-mix`ed into `--content` rather than layered as
 *  translucent `--tone-*-soft`, so the card stays opaque over the well and its
 *  value is knowable instead of depending on whatever it lands on.
 */
export const NOTICE_CARD_TONE: Record<
  NoticeLevel,
  { bg: string; border: string; ink: string; well: string; btn: string; Icon: typeof InfoIcon }
> = {
  error: {
    bg: "color-mix(in srgb, var(--tone-error) 14%, var(--content))",
    border: "color-mix(in srgb, var(--tone-error) 45%, transparent)",
    ink: "var(--tone-error)",
    well: "color-mix(in srgb, var(--tone-error) 13%, transparent)",
    btn: "btn-danger",
    Icon: OctagonXIcon,
  },
  warning: {
    bg: "color-mix(in srgb, var(--tone-attention) 16%, var(--content))",
    border: "color-mix(in srgb, var(--tone-attention) 45%, transparent)",
    ink: "var(--tone-attention)",
    well: "color-mix(in srgb, var(--tone-attention) 14%, transparent)",
    btn: "btn-attention",
    Icon: TriangleAlertIcon,
  },
  // Info takes the calm end of the green/amber/red run. Same construction as
  // the other two rather than a bare content surface, so all three levels read
  // as one family and the band's tint is echoed by the card in every case.
  info: {
    bg: "color-mix(in srgb, var(--tone-active) 14%, var(--content))",
    border: "color-mix(in srgb, var(--tone-active) 45%, transparent)",
    ink: "var(--tone-active)",
    well: "color-mix(in srgb, var(--tone-active) 12%, transparent)",
    btn: "btn-success",
    Icon: InfoIcon,
  },
};

/** The well's tone cast per level, consumed by `notice-shell.tsx`. Kept beside
 *  the card's own colours so the two halves of one notice cannot drift. */
export const NOTICE_WELL_TONE: Record<NoticeLevel, string> = {
  error: NOTICE_CARD_TONE.error.well,
  warning: NOTICE_CARD_TONE.warning.well,
  info: NOTICE_CARD_TONE.info.well,
};

export function NoticeCard({
  ref,
  notice,
  extraCount,
  dismissing = false,
  onDismissStart,
  onDismissFailed,
}: {
  ref?: React.Ref<HTMLDivElement>;
  notice: Notice | null;
  extraCount: number;
  dismissing?: boolean;
  onDismissStart?: () => void;
  onDismissFailed?: () => void;
}) {
  const { openAccountSettings, openProjectSettings } = useSettingsModal();
  // The store still clears on the pushed frame — one authority. The exit
  // animation only runs ahead of it, and rewinds if the write did not land.
  const dismissMut = trpc.user.dismissNotice.useMutation({
    onError: (e) => {
      onDismissFailed?.();
      toast.error(e.message);
    },
  });

  const retry = trpc.externalFailure.retry.useMutation({
    onError: (error) => toast.error(error.message),
  });
  const href = useCanonicalTaskHref(notice?.href);
  if (!notice) return null;

  const { bg, border, ink, btn, Icon } = NOTICE_CARD_TONE[notice.level];

  function runAction(): void {
    if (!notice?.action) return;
    if (notice.action.type === "externalFailureRetry") {
      retry.mutate({ noticeKey: notice.action.noticeKey });
      return;
    }
    if (notice.action.type === "accountSettings") {
      openAccountSettings(notice.action.tab);
    } else if (notice.action.type === "projectSettings") {
      const { projectId, tab, focus, remoteId } = notice.action;
      openProjectSettings(projectId, tab, { focus, remoteId });
    } else {
      window.open(notice.action.href, "_blank", "noopener,noreferrer");
    }
  }

  function dismiss(): void {
    if (!notice) return;
    // The end of the viewer's local day. The server does not know the timezone,
    // so the deadline is computed by the only party that does; it clamps rather
    // than trusting it outright.
    const now = new Date();
    const mutedUntil = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
    onDismissStart?.();
    dismissMut.mutate({ key: notice.key, fingerprint: notice.fingerprint, mutedUntil });
  }

  const hasControls = Boolean(notice.href ?? notice.action) || extraCount > 0;

  return (
    // The card body is inert; only its controls act. A stray click on the
    // message must not run a Retry, which clears the cause and re-runs work the
    // provider may still refuse, bringing the same notice straight back.
    //
    // Below `sm` the controls take their own row under the message, so the
    // message keeps the card's width instead of the leftovers beside three
    // buttons; from `sm` up everything sits on one centred line.
    <div
      ref={ref}
      data-testid="notice-bar"
      className={
        "pointer-events-auto relative flex w-full flex-wrap items-center gap-x-3 gap-y-1.5 " +
        "border-b px-4 py-2.5 sm:flex-nowrap sm:justify-center " +
        "transition-[opacity,transform] duration-200 ease-out " +
        // Rises as it goes, in the same direction the well closes, so the two
        // read as one movement rather than a fade on top of a collapse.
        (dismissing ? "-translate-y-1 opacity-0" : "translate-y-0 opacity-100")
      }
      style={{ background: bg, borderColor: border }}
    >
      <Icon className="size-4 shrink-0" style={{ color: ink }} />
      {/* 14px: this is a statement the reader has to take in, and 13 is the
          scale's SECONDARY tier.
          It WRAPS rather than truncating. A notice cut off at "cannot read or
          writ…" has failed at the only job it has, and unlike a table cell there
          is no row to expand — so the card grows to two lines instead. `title`
          still carries the full string for the rare third line.
          `flex-1` only on a phone, where it fills the first row beside the
          dismiss. From `sm` up it sizes to its content and the row is centred,
          so the action sits beside the sentence rather than across a gap. */}
      <p
        className="text-14 text-t2 line-clamp-2 min-w-0 flex-1 sm:flex-initial"
        title={notice.message}
      >
        {notice.message}
      </p>
      {hasControls && (
        // `order-last` + full width drops the group onto its own row on a
        // phone, indented past the icon (16px + the 12px gap) to align with the
        // message. DOM order stays message → controls → dismiss for keyboards.
        <div className="order-last flex w-full items-center gap-3 pl-7 sm:order-none sm:w-auto sm:shrink-0 sm:pl-0">
          {href && (
            <a className="shrink-0 whitespace-nowrap text-13 text-t2 underline" href={href}>
              Open task
            </a>
          )}
          {notice.action && (
            <button
              type="button"
              data-testid="notice-bar-action"
              onClick={runAction}
              // The tone tier matching the level — `.btn-danger` / `.btn-attention`
              // / `.btn-success`, all already in `components.css` and already used
              // by the repository settings rows. NOT `.btn-ghost`: its `--tint` is
              // a translucent NEUTRAL that works on white cards, but
              // over a saturated tint it composites to a grey
              // patch that stops reading as a control.
              className={`btn ${btn} shrink-0`}
            >
              {notice.action.label}
            </button>
          )}
          {/* Labelled, and to the LEFT of the dismiss. As a bare "+1" wedged
              between the button and the ✕ it read as a badge on one of them
              rather than a count of what is queued behind this one. */}
          {extraCount > 0 && (
            <span className="text-13 text-t3 shrink-0 whitespace-nowrap">
              +{String(extraCount)} more
            </span>
          )}
        </div>
      )}
      {/* A condition resolving on its own (a restart, until the socket comes
          back) runs an indeterminate segment along the bottom border. */}
      {notice.progress === "indeterminate" ? (
        <div className="pointer-events-none absolute inset-x-0 -bottom-px h-[2px] overflow-hidden">
          <div className="notice-indeterminate h-full w-1/3" style={{ background: ink }} />
        </div>
      ) : null}
      {notice.dismissible !== false && (
        <button
          type="button"
          data-testid="notice-bar-dismiss"
          aria-label="Dismiss"
          disabled={dismissMut.isPending}
          onClick={dismiss}
          className="iconbtn size-7 shrink-0"
        >
          <PendingIcon pending={dismissMut.isPending} icon={XIcon} />
        </button>
      )}
    </div>
  );
}
