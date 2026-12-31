"use client";

import { getTenantHostBridge } from "@/lib/tenant-host-bridge";
import { tenantAuthReturnUrl } from "@/lib/tenant-auth-urls";
import { Unlink2 } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { browserServerReachability, isServerUnavailableResponse } from "@/lib/server-reachability";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorDetail } from "@/lib/error-text";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import { authClient } from "@/lib/auth-client";
import { linkedAccountErrorMessage } from "@/lib/forge-auth-errors";
import { trpc } from "@/components/providers";
import { SettingsEmpty, SettingsLoading } from "@/components/ui/settings";
import { useSettingsSubview } from "./settings-modal-shell";
import { LinkedAccountsView, SetPasswordView } from "./linked-accounts-view";

/**
 * Starts the OAuth link or reconnect. Better Auth replaces that row's
 * tokens when the same forge identity returns; a different identity fails on
 * the per-user provider index and lands on `errorCallbackURL`, link unchanged.
 * Resolves null once the redirect starts, or the reason it could not start.
 */
export async function reconnectForgeLink(
  providerId: string,
  urls: { callbackURL: string; errorCallbackURL: string },
): Promise<{ transport: boolean; message: string } | null> {
  const observed = { transport: false, responded: false };
  const reporter = browserServerReachability();
  try {
    const tenant = getTenantHostBridge();
    const origin = window.location.origin;
    const result = await authClient.linkSocial({
      provider: providerId,
      callbackURL: tenantAuthReturnUrl(urls.callbackURL, tenant, origin),
      errorCallbackURL: tenantAuthReturnUrl(urls.errorCallbackURL, tenant, origin),
      fetchOptions: {
        onResponse: ({ response }) => {
          observed.responded = true;
          observed.transport = isServerUnavailableResponse(response);
          reporter?.observeResponse(response);
        },
      },
    });
    return result.error
      ? { transport: observed.transport, message: linkStartFailure(result.error) }
      : null;
  } catch (error) {
    if (!observed.responded) {
      observed.transport = true;
      reporter?.observeNetworkFailure(error instanceof Error ? error : null);
    }
    return { transport: observed.transport, message: errorDetail(error) };
  }
}

/** Better Auth's refusal: its message when it sent one, else the HTTP status. */
function linkStartFailure(error: { message?: string; status: number }): string {
  return error.message ?? `HTTP ${String(error.status)}`;
}

function SetPasswordSubview({ email, onDone }: { email: string; onDone: () => void }) {
  const utils = trpc.useUtils();
  const mutation = trpc.linkedAccounts.setPassword.useMutation();
  return (
    <SetPasswordView
      email={email}
      pending={mutation.isPending}
      onCancel={onDone}
      onSubmit={async (newPassword, matches) => {
        await mutation.mutateAsync({ newPassword });
        await utils.linkedAccounts.list.invalidate();
        toast.success("Password set");
        if (matches()) onDone();
      }}
    />
  );
}

