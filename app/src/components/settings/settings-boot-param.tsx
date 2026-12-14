"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { trpc } from "@/components/providers";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { SettingsLoading } from "@/components/ui/settings";
import { toast } from "sonner";

import { showGithubAppReturnToast } from "@/components/settings/github-app-settings";
import { githubAppManifestErrorMessage } from "@/lib/github-app-manifest-return";
import { useSettingsModal } from "@/contexts/settings-modal";

/**
 * The one URL-driven entry into the settings modal: the MCP OAuth callback is a
 * full browser round-trip, so it can't reopen a client-state modal directly. It
 * lands on `/home` with `?accountSlug=…&settings=org-integrations` and an
 * `mcpConnected` or `mcpError` result. The GitHub App setup callback and the
 * GitHub link return the same way with `githubApp=<code>` (and `githubAppLogin`),
 * with or without `accountSlug`; a Linked accounts reconnect adds
 * `linkReconnected`. This reader opens the matching settings, reports the
 * result, then strips the params so a refresh does not replay it. Manifest
 * creation returns with settings=instance-github-app and created or error;
 * the outcome is shown once through a toast before URL cleanup. Onboarding
 * finished without a project lands with `settings=org-projects`.
 * The project and memory parameters remain supported for non-OAuth boot links.
 */

/**
 * Better Auth appends its refusal code as `error` to the link error callback.
 * The URL is user-supplied, so only a bare code is echoed.
 */
function linkFailureSuffix(code: string | null): string {
  return code && /^[A-Za-z_]{1,64}$/.test(code) ? ` (${code})` : "";
}
/** Codes `/verify-email` and its guard append to the email-change callback. */
function emailChangeErrorMessage(code: string): string {
  switch (code) {
    case "TOKEN_EXPIRED":
      return "That email change link expired. Request a new one from Profile settings.";
    case "INVALID_USER":
      return "That email change link belongs to another account. Sign out and open it again.";
    case "EMAIL_TAKEN":
      return "That email address is already used by another account.";
    case "INSTANCE_ADMIN_EMAIL":
      return "That email address is reserved for an instance admin.";
    default:
      return `That email change link is invalid${linkFailureSuffix(code)}. Request a new one from Profile settings.`;
  }
}

const CLOUD_LINK_ERRORS: ReadonlyMap<string, string> = new Map([
  ["cloud_canceled", "unc cloud linking was canceled"],
  ["cloud_link_failed", "Couldn't link unc cloud"],
  ["cloud_account_in_use", "That unc cloud account is linked to another user"],
  ["cloud_access_denied", "Turned off on this instance"],
  ["cloud_unlink_first", "Unlink first to switch unc cloud account"],
  ["cloud_newer_link", "A newer unc cloud link already exists"],
  ["cloud_insufficient_org_role", "You need admin or owner in your unc cloud org"],
  ["cloud_instance_unreachable", "unc cloud couldn't reach this instance"],
  [
    "cloud_registration_changed",
    "This instance's unc cloud registration changed. Try linking again.",
  ],
]);

