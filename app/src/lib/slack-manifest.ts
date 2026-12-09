/** Canonical Slack permissions. Adding or removing one requires reinstall review. */
export const SLACK_MANIFEST_SCOPES = [
  "app_mentions:read",
  "canvases:read",
  "canvases:write",
  "channels:history",
  "channels:read",
  "chat:write",
  "chat:write.customize",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:write",
  // The unfurl PAIR. Slack scopes the event as well as the write:
  // `link_shared` is delivered only to an app holding `links:read`, and
  // `chat.unfurl` is authorized by `links:write`. One without the other is an
  // app that either never hears about a paste or hears and cannot answer.
  "links:read",
  "links:write",
  "mpim:history",
  "reactions:write",
  "usergroups:read",
  "users:read",
  "users:read.email",
] as const;

/** Canonical Slack event subscriptions. Order is stable and intentional. */
export const SLACK_MANIFEST_EVENTS = [
  "app_mention",
  "message.channels",
  "message.groups",
  "message.im",
  "message.mpim",
  "app_uninstalled",
  "tokens_revoked",
  "channel_archive",
  "channel_unarchive",
  "channel_deleted",
  "group_archive",
  "group_unarchive",
  "group_deleted",
  "channel_left",
  "group_left",
  // A channel's name is the only part of it a reader recognises, and it is the
  // one fact `conversations.info` cannot keep current on its own. The event
  // carries the new name in its payload, so a rename costs zero API calls.
  "channel_rename",
  "group_rename",
  "member_left_channel",
  "team_join",
  "user_change",
  "subteam_created",
  "subteam_updated",
  "team_access_granted",
  "team_access_revoked",
  "app_home_opened",
  "link_shared",
  // A person opened a Work Object card's details panel. No scope: Slack
  // delivers it to any app with `features.rich_previews` active. The trigger
  // it carries is what `entity.presentDetails` answers.
  "entity_details_requested",
] as const;

/**
 * Work Object entity types the app declares. Slack refuses to render a type
 * that is not declared here: `chat.postMessage` answers with the warning
 * "App does not support rich preview type <type>" and shows the fallback text.
 */
export const SLACK_MANIFEST_RICH_PREVIEW_ENTITY_TYPES = ["slack#/entities/task"] as const;

/**
 * The deployment's own origin, plus the bare hostname Slack needs for
 * `features.unfurl_domains`.
 *
 * Derived from the SAME parameter the two request URLs are built from, never
 * from `resolveUsableExternalPublicOrigin()`. This module is imported by
 * `components/project-settings-slack.tsx`, a client component, so reaching into
 * `server/lib/external-origin.ts` here would pull server code into the browser
 * bundle. It would also break `createPlaceholderSlackManifest`, which has to
 * render before any binding — and therefore any configured origin — exists.
 */
function validatedOrigin(value: string): { origin: string; hostname: string } {
  if (value === "" || value !== value.trim()) throw new Error("invalid_browser_origin");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid_browser_origin");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error("invalid_browser_origin");
  }
  // A trailing root dot names the same host and is not a form Slack's domain
  // field accepts. `URL` already lowercased it and stripped the default port.
  let hostname = url.hostname;
  while (hostname.endsWith(".")) hostname = hostname.slice(0, -1);
  if (hostname === "") throw new Error("invalid_browser_origin");
  return { origin: url.origin, hostname };
}

function validatedAccountIntegrationId(value: string): string {
  if (value === "" || value !== value.trim() || value.length > 256) {
    throw new Error("invalid_integration_id");
  }
  return encodeURIComponent(value);
}

/**
 * Complete credential-free Slack manifest shared by the settings UI and parity
 * tests. Its only deployment-specific values are the validated server public
 * origin and opaque account-integration id used in the two inbound endpoints.
 */
