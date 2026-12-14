"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { useMemo, useState } from "react";
import { Copy, Download, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { downloadBlob } from "@/lib/download-file";
import { SettingsRow, SettingsSection } from "@/components/ui/settings";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  createSlackSettingsArtifacts,
  renderPlaceholderSlackManifestJson,
} from "@/lib/slack-manifest";
import {
  uncAppIconDataUrl,
  uncAppIconFilename,
  uncAppIconPngBlob,
  type UncAppIconTheme,
} from "@/lib/unc-app-icon";

/**
 * The Slack install sequence's steps and the artifacts each one hands out.
 *
 * Presentational only: `slack-setup-wizard` drives which step is showing, and
 * the connection's Manage screen renders the unnumbered `SlackRequestUrlsSection`
 * out of the same file. Its own module because those two surfaces import each
 * other, so sharing from either would close an import cycle.
 */

/** What every artifact control says when it is dead. One string, because the
 *  two callback buttons already carried it and the two manifest buttons carried
 *  nothing — same disabled state, half of it unexplained. */
const ARTIFACT_UNAVAILABLE = "Public app origin is unavailable";

/**
 * The Slack app-config site, where every manual step in this file happens.
 *
 * Always the app LIST, never a per-app deep link: `account_integrations.appId`
 * is cached from the first OUTBOUND message, so it is null for the whole bind
 * form and null precisely when the never-received-events hint is showing — the
 * two places that need the link most. A link that 404s two thirds of the time
 * is worse than one extra click.
 *
 * `_blank` because these are instructions followed WITH the settings modal open;
 * same-tab navigation would throw away the form being filled in.
 */
export function SlackAppsLink({ children }: { children?: React.ReactNode }) {
  return (
    <a
      href="https://api.slack.com/apps"
      target="_blank"
      rel="noopener noreferrer"
      className="underline underline-offset-4 hover:text-t1"
    >
      {children ?? "api.slack.com/apps"}
    </a>
  );
}

function CallbackCopyButton({
  label,
  url,
  testId,
}: {
  label: string;
  url: string | null;
  testId: string;
}) {
  const copy = async (): Promise<void> => {
    if (url === null) return;
    try {
      await navigator.clipboard.writeText(url);
      toast.success(`${label} callback URL copied`);
    } catch {
      toast.error(`Could not copy ${label.toLowerCase()} callback URL`);
    }
  };

  return (
    <button
      type="button"
      className="btn btn-ghost"
      title={url ?? ARTIFACT_UNAVAILABLE}
      disabled={url === null}
      onClick={() => {
        void copy();
      }}
      data-testid={testId}
    >
      <Copy width={14} height={14} aria-hidden />
      {/* The row's own label already names which URL this is; the button says
          only what it does. The full name stays in the screen-reader text,
          which has no row label beside it. */}
      <span aria-hidden>Copy</span>
      <span className="sr-only">
        {url
          ? `Copy ${label.toLowerCase()} callback URL ${url}`
          : `${label} callback URL unavailable until a public app origin is configured`}
      </span>
    </button>
  );
}

function manifestFilenameForIntegration(integrationId: string): string {
  const safeId = integrationId.replaceAll(/[^a-zA-Z0-9._-]/g, "-") || "integration";
  return `unc-slack-manifest-${safeId}.json`;
}

function ManifestJsonButtons({
  filename,
  manifestJson,
  copyTestId = "settings-slack-copy-manifest",
  downloadTestId = "settings-slack-download-manifest",
}: {
  filename: string;
  manifestJson: string | null;
  copyTestId?: string;
  downloadTestId?: string;
}) {
  const copy = async (): Promise<void> => {
    if (manifestJson === null) return;
    try {
      await navigator.clipboard.writeText(manifestJson);
      toast.success("Slack manifest JSON copied");
    } catch {
      toast.error("Could not copy Slack manifest JSON");
    }
  };

  const download = (): void => {
    if (manifestJson === null) return;
    try {
      downloadBlob(new Blob([manifestJson], { type: "application/json" }), filename);
      toast.success("Slack manifest JSON downloaded");
    } catch {
      toast.error("Could not download Slack manifest JSON");
    }
  };

  // Own wrapper, so the pair reads as one group: bare children of a
  // `SettingsRow` take its label/control `gap-4` between themselves. `gap-2` is
  // this surface's spacing for adjacent controls in a row slot — the member-ID
  // and app-icon rows use it too, so no two rows of a section disagree. Wraps
  // internally because these sit beside two more buttons at 390px.
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="btn btn-ghost"
        title={manifestJson === null ? ARTIFACT_UNAVAILABLE : undefined}
        disabled={manifestJson === null}
        onClick={() => {
          void copy();
        }}
        data-testid={copyTestId}
      >
        <Copy width={14} height={14} aria-hidden />
        Copy
      </button>
      <button
        type="button"
        className="btn btn-ghost"
        title={manifestJson === null ? ARTIFACT_UNAVAILABLE : undefined}
        disabled={manifestJson === null}
        onClick={download}
        data-testid={downloadTestId}
      >
        <Download width={14} height={14} aria-hidden />
        Download
      </button>
    </div>
  );
}

