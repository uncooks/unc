import { must } from "../helpers/assert";
import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import {
  createSlackManifest,
  createSlackSettingsArtifacts,
  SLACK_MANIFEST_EVENTS,
  SLACK_MANIFEST_RICH_PREVIEW_ENTITY_TYPES,
  SLACK_MANIFEST_SCOPES,
} from "@/lib/slack-manifest";

type ManifestValue =
  | null
  | boolean
  | number
  | string
  | ManifestValue[]
  | { [key: string]: ManifestValue };

/**
 * Blank the values that legitimately differ per deployment, so everything else
 * has to match the reviewed YAML exactly.
 *
 * `unfurl_domains` belongs here for the same reason the two request URLs do:
 * all three are derived from the one origin parameter, and the YAML carries the
 * placeholder form of it. Normalizing the LIST rather than its entries keeps
 * the count pinned — a second domain appearing would still fail this.
 */
function normalizeDeploymentValues(value: ManifestValue): ManifestValue {
  if (Array.isArray(value)) return value.map(normalizeDeploymentValues);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (key === "request_url") return [key, "<deployment-request-url>"];
      if (key === "unfurl_domains" || key === "domain_allowlist") {
        return [key, (child as ManifestValue[]).map(() => "<deployment-host>")];
      }
      return [key, normalizeDeploymentValues(child)];
    }),
  );
}

