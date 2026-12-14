"use client";

import { useEffect } from "react";
import { trpc } from "@/components/providers";
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SettingsRow, SettingsSection } from "@/components/ui/settings";

export function CloudRuntimeStub({ accountId, orgSlug }: { accountId: string; orgSlug: string }) {
  const utils = trpc.useUtils();
  const billing = trpc.uncCloud.billing.useQuery(
    { accountId },
    {
      retry: false,
      refetchOnWindowFocus: false,
    },
  );
  const billingRequiresLink = billing.error?.data?.code === "PRECONDITION_FAILED";
  useEffect(() => {
    if (!billingRequiresLink) return;
    // Token refresh can mark the link as requiring reauthentication.
    void utils.uncCloud.status.invalidate({ accountId });
    void utils.linkedAccounts.list.invalidate();
  }, [accountId, billingRequiresLink, utils]);
  return (
    <SettingsSection data-testid="org-cloud-runtime-stub">
      <SettingsRow label="unc cloud organization">
        <span data-testid="org-cloud-runtime-org">{billing.data?.orgSlug ?? orgSlug}</span>
      </SettingsRow>
      <SettingsRow label="Billing">
        {billing.isError ? (
          <p role="alert" className="text-destructive">
            {billing.error.data?.code === "BAD_GATEWAY"
              ? "Couldn't reach unc cloud, try again"
              : billing.error.message}
          </p>
        ) : billing.data ? (
          <span data-testid="org-cloud-runtime-billing">
            {billing.data.canProvision ? "Ready to provision" : "Add balance on unc cloud"}
          </span>
        ) : (
          <span role="status">Checking billing…</span>
        )}
      </SettingsRow>
      <SettingsRow label="Size">
        <Select disabled>
          <SelectTrigger aria-label="Cloud runtime size" data-testid="org-cloud-runtime-size">
            <SelectValue placeholder="Select a size" />
          </SelectTrigger>
        </Select>
      </SettingsRow>
      <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
        <p className="shead-desc">Cloud runtimes are coming soon</p>
        <button className="btn" type="button" disabled data-testid="org-cloud-runtime-create">
          Create
        </button>
      </div>
    </SettingsSection>
  );
}