export function createSlackManifest(externalPublicOrigin: string, accountIntegrationId: string) {
  const { origin, hostname } = validatedOrigin(externalPublicOrigin);
  const id = validatedAccountIntegrationId(accountIntegrationId);
  const callbackUrls = {
    events: `${origin}/api/integrations/slack/${id}/events`,
    interactivity: `${origin}/api/integrations/slack/${id}/interactivity`,
  };
  return {
    _metadata: {
      major_version: 1,
      minor_version: 1,
    },
    display_information: {
      name: "unc",
      description: "Run unc collaborative tasks from Slack conversations.",
      background_color: "#171717",
    },
    features: {
      bot_user: {
        display_name: "unc",
        always_online: false,
      },
      app_home: {
        home_tab_enabled: true,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      // WHICH links Slack sends us a `link_shared` for. Without this key the
      // event is subscribed and never fires — there is no "leave it out and
      // stay safe" option, only "leave it out and ship something inert".
      //
      // It is a FEATURE, not an event-subscription setting: the manifest
      // reference (docs.slack.dev/reference/app-manifest) allows only
      // `request_url`, `bot_events`, `user_events` and `metadata_subscriptions`
      // under `settings.event_subscriptions`, and Slack rejects the whole
      // manifest — "Invalid additional property: unfurl_domains" — rather than
      // ignoring a key it does not know there.
      //
      // Rules, from Slack's link-unfurling guide
      // (docs.slack.dev/messaging/unfurling-links-in-messages, read 2026-08-26):
      //
      //   * "Your app can register up to five domains." One entry here, so
      //     the ceiling never binds.
      //   * "all additive subdomains and paths to the domain you provide will
      //     be considered matches" — a subdomain IS accepted, which settles
      //     the question our own `unc.example.com` placeholder raises. The
      //     caveat runs the other way and does not affect us: "By including a
      //     subdomain in your domain, you exclude the naked domain."
      //   * "leave out the protocol part of a URL when registering your
      //     domain" — hence `hostname`, not `origin`.
      //   * "Unicode domains are not supported". `URL` already returns the
      //     punycode (`xn--…`) form, which is ASCII, so an IDN deployment
      //     registers the supported spelling rather than the rejected one.
      //   * "You should own these domains". A deployment registers its own
      //     host, so this holds by construction.
      //
      // NOT documented, and therefore unknown rather than fine: whether Slack
      // refuses a platform-provided hostname (`*.vercel.app`, `*.fly.dev`).
      // The guide states no such restriction; nobody has probed it.
      //
      // One consequence of dropping the port: a deployment on a non-default
      // port registers the bare host, so Slack will report links to the same
      // host on the DEFAULT port too. That is the safe direction — the unfurl
      // handler compares full origins and refuses them, so we receive events
      // we do not act on rather than acting on links that are not ours.
      unfurl_domains: [hostname],
      // Work Objects (docs.slack.dev/messaging/work-objects-implementation).
      // The manifest reference (docs.slack.dev/reference/app-manifest) names
      // `is_active`, `entity_types` and `domain_allowlist` (up to 20 domains)
      // under `features.rich_previews`. Slack loads the details panel embed
      // only from an allowed domain, so the list carries this deployment's own
      // host, the same value as `unfurl_domains`.
      rich_previews: {
        is_active: true,
        entity_types: [...SLACK_MANIFEST_RICH_PREVIEW_ENTITY_TYPES],
        domain_allowlist: [hostname],
      },
    },
    oauth_config: {
      scopes: {
        bot: [...SLACK_MANIFEST_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        request_url: callbackUrls.events,
        bot_events: [...SLACK_MANIFEST_EVENTS],
      },
      interactivity: {
        is_enabled: true,
        request_url: callbackUrls.interactivity,
      },
      org_deploy_enabled: true,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  } as const;
}

/** Stable, copy-ready JSON serialization of {@link createSlackManifest}. */
export function renderSlackManifestJson(
  externalPublicOrigin: string,
  accountIntegrationId: string,
): string {
  return `${JSON.stringify(createSlackManifest(externalPublicOrigin, accountIntegrationId), null, 2)}\n`;
}

/**
 * The exact placeholder values `app/slack/manifest.yaml` hand-codes into its
 * two request URLs. An admin cannot obtain a real account-integration id before
 * a connection exists. `auth.test` needs an app already
 * installed, and the app's manifest needs a request URL before that — so the
 * FIRST pass of Slack app creation is necessarily against placeholder values.
 * Reusing the repo's own placeholder strings here means the bind-form-offered
 * manifest and the checked-in YAML describe the identical example app; a test
 * pins them together so they cannot silently drift apart.
 */
export const SLACK_MANIFEST_PLACEHOLDER_ORIGIN = "https://unc.example.com";
export const SLACK_MANIFEST_PLACEHOLDER_INTEGRATION_ID = "INTEGRATION_ID";

/**
 * The manifest offered in step 1 of the install sequence, before any binding
 * exists. Deliberately the SAME generator as the binding-specific manifest —
 * only the placeholder inputs differ — so there is exactly one source of
 * truth for scopes/events/features and no second copy to keep in sync by
 * hand.
 */
export function createPlaceholderSlackManifest() {
  return createSlackManifest(
    SLACK_MANIFEST_PLACEHOLDER_ORIGIN,
    SLACK_MANIFEST_PLACEHOLDER_INTEGRATION_ID,
  );
}

/** Stable, copy-ready JSON serialization of {@link createPlaceholderSlackManifest}. */
export function renderPlaceholderSlackManifestJson(): string {
  return `${JSON.stringify(createPlaceholderSlackManifest(), null, 2)}\n`;
}

export interface SlackSettingsArtifacts {
  callbackUrls: {
    events: string;
    interactivity: string;
  };
  manifestJson: string;
}

/**
 * Copy/download artifacts for one saved Slack connection. A missing server origin
 * deliberately produces no artifact so UI controls cannot fall back to a
 * browser, app-root, or loopback origin.
 */
export function createSlackSettingsArtifacts(
  externalPublicOrigin: string | null,
  accountIntegrationId: string,
): SlackSettingsArtifacts | null {
  if (externalPublicOrigin === null) return null;
  const manifest = createSlackManifest(externalPublicOrigin, accountIntegrationId);
  return {
    callbackUrls: {
      events: manifest.settings.event_subscriptions.request_url,
      interactivity: manifest.settings.interactivity.request_url,
    },
    manifestJson: `${JSON.stringify(manifest, null, 2)}\n`,
  };
}