/**
 * The three things an admin carries to the Slack app config, one row each.
 *
 * A row per artifact rather than a strip of buttons: each one goes to a
 * DIFFERENT page of that config, and a bare button cannot say which. Only
 * things unc actually hands over get a row — an instruction with no artifact
 * behind it is a step, and a labelled row with an empty control slot reads as
 * a setting whose switch went missing.
 */
export function SlackArtifactRows({
  integrationId,
  externalPublicOrigin,
}: {
  integrationId: string;
  externalPublicOrigin: string | null;
}) {
  const artifacts = createSlackSettingsArtifacts(externalPublicOrigin, integrationId);
  return (
    <>
      <SettingsRow
        label="Connection manifest"
        description={
          <>
            Paste it into <SlackAppsLink /> → your app → <strong>Features</strong> →{" "}
            <strong>App Manifest</strong>, then save. It carries both Request URLs below.
          </>
        }
        data-testid="settings-slack-manifest-row"
      >
        <ManifestJsonButtons
          filename={manifestFilenameForIntegration(integrationId)}
          manifestJson={artifacts?.manifestJson ?? null}
        />
      </SettingsRow>
      <SettingsRow
        label="Events Request URL"
        description={
          <>
            <strong>Event Subscriptions</strong> → <strong>Request URL</strong>
          </>
        }
        data-testid="settings-slack-verify-request-url"
      >
        <CallbackCopyButton
          label="Events"
          url={artifacts?.callbackUrls.events ?? null}
          testId="settings-slack-copy-events"
        />
      </SettingsRow>
      <SettingsRow
        label="Interactivity Request URL"
        description={
          <>
            <strong>Interactivity &amp; Shortcuts</strong> → <strong>Request URL</strong>
          </>
        }
        data-testid="settings-slack-interactivity-row"
      >
        <CallbackCopyButton
          label="Interactivity"
          url={artifacts?.callbackUrls.interactivity ?? null}
          testId="settings-slack-copy-interactivity"
        />
      </SettingsRow>
    </>
  );
}

/**
 * Something the admin must do that this surface cannot do for them, in the
 * app's warning vocabulary from `notice-bar.tsx`: attention wash, attention
 * border, attention glyph. Deliberately not a `SettingsRow` — a labelled row
 * with an empty control slot claims to be a setting, and these are errands.
 */
function SlackManualStepWarning({
  children,
  testId,
}: {
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <div
      role="note"
      className="mt-3 flex items-start gap-2 rounded-8 border px-3 py-2 text-13"
      style={{
        background: "color-mix(in srgb, var(--tone-attention) 16%, var(--content))",
        borderColor: "color-mix(in srgb, var(--tone-attention) 45%, transparent)",
      }}
      data-testid={testId}
    >
      <TriangleAlert
        width={15}
        height={15}
        aria-hidden
        className="mt-px shrink-0"
        style={{ color: "var(--tone-attention)" }}
      />
      <p className="min-w-0">{children}</p>
    </div>
  );
}

/**
 * Deterministic and input-free, so it is computed once at module load rather
 * than on every render of every subview that offers it.
 */
const PLACEHOLDER_SLACK_MANIFEST_JSON = renderPlaceholderSlackManifestJson();

/**
 * Install sequence, step 1 of 6. The first step that can be taken: it needs no
 * server origin and no integration id — unlike the connection-specific manifest
 * of step 4 — so its controls are never disabled. A one-pass draft-integration
 * flow was considered and rejected for this: see the commit message for why.
 */
