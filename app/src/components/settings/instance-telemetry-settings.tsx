"use client";

import { trpc } from "@/components/providers";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";

const TELEMETRY_DOCS = "https://unc.sh/docs/reference/telemetry.html";

export function InstanceTelemetrySettings() {
  const { data, isError } = trpc.instanceAdmin.telemetry.get.useQuery();
  const lastSent = data?.lastSentAt
    ? new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(
        new Date(data.lastSentAt),
      )
    : "Never";

  return (
    <SettingsSection
      title="Telemetry"
      description="Anonymous usage reporting is configured through the environment."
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
            label="Anonymous telemetry"
            description={data.envDisabledReason ?? "Sends at most one heartbeat per day."}
          >
            <span className="text-14 text-t1">{data.enabled ? "On" : "Off"}</span>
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
