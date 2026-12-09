"use client";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";

import { trpc } from "@/components/providers";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { Switch } from "@/components/ui/switch";

const TELEMETRY_DOCS = "https://unc.sh/docs/reference/telemetry.html";

export function InstanceTelemetrySettings() {
  const utils = trpc.useUtils();
  const { data, isError } = trpc.instanceAdmin.telemetry.get.useQuery();
  const mutation = trpc.instanceAdmin.telemetry.setEnabled.useMutation();
  const source = useSettingSource(
    getQueryKey(trpc.instanceAdmin.telemetry.get, undefined, "query"),
    () => utils.instanceAdmin.telemetry.get.getData()?.enabled,
  );
  const setting = useAsyncControl({
    key: "instance-telemetry",
    value: data?.enabled ?? false,
    ...source,
    commit: (enabled) => mutation.mutateAsync({ enabled }),
    errorMessage: "Could not save telemetry settings.",
  });
  const lastSent = data?.lastSentAt
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(data.lastSentAt),
      )
    : "Never";

  return (
    <SettingsSection
      title="Telemetry"
      description="Manage anonymous usage reporting for this instance."
    >
      {isError ? (
        <p role="alert" className="shead-desc">
          Could not load telemetry settings.
        </p>
      ) : !data ? (
        <SettingsLoading />
      ) : (
        <>
          <SettingsRow
            label="Send anonymous telemetry"
            description={
              data.envDisabledReason
                ? `Disabled by environment (${data.envDisabledReason})`
                : "Sends at most one heartbeat per day."
            }
          >
            <Switch
              aria-label="Send anonymous telemetry"
              checked={data.envDisabledReason === null && setting.value}
              {...setting.asyncProps}
              disabled={data.envDisabledReason !== null}
              onCheckedChange={(enabled) => {
                void setting.set(enabled);
              }}
            />
          </SettingsRow>
          <p className="shead-desc">Last sent: {lastSent}</p>
        </>
      )}
      <p className="shead-desc mt-2">
        Learn more in the{" "}
        <a
          href={TELEMETRY_DOCS}
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2"
        >
          telemetry documentation
        </a>
        .
      </p>
    </SettingsSection>
  );
}