export function SlackPlaceholderManifestStep() {
  return (
    <SettingsSection
      title="Step 1 — Create the Slack app"
      // Names the path through Slack's own UI, not just the destination:
      // "create an app from a manifest" is three unlabelled choices deep on a
      // page whose primary button does something else. What each artifact IS
      // belongs to its own row, not here.
      description={
        <>
          On <SlackAppsLink />, choose <strong>Create New App</strong> →{" "}
          <strong>From a manifest</strong>, then pick the workspace
        </>
      }
      data-testid="settings-slack-step-1"
    >
      <SettingsRow label="Placeholder manifest" description="Paste this into the manifest box">
        <ManifestJsonButtons
          filename="unc-slack-manifest-placeholder.json"
          manifestJson={PLACEHOLDER_SLACK_MANIFEST_JSON}
          copyTestId="settings-slack-copy-placeholder-manifest"
          downloadTestId="settings-slack-download-placeholder-manifest"
        />
      </SettingsRow>
      <SlackAppIconRow />
    </SettingsSection>
  );
}

/**
 * The app icon, which the manifest cannot carry: `display_information` takes a
 * name, a description and a background colour, and Slack takes the icon itself
 * as a separate upload. So the choice and the file live here, next to the
 * manifest they belong with, and the row says where the file goes.
 */