export function LinkedAccountsSettings({ email }: { email: string }) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const list = trpc.linkedAccounts.list.useQuery();
  const unlink = trpc.linkedAccounts.unlink.useMutation();
  const [pendingProvider, setPendingProvider] = useState<string | null>(null);
  const [error, setError] = useState<{ providerId: string; message: string } | null>(null);
  const accountRows = useRef(new Map<string, HTMLDivElement>());
  function reportFailure(providerId: string, message: string) {
    if (actionSurfaceIsVisible(accountRows.current.get(providerId))) {
      setError({ providerId, message });
    } else toast.error(message);
  }
  const cloudUnlink = trpc.uncCloud.unlink.useMutation({
    onError(failure) {
      reportFailure(
        "unc_cloud",
        failure.data?.code === "BAD_GATEWAY"
          ? "Couldn't reach unc cloud, try again"
          : "Couldn't unlink unc cloud",
      );
    },
  });
  if (list.isLoading) return <SettingsLoading />;
  if (!list.data)
    return (
      <SettingsEmpty
        title="Linked accounts unavailable"
        description="Your linked accounts could not be loaded. Try again."
      />
    );
  const cloud = list.data.uncCloud;
  const accountLinkVisible = cloud.visibility.state !== "hidden";
  const cloudVisible = cloud.link !== null || accountLinkVisible;
  if (list.data.rows.length === 0 && list.data.hasPassword && !cloudVisible) return null;
  const cloudAccount = cloudVisible
    ? {
        description: cloud.link?.orgSlug ?? "Not linked",
        action: (
          <div className="flex shrink-0 items-start gap-2">
            {accountLinkVisible && (!cloud.link || cloud.link.reauthRequired) && (
              <UncSignInButton
                reason="account"
                visibility={cloud.visibility}
                label={cloud.link ? "Reconnect" : "Link"}
                returnTo={{ kind: "profile" }}
                data-testid={
                  cloud.link
                    ? "linked-account-reconnect-unc_cloud"
                    : "linked-account-link-unc_cloud"
                }
                disabled={pendingProvider !== null}
                onPendingChange={(pending) => {
                  setPendingProvider(pending ? "unc_cloud:link" : null);
                }}
              />
            )}
            {cloud.link && (
              <button
                type="button"
                className="btn btn-danger"
                data-testid="linked-account-unlink-unc_cloud"
                disabled={pendingProvider !== null}
                onClick={() => {
                  setError(null);
                  setPendingProvider("unc_cloud:unlink");
                  void cloudUnlink
                    .mutateAsync()
                    .then(
                      async () => {
                        await Promise.all([
                          utils.linkedAccounts.list.invalidate(),
                          utils.uncCloud.status.invalidate(),
                          utils.uncCloud.billing.invalidate(),
                          // Open sidebars read uncover only while the link holds.
                          utils.uncover.links.invalidate(),
                        ]);
                        toast.success("Account unlinked");
                      },
                      () => undefined,
                    )
                    .finally(() => {
                      setPendingProvider(null);
                    });
                }}
              >
                <PendingIcon pending={cloudUnlink.isPending} icon={Unlink2} className="size-3" />
                Unlink
              </button>
            )}
          </div>
        ),
      }
    : undefined;
  const setPassword = (): void => {
    subview?.open({
      title: "Set a password",
      content: (
        <SetPasswordSubview
          email={email}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
  };
  return (
    <LinkedAccountsView
      accounts={list.data.rows}
      cloudAccount={cloudAccount}
      hasPassword={list.data.hasPassword}
      pendingProvider={pendingProvider}
      error={error}
      onRowRef={(providerId, row) => {
        if (row) accountRows.current.set(providerId, row);
        else accountRows.current.delete(providerId);
      }}
      onSetPassword={setPassword}
      onLink={(providerId) => {
        setError(null);
        setPendingProvider(providerId);
        void reconnectForgeLink(providerId, {
          callbackURL: "/home?settings=account-linked-accounts",
          errorCallbackURL: "/home?settings=account-linked-accounts&linkError=1",
        }).then((failure) => {
          if (failure === null) return;
          reportFailure(
            providerId,
            `${providerId} linking could not be started: ${failure.message}`,
          );
          setPendingProvider(null);
        });
      }}
      onReconnect={(providerId) => {
        setError(null);
        setPendingProvider(`reconnect:${providerId}`);
        void reconnectForgeLink(providerId, {
          callbackURL: "/home?settings=account-linked-accounts&linkReconnected=1",
          errorCallbackURL: "/home?settings=account-linked-accounts&linkError=1",
        }).then((failure) => {
          if (failure === null) return;
          reportFailure(providerId, `${providerId} could not be reconnected: ${failure.message}`);
          setPendingProvider(null);
        });
      }}
      onUnlink={(providerId) => {
        setError(null);
        setPendingProvider(providerId);
        void unlink
          .mutateAsync({ providerId })
          .then(
            async () => {
              await utils.linkedAccounts.list.invalidate();
              toast.success("Account unlinked");
            },
            (failure: Error) => {
              reportFailure(providerId, linkedAccountErrorMessage(failure.message, providerId));
            },
          )
          .finally(() => {
            setPendingProvider(null);
          });
      }}
    />
  );
}
