"use client";

import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { PendingIcon } from "@/components/ui/pending-icon";
import { SettingsRow, SettingsSection } from "@/components/ui/settings";
import { UncCloudIcon } from "@/components/unc-cloud/unc-sign-in-button";

const features = [
  { key: "account", label: "Account linking" },
  { key: "runtimes", label: "Cloud runtimes" },
  { key: "uncover", label: "Uncover" },
] as const;

export function InstanceUncCloudSettings() {
  const [confirm, setConfirm] = useState(false);
  const utils = trpc.useUtils();
  const status = trpc.uncCloud.admin.status.useQuery(undefined, {
    refetchInterval: (query) => (query.state.status === "success" ? 10_000 : false),
    retry: false,
  });
  const refresh = trpc.uncCloud.admin.refreshCapabilities.useMutation();
  const register = trpc.uncCloud.admin.reregister.useMutation();

  if (status.isPending || status.error?.data?.code === "NOT_FOUND") return null;
  const data = status.data;
  const busy = register.isPending || refresh.isPending;

  async function refreshCapabilities() {
    try {
      const result = await refresh.mutateAsync();
      toast.success(
        result.scheduled
          ? "Capabilities refresh scheduled"
          : "A refresh is already scheduled or ran recently",
      );
      await utils.uncCloud.admin.status.invalidate();
    } catch {
      toast.error("Couldn't refresh unc cloud capabilities");
    }
  }

  async function reregister() {
    try {
      const result = await register.mutateAsync();
      setConfirm(false);
      await Promise.all([
        utils.uncCloud.admin.status.invalidate(),
        utils.uncCloud.status.invalidate(),
        utils.uncCloud.billing.invalidate(),
        utils.linkedAccounts.list.invalidate(),
        utils.uncover.links.invalidate(),
      ]);
      switch (result.state) {
        case "active":
          toast.success("unc cloud registration active");
          break;
        case "registration_failed":
          toast.error("Couldn't reach unc cloud. Try Re-register again.");
          break;
        case "registration_pending":
          toast.info("unc cloud registration not finished, retrying");
          break;
        case "registration_invalid":
          toast.error("This instance's unc cloud registration is no longer valid");
          break;
        case "access":
          toast.error("Turned off on this instance (UNC_CLOUD_ACCESS)");
          break;
        case "public_url":
          toast.error("Needs a public https UNC_PUBLIC_URL");
          break;
      }
    } catch {
      toast.error("Couldn't re-register with unc cloud");
    }
  }

  return (
    <SettingsSection
      title="unc cloud"
      description="Manage this instance’s unc cloud registration and capabilities."
      data-testid="settings-instance-unc-cloud"
    >
      {status.isError ? (
        <p role="alert" className="shead-desc">
          Could not load unc cloud settings.
        </p>
      ) : data ? (
        <>
          <SettingsRow
            label="Registration"
            description={
              data.invalidReason
                ? "This instance's unc cloud registration is no longer valid"
                : data.registrationState === "active"
                  ? "Active"
                  : data.registrationState === "pending"
                    ? "unc cloud registration not finished, retrying"
                    : "Not registered"
            }
          >
            {data.registrationState && (
              <button
                type="button"
                className={data.invalidReason ? "btn btn-primary" : "btn btn-ghost"}
                disabled={busy || !data.canReregister}
                data-testid="instance-unc-cloud-reregister"
                onClick={() => {
                  setConfirm(true);
                }}
              >
                <UncCloudIcon />
                Re-register
              </button>
            )}
          </SettingsRow>
          <SettingsRow
            label="Capabilities"
            description={
              data.capabilitiesFetchedAt
                ? `Last fetched: ${new Intl.DateTimeFormat(undefined, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }).format(new Date(data.capabilitiesFetchedAt))}`
                : "Not fetched"
            }
          >
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy || !data.canRefresh}
              data-testid="instance-unc-cloud-refresh"
              onClick={() => {
                void refreshCapabilities();
              }}
            >
              <PendingIcon pending={refresh.isPending} icon={RefreshCw} className="size-3.5" />
              Refresh
            </button>
          </SettingsRow>
          {data.features && (
            <dl className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-12 text-t3">
              {features.map(({ key, label }) => (
                <div className="flex gap-1" key={key}>
                  <dt>{label}:</dt>
                  <dd>{data.features?.[key] ? "On" : "Off"}</dd>
                </div>
              ))}
            </dl>
          )}
        </>
      ) : null}
      <AlertDialog
        open={confirm}
        onOpenChange={(open) => {
          if (!register.isPending) setConfirm(open);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Re-register this instance?</AlertDialogTitle>
            <AlertDialogDescription>
              Every user&apos;s unc cloud link will be removed. Users will need to link their
              accounts again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={register.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={register.isPending}
              data-testid="instance-unc-cloud-reregister-confirm"
              onClick={() => {
                void reregister();
              }}
            >
              <PendingIcon pending={register.isPending} icon={RefreshCw} className="size-3.5" />
              Re-register
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