function SlackAppIconRow() {
  const [theme, setTheme] = useState<UncAppIconTheme>("dark");
  const [pending, setPending] = useState(false);
  const preview = useMemo(() => uncAppIconDataUrl(theme), [theme]);

  const download = async (): Promise<void> => {
    setPending(true);
    try {
      downloadBlob(await uncAppIconPngBlob(theme), uncAppIconFilename(theme));
      toast.success("unc app icon downloaded");
    } catch {
      toast.error("Could not render the unc app icon");
    } finally {
      setPending(false);
    }
  };

  return (
    <SettingsRow
      label="App icon"
      description={
        <>
          Upload it on <SlackAppsLink /> → your app →<br />
          Basic Information → Display Information.
        </>
      }
      data-testid="settings-slack-app-icon"
    >
      {/* Must wrap: preview + segmented control + button is the widest control
          group on this surface, and `SettingsRow` stacks only for a `.field`,
          input or select trigger — none of which this is — so beside a two-line
          label it would otherwise run past the panel. */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {/* The preview is the SVG the PNG is rasterized from, so what is shown
            is what downloads — no second drawing to fall out of step. */}
        {/* eslint-disable-next-line @next/next/no-img-element -- inline SVG data URI, nothing for next/image to optimize */}
        <img
          src={preview}
          alt={`unc app icon, ${theme}`}
          width={32}
          height={32}
          className="size-8 shrink-0 rounded-6 border border-line"
          data-testid="settings-slack-app-icon-preview"
        />
        <ToggleGroup
          value={[theme]}
          onValueChange={(values) => {
            const next = values[values.length - 1];
            if (next === "light" || next === "dark") setTheme(next);
          }}
        >
          <ToggleGroupItem
            value="light"
            aria-label="Light app icon"
            data-testid="settings-slack-app-icon-light"
            disabled={pending}
          >
            Light
          </ToggleGroupItem>
          <ToggleGroupItem
            value="dark"
            aria-label="Dark app icon"
            data-testid="settings-slack-app-icon-dark"
            disabled={pending}
          >
            Dark
          </ToggleGroupItem>
        </ToggleGroup>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={pending}
          onClick={() => {
            void download();
          }}
          data-testid="settings-slack-download-app-icon"
        >
          <PendingIcon pending={pending} icon={Download} className="size-4" />
          Download icon
        </button>
      </div>
    </SettingsRow>
  );
}

/** Install sequence, step 2 of 6: purely instructional, no unc-side control. */
export function SlackInstallAppStep() {
  return (
    <SettingsSection
      title="Step 2 — Install the app"
      description={
        <>
          From the same <SlackAppsLink>app page</SlackAppsLink>, install it to the workspace
        </>
      }
      data-testid="settings-slack-step-2"
    />
  );
}

/**
 * The connection's real request URLs and the manifest that carries them, which
 * only exist once the connection does. Two surfaces hand them out — the install
 * wizard's step 4, and the connection's own Manage screen for as long as it
 * lives — so the controls and the reason they can be dead are shared, and only
 * the heading differs.
 */
function SlackRequestUrlArtifacts({
  integrationId,
  externalPublicOrigin,
  title,
  description,
  children,
}: {
  integrationId: string;
  externalPublicOrigin: string | null;
  title: string;
  description: React.ReactNode;
  /** Manual steps that belong to the install sequence. Step 4 passes them;
   *  Manage passes none, because by then the sequence is over and only the
   *  artifacts stay worth showing. */
  children?: React.ReactNode;
}) {
  return (
    <SettingsSection
      title={title}
      // The Alert that explains a missing origin lives on surfaces this
      // section is not always rendered beside, so it says it too rather than
      // showing dead controls and no reason.
      description={
        externalPublicOrigin === null
          ? "Unavailable until the server has a usable UNC_PUBLIC_URL — every artifact below would otherwise carry a browser or loopback origin."
          : description
      }
      data-testid="settings-slack-artifacts"
    >
      <SlackArtifactRows
        integrationId={integrationId}
        externalPublicOrigin={externalPublicOrigin}
      />
      {children}
    </SettingsSection>
  );
}

/**
 * Install sequence, step 4 of 6.
 *
 * Applying the manifest and verifying the Request URL are one step, not two:
 * both happen on the same app, in the same visit, and the Delayed Events switch
 * sits on the page being verified. Neither of the last two is automatable — a
 * manifest-set Request URL is never verified for you, and Slack does not expose
 * Delayed Events in the manifest at all — so each row says where it is rather
 * than the step waiting on a signal that will never arrive by itself.
 */
export function SlackApplyManifestStep({
  integrationId,
  externalPublicOrigin,
}: {
  integrationId: string;
  externalPublicOrigin: string | null;
}) {
  return (
    <SlackRequestUrlArtifacts
      integrationId={integrationId}
      externalPublicOrigin={externalPublicOrigin}
      title="Step 4 — Apply the manifest and verify the URLs"
      description="Replace placeholder manifest you've used in step 1"
    >
      <SlackManualStepWarning testId="settings-slack-delayed-events">
        Before leaving <strong>Event Subscriptions</strong>, turn on <strong>Delayed Events</strong>
        . Slack does not expose that switch in the app manifest and unc cannot read it back, so this
        is the only place it will ever be mentioned. Without it, an event unc fails to acknowledge
        is retried for five minutes instead of 24 hours.
      </SlackManualStepWarning>
    </SlackRequestUrlArtifacts>
  );
}

/**
 * The same artifacts on the Manage screen, deliberately unnumbered: the wizard
 * owns the sequence, and by the time a connection is being managed these are no
 * longer a step but a reference — needed again whenever the public app origin
 * changes or the Slack app is recreated.
 */
export function SlackRequestUrlsSection({
  integrationId,
  externalPublicOrigin,
}: {
  integrationId: string;
  externalPublicOrigin: string | null;
}) {
  return (
    <SlackRequestUrlArtifacts
      integrationId={integrationId}
      externalPublicOrigin={externalPublicOrigin}
      title="Request URLs & manifest"
      description={
        <>
          This connection&apos;s callback URLs and the manifest that carries them. Apply them on{" "}
          <SlackAppsLink /> again whenever the public app origin changes.
        </>
      }
    />
  );
}

/**
 * Install sequence, step 6 of 6. The one step unc cannot perform, check or
 * fake: a valid token only proves unc can call Slack, never that Slack can
 * reach unc. An inbound event is the sole durable proof, so the step waits for
 * one rather than declaring itself finished.
 */
export function SlackMentionStep({ received }: { received: boolean }) {
  return (
    <SettingsSection
      title="Step 6 — Mention unc"
      description="In Slack, invite unc to a channel and mention it"
      data-testid="settings-slack-step-6"
    >
      {received ? (
        <p className="text-13 text-t3" data-testid="settings-slack-setup-complete">
          Setup complete — Slack has delivered a verified event to this workspace.
        </p>
      ) : (
        <p
          className="flex items-center gap-2 text-13 text-t3"
          data-testid="settings-slack-awaiting-event"
        >
          <Spinner className="size-4" />
          Waiting for the first event from Slack.
        </p>
      )}
    </SettingsSection>
  );
}