describe("shared Slack manifest", () => {
  it("renders the complete canonical object deterministically", () => {
    const manifest = createSlackManifest("https://UNC.example:443/", "integration/id");
    expect(manifest.oauth_config.scopes.bot).toEqual([...SLACK_MANIFEST_SCOPES]);
    expect(manifest.settings.event_subscriptions.bot_events).toEqual([...SLACK_MANIFEST_EVENTS]);
    expect(manifest.features.app_home).toEqual({
      home_tab_enabled: true,
      messages_tab_enabled: true,
      messages_tab_read_only_enabled: false,
    });
    expect(manifest.settings).toMatchObject({
      org_deploy_enabled: true,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
      interactivity: { is_enabled: true },
    });
    expect(manifest.settings.event_subscriptions.request_url).toBe(
      "https://unc.example/api/integrations/slack/integration%2Fid/events",
    );
    // The unfurl domain comes from the SAME validated parameter as the request
    // URL above — host only, no scheme, no port, lowercased by `URL`. Pinned
    // here because the alternative implementation (reading the server origin
    // resolver) would drag server code into the client bundle that imports this
    // module, and would have nothing to render for the placeholder manifest.
    expect(manifest.features.unfurl_domains).toEqual(["unc.example"]);
    expect(manifest.features.rich_previews).toEqual({
      is_active: true,
      entity_types: ["slack#/entities/task"],
      domain_allowlist: ["unc.example"],
    });
    // Slack loads the details panel embed only from an allowed domain: the
    // same host the unfurl handler answers for.
    expect(manifest.features.rich_previews.domain_allowlist).toEqual(
      manifest.features.unfurl_domains,
    );
    const artifacts = createSlackSettingsArtifacts("https://UNC.example:443/", "integration/id");
    expect(artifacts?.manifestJson).toBe(`${JSON.stringify(manifest, null, 2)}
`);
  });

  it("keeps generated JSON in full credential-free parity with the reviewed YAML", async () => {
    const rendered = must(
      createSlackSettingsArtifacts("https://runtime.example", "binding/id"),
      "Slack settings artifacts",
    ).manifestJson;
    const generated = JSON.parse(rendered) as ManifestValue;
    const yamlText = await readFile(new URL("../../slack/manifest.yaml", import.meta.url), "utf8");
    const reviewed = parseYaml(yamlText) as ManifestValue;

    // Parse the renderer rather than comparing its source object: this pins the
    // actual copy-ready artifact. Only deployment-specific request URLs differ.
    expect(generated).toEqual(createSlackManifest("https://runtime.example", "binding/id"));
    expect(normalizeDeploymentValues(generated)).toEqual(normalizeDeploymentValues(reviewed));
    // Both sides carry exactly one domain, and the YAML's is the placeholder
    // host — pinned separately because the normalizer above deliberately cannot
    // see it.
    expect(
      (reviewed as { features: { unfurl_domains: string[] } }).features.unfurl_domains,
    ).toEqual(["unc.example.com"]);
    expect(
      (reviewed as { features: { rich_previews: { domain_allowlist: string[] } } }).features
        .rich_previews.domain_allowlist,
    ).toEqual(["unc.example.com"]);

    expect(SLACK_MANIFEST_SCOPES).toHaveLength(20);
    expect(SLACK_MANIFEST_EVENTS).toHaveLength(27);
    expect(JSON.stringify(generated)).not.toMatch(
      /bot_token|signing_secret|client_secret|client_id|xox[baprs]-/i,
    );
    expect(yamlText).not.toMatch(/^\s*(?:bot_token|signing_secret|client_secret|client_id)\s*:/im);
  });

  /**
   * Slack validates an uploaded manifest against a CLOSED schema: a key in the
   * wrong object is refused outright ("Invalid additional property:
   * unfurl_domains"), not ignored, and the refusal lands on the admin at
   * install step 1 with nothing installed. The parity test above compares the
   * generator against the YAML, so it stays green while both carry the same
   * misplacement; this pins placement against the reference
   * (docs.slack.dev/reference/app-manifest, read 2026-09-17) instead.
   */
  it("puts every key where Slack's manifest schema takes it", () => {
    const manifest = createSlackManifest("https://unc.example", "id");
    const FEATURE_KEYS = [
      "agent_view",
      "app_home",
      "assistant_view",
      "bot_user",
      "rich_previews",
      "search",
      "shortcuts",
      "slash_commands",
      "unfurl_domains",
      "workflow_steps",
    ];
    const EVENT_SUBSCRIPTION_KEYS = [
      "bot_events",
      "metadata_subscriptions",
      "request_url",
      "user_events",
    ];
    // The misplaced keys by name, so a failure says which one and where.
    expect({
      features: Object.keys(manifest.features).filter((key) => !FEATURE_KEYS.includes(key)),
      event_subscriptions: Object.keys(manifest.settings.event_subscriptions).filter(
        (key) => !EVENT_SUBSCRIPTION_KEYS.includes(key),
      ),
    }).toEqual({ features: [], event_subscriptions: [] });
  });

  /**
   * The scope every subscribed event needs in order to be DELIVERED.
   *
   * A by-name inventory of both lists (`slack-ingress.test.ts`) pins what is in
   * the manifest today. It cannot see whether the two lists agree with each
   * other, and that is exactly how `link_shared` shipped subscribed with no
   * `links:read`: the app installed, no card ever appeared for any paste, and
   * the inventory was green because it enforced the list it was handed. This
   * asserts the RULE instead, so the next event un-rejected from the README
   * brings its scope with it or fails here.
   *
   * Only unambiguous pairs belong in this table. The archive/delete events are
   * deliberately absent — Slack's event pages and scope pages disagree about
   * whether they need `channels:read`, and the README records that we request
   * the scope to insure against it rather than because the docs settle it.
   */
  const EVENT_DELIVERY_SCOPES: Record<string, readonly string[]> = {
    app_mention: ["app_mentions:read"],
    "message.channels": ["channels:history"],
    "message.groups": ["groups:history"],
    "message.im": ["im:history"],
    "message.mpim": ["mpim:history"],
    team_join: ["users:read"],
    user_change: ["users:read"],
    subteam_created: ["usergroups:read"],
    subteam_updated: ["usergroups:read"],
    channel_rename: ["channels:read"],
    group_rename: ["groups:read"],
    link_shared: ["links:read"],
  };

  it("requests the scope every subscribed event needs to be delivered", () => {
    const scopes = new Set<string>(SLACK_MANIFEST_SCOPES);
    for (const event of SLACK_MANIFEST_EVENTS) {
      for (const required of EVENT_DELIVERY_SCOPES[event] ?? []) {
        expect({ event, scope: required, held: scopes.has(required) }).toEqual({
          event,
          scope: required,
          held: true,
        });
      }
    }
  });

  /**
   * Unfurling needs FOUR pieces and holds none of them up alone: `links:read`
   * to hear the paste, `link_shared` to be told about it, `links:write` to
   * answer, and one `unfurl_domains` entry or the event never fires. Three out
   * of four is not a degraded feature, it is an inert one, and every
   * combination costs a reinstall to correct.
   */
  it("keeps all four unfurl pieces together or none of them", () => {
    const scopes = new Set<string>(SLACK_MANIFEST_SCOPES);
    const events = new Set<string>(SLACK_MANIFEST_EVENTS);
    const pieces = {
      read: scopes.has("links:read"),
      write: scopes.has("links:write"),
      event: events.has("link_shared"),
      // The count rather than a boolean: `unfurl_domains` is the one piece with
      // a ceiling as well as a floor, and Slack takes at most five.
      domainCount: createSlackManifest("https://unc.example", "id").features.unfurl_domains.length,
    };
    // All-or-nothing, asserted as one object so a failure names which piece is
    // missing rather than which boolean was false.
    expect(pieces).toEqual({ read: true, write: true, event: true, domainCount: 1 });
  });

  /**
   * Work Object cards need BOTH halves: the entity type declared under
   * `features.rich_previews` or Slack shows only fallback text, and the
   * `entity_details_requested` subscription or opening the details panel never
   * reaches us. The event costs a reinstall to add later, so neither half ships
   * alone.
   */
  it("keeps the Work Object pieces together", () => {
    const manifest = createSlackManifest("https://unc.example", "id");
    expect({
      active: manifest.features.rich_previews.is_active,
      declared: manifest.features.rich_previews.entity_types,
      event: (SLACK_MANIFEST_EVENTS as readonly string[]).includes("entity_details_requested"),
    }).toEqual({
      active: true,
      declared: [...SLACK_MANIFEST_RICH_PREVIEW_ENTITY_TYPES],
      event: true,
    });
    expect(SLACK_MANIFEST_RICH_PREVIEW_ENTITY_TYPES).toContain("slack#/entities/task");
  });

  it("uses one canonical server origin for manifest and individual callback artifacts", () => {
    const artifacts = createSlackSettingsArtifacts(
      "https://PUBLIC-deployment.example:443/",
      "binding/id",
    );
    expect(artifacts).not.toBeNull();
    if (!artifacts) throw new Error("expected Slack settings artifacts");

    const manifest = JSON.parse(artifacts.manifestJson) as ReturnType<typeof createSlackManifest>;
    expect(artifacts.callbackUrls).toEqual({
      events: "https://public-deployment.example/api/integrations/slack/binding%2Fid/events",
      interactivity:
        "https://public-deployment.example/api/integrations/slack/binding%2Fid/interactivity",
    });
    expect(manifest.settings.event_subscriptions.request_url).toBe(artifacts.callbackUrls.events);
    expect(manifest.settings.interactivity.request_url).toBe(artifacts.callbackUrls.interactivity);
  });

  it("derives the unfurl domain from the manifest's own origin parameter", () => {
    // A subdomain, which is the ordinary shape of a real deployment and of our
    // own placeholder. If Slack ever refuses one, this is where it shows.
    expect(
      createSlackManifest("https://unc.customer.example", "id").features.unfurl_domains,
    ).toEqual(["unc.customer.example"]);
    // One entry always, so Slack's five-domain ceiling cannot bind.
    expect(createSlackManifest("https://other.example", "id").features.unfurl_domains).toHaveLength(
      1,
    );
    // A trailing root dot names the same host and is not a form Slack's domain
    // field takes.
    expect(createSlackManifest("https://unc.example.com./", "id").features.unfurl_domains).toEqual([
      "unc.example.com",
    ]);
    // Slack: "Unicode domains are not supported." `URL` hands back the punycode
    // form, which is ASCII, so an IDN deployment registers the spelling Slack
    // takes rather than the one it rejects.
    expect(createSlackManifest("https://ünc.example", "id").features.unfurl_domains).toEqual([
      "xn--nc-wka.example",
    ]);
    // No protocol and no port: Slack registers a DOMAIN. A non-default port
    // therefore widens what Slack reports, which the unfurl handler narrows
    // again by comparing full origins.
    expect(createSlackManifest("https://unc.example:8443", "id").features.unfurl_domains).toEqual([
      "unc.example",
    ]);
  });

  it("produces no copy or download artifacts without a usable server origin", () => {
    expect(createSlackSettingsArtifacts(null, "binding-id")).toBeNull();
  });

  it.each(["", "/relative", "https://unc.example/path", "https://user@unc.example"])(
    "refuses an invalid external origin %j",
    (origin) => {
      expect(() => createSlackManifest(origin, "integration-id")).toThrow("invalid_browser_origin");
    },
  );
});