export function SettingsBootParam() {
  const router = useRouter();
  const params = useSearchParams();
  const utils = trpc.useUtils();
  const { openProjectSettings, openOrgSettings, openAccountSettings } = useSettingsModal();
  const handled = useRef(false);
  const [connect, setConnect] = useState<{ installationHint?: string } | null>(null);

  useEffect(() => {
    if (handled.current) return;

    const projectId = params.get("projectId");
    const accountSlug = params.get("accountSlug");
    const settings = params.get("settings");
    const memoryId = params.get("memoryId");
    const mcpConnected = params.get("mcpConnected");
    const mcpError = params.get("mcpError");
    const linkError = params.get("linkError");
    const linkReconnected = params.get("linkReconnected");
    const cloudLink = params.get("cloudLink") === "1";
    const cloudLinkError = params.get("cloudLinkError") === "1";
    const cloudReturn =
      (cloudLink || cloudLinkError) &&
      (settings === "account-linked-accounts" ||
        settings === "account-preferences" ||
        (settings === "org-runtimes" && !!accountSlug));
    const githubApp = params.get("githubApp");
    const githubAppLogin = params.get("githubAppLogin");
    const created = params.get("created");
    const error = params.get("error");

    if (
      !projectId &&
      !accountSlug &&
      !mcpConnected &&
      !mcpError &&
      !githubApp &&
      settings !== "account-linked-accounts" &&
      settings !== "account-preferences" &&
      settings !== "account-email" &&
      settings !== "instance-github-app"
    )
      return;
    handled.current = true;

    if (cloudReturn) {
      void utils.uncCloud.status.invalidate();
      void utils.uncover.links.invalidate();
      if (accountSlug && settings === "org-runtimes") openOrgSettings(accountSlug, "runtimes");
      else openAccountSettings(settings === "account-preferences" ? "preferences" : "profile");
      if (cloudLinkError)
        toast.error(CLOUD_LINK_ERRORS.get(error ?? "") ?? "Couldn't link unc cloud");
      else toast.success("unc cloud linked");
    } else if (githubApp === "connect") {
      const focus = { installationHint: params.get("installationId") ?? undefined };
      if (accountSlug) openOrgSettings(accountSlug, "integrations", { githubAppConnect: focus });
      else setConnect(focus);
      if (linkError) toast.error(`GitHub could not be linked${linkFailureSuffix(error)}`);
    } else if (settings === "instance-github-app") {
      if (created === "1") toast.success("GitHub App created and stored.");
      else if (error) toast.error(githubAppManifestErrorMessage(error));
      openAccountSettings("instance-github-app");
    } else if (settings === "account-linked-accounts") {
      openAccountSettings("profile");
      if (linkError)
        toast.error(
          `The account could not be linked${linkFailureSuffix(error)}. Try again from Linked accounts.`,
        );
      else if (linkReconnected) toast.success("GitHub reconnected");
    } else if (settings === "account-preferences") {
      openAccountSettings("preferences");
    } else if (settings === "account-email") {
      openAccountSettings("profile");
      if (error) toast.error(emailChangeErrorMessage(error));
      else toast.success("Email changed.");
    } else if (accountSlug && settings === "org-integrations") {
      openOrgSettings(accountSlug, "integrations");
    } else if (accountSlug && settings === "org-projects") {
      openOrgSettings(accountSlug, "projects");
    } else if (projectId && settings) {
      // Only carry the memory deep-link when it actually targets the Memory
      // tab — the Memory panel is the sole consumer (and clearer) of the focus,
      // and it is mounted lazily, so a `memoryId` paired with another tab would
      // sit unconsumed and pop the edit subview whenever the user later opened
      // Memory.
      openProjectSettings(
        projectId,
        settings,
        memoryId && settings === "memories" ? { memoryId } : undefined,
      );
    }
    if (mcpConnected) toast.success(`Connected to ${mcpConnected}`);
    if (mcpError) toast.error(mcpOAuthErrorMessage(mcpError));
    if (githubApp && githubApp !== "connect")
      showGithubAppReturnToast(githubApp, githubAppLogin, accountSlug);

    const next = new URLSearchParams(params);
    next.delete("projectId");
    next.delete("accountSlug");
    next.delete("settings");
    next.delete("memoryId");
    next.delete("mcpConnected");
    next.delete("mcpError");
    next.delete("linkError");
    next.delete("linkReconnected");
    next.delete("cloudLink");
    next.delete("cloudLinkError");
    if (cloudReturn) next.delete("error");
    next.delete("githubApp");
    next.delete("githubAppLogin");
    next.delete("installationId");
    if (settings === "instance-github-app") {
      next.delete("created");
      next.delete("error");
    }
    if (settings === "account-email") next.delete("error");
    const qs = next.toString();
    // `/home`, not `/`. This reader is mounted on `/home` and only strips its
    // own params — it must land back where it already is. The origin root is
    // the PUBLIC page after `074bd696` (nginx serves the promo site there ahead
    // of this app), so replacing to `/` walked the user out of the app right
    // after an OAuth return.
    router.replace(qs ? `/home?${qs}` : "/home");
    // Boot-only: run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return connect ? (
    <GithubAppOrganizationPicker
      onClose={() => {
        setConnect(null);
      }}
      onSelect={(slug) => {
        openOrgSettings(slug, "integrations", { githubAppConnect: connect });
        setConnect(null);
      }}
    />
  ) : null;
}

function GithubAppOrganizationPicker({
  onClose,
  onSelect,
}: {
  onClose: () => void;
  onSelect: (slug: string) => void;
}) {
  const orgs = trpc.account.listMine.useQuery();
  const manageable = orgs.data?.filter((org) => org.role === "owner" || org.role === "admin");
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogTitle>Connect existing installation</DialogTitle>
        <DialogDescription>
          Installed on GitHub. Choose the unc organization to connect it to.
        </DialogDescription>
        {orgs.isLoading ? (
          <SettingsLoading />
        ) : orgs.error ? (
          <p role="alert">Could not load organizations. Try again.</p>
        ) : manageable?.length === 0 ? (
          <p role="alert">Only organization owners and admins can connect an installation.</p>
        ) : (
          manageable?.map((org) => (
            <button
              type="button"
              className="btn btn-ghost justify-start"
              key={org.id}
              onClick={() => {
                onSelect(org.slug);
              }}
            >
              {org.slug}
            </button>
          ))
        )}
      </DialogContent>
    </Dialog>
  );
}

/** OAuth failures cross a URL and must stay code-based. Never echo a provider
 * error or callback payload into a toast. */
export function mcpOAuthErrorMessage(code: string): string {
  switch (code) {
    case "access_denied":
    case "authorization_denied":
    case "authorization_failed":
      return "MCP authorization was cancelled.";
    case "missing_state":
    case "expired_state":
    case "invalid_state":
      return "The MCP authorization request expired. Start it again from organization settings.";
    case "integration_not_found":
    case "server_not_found":
      return "That MCP server is no longer available.";
    case "admin_required":
      return "Only an organization owner or admin can finish this MCP connection.";
    case "session_mismatch":
      return "This connection was started from a different session. Start the connection again.";
    case "discovery_failed":
      return "The MCP server's authorization metadata could not be reached. Try again.";
    case "missing_code":
    case "invalid_token_response":
    case "token_exchange_failed":
      return "The MCP server did not accept the authorization. Try connecting it again.";
    default:
      return "Could not connect the MCP server. Try again from organization settings.";
  }
}
