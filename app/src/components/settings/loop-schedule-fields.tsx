"use client";

import { ControlHint } from "@/components/ui/control-hint";
import { useId, useState } from "react";
import { trpc } from "@/components/providers";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useNow } from "@/hooks/use-now";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { formatScheduleFireAt } from "@/lib/schedule-time";
import { scheduleDraft, withScheduleOverlap, type LoopEditorState } from "./loop-editor-model";
import { Input } from "@/components/ui/input";
import { SettingsRow } from "@/components/ui/settings";
import { type SetLoopState } from "./loop-editor-controls";

export function LoopScheduleFields({
  projectId,
  state,
  setState,
  disabled,
  error,
}: {
  projectId: string;
  state: LoopEditorState;
  setState: SetLoopState;
  disabled: boolean;
  error: string | null;
}) {
  const config = scheduleDraft(state);
  const cron = useDebouncedValue(config.cron, 250);
  const timezone = useDebouncedValue(config.timezone, 250);
  const from = useNow(30_000).toISOString();
  const zonesId = useId();
  const [zones] = useState(() => Intl.supportedValuesOf("timeZone"));
  const preview = trpc.loop.previewSchedule.useQuery({ projectId, cron, timezone, from });
  const current = cron === config.cron && timezone === config.timezone;
  const result = current ? preview.data : undefined;
  const cronError =
    (error?.startsWith("Cron:") ? error : null) ??
    (result?.ok === false ? result.errors.cron : null);
  const timezoneError =
    (error?.startsWith("Timezone:") ? error : null) ??
    (result?.ok === false ? result.errors.timezone : null);
  const overlapError = error && /overlap/i.test(error) ? error : null;
  function update(key: "cron" | "timezone", value: string) {
    setState((s) => ({ ...s, authorityConfig: { ...s.authorityConfig, [key]: value } }));
  }
  return (
    <div className="flex min-w-0 flex-col" data-testid="loop-schedule-fields">
      <SettingsRow
        label="Cron"
        htmlFor="loop-schedule-cron"
        description={
          result?.ok ? (
            <span className="break-words" data-testid="loop-schedule-summary">
              {result.summary} Daylight saving may shift a run.
            </span>
          ) : (
            "Five fields: minute, hour, day, month, weekday."
          )
        }
      >
        <div className="flex w-52 max-w-full flex-col gap-1">
          <Input
            id="loop-schedule-cron"
            className="font-mono"
            aria-label="Cron expression"
            aria-invalid={!!cronError}
            data-testid="loop-schedule-cron"
            maxLength={256}
            value={config.cron}
            disabled={disabled}
            onChange={(e) => {
              update("cron", e.target.value);
            }}
          />
          {cronError && (
            <p role="alert" className="text-xs text-destructive">
              {cronError}
            </p>
          )}
        </div>
      </SettingsRow>
      <SettingsRow
        label="Timezone"
        htmlFor="loop-schedule-timezone"
        description="Defaults to this browser's timezone."
      >
        <div className="flex w-52 max-w-full flex-col gap-1">
          <Input
            id="loop-schedule-timezone"
            aria-label="Schedule timezone"
            aria-invalid={!!timezoneError}
            data-testid="loop-schedule-timezone"
            maxLength={100}
            list={zonesId}
            value={config.timezone}
            disabled={disabled}
            onChange={(e) => {
              update("timezone", e.target.value);
            }}
          />
          <datalist id={zonesId}>
            {[...new Set(["UTC", ...zones])].map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
          {timezoneError && (
            <p role="alert" className="text-xs text-destructive">
              {timezoneError}
            </p>
          )}
        </div>
      </SettingsRow>
      <SettingsRow
        label="Prior run still open"
        description="Skip waits for it to close. Follow up delivers to it through the dedupe key and Repeats."
      >
        <ControlHint
          hint={overlapError}
          role="alert"
          focusLabel={disabled ? "Schedule overlap policy" : undefined}
          className="justify-end"
        >
          {(describedBy) => (
            <ToggleGroup
              aria-label="Schedule overlap policy"
              aria-invalid={!!overlapError}
              value={[config.overlapPolicy]}
              onValueChange={(values) => {
                const policy = values[0];
                if (policy === "parallel" || policy === "skip" || policy === "follow_up")
                  setState((s) => withScheduleOverlap(s, policy));
              }}
            >
              {(
                [
                  ["parallel", "Parallel"],
                  ["skip", "Skip"],
                  ["follow_up", "Follow up"],
                ] as const
              ).map(([policy, label]) => (
                <ToggleGroupItem
                  key={policy}
                  value={policy}
                  disabled={disabled}
                  // The options take focus, not the group.
                  aria-describedby={describedBy}
                  data-testid={`loop-schedule-overlap-${policy}`}
                >
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
        </ControlHint>
      </SettingsRow>
      <div
        aria-live="polite"
        className="space-y-1 py-2 text-13"
        data-testid="loop-schedule-preview"
      >
        {result?.ok ? (
          <>
            <p className="font-medium">Next 3 runs · {config.timezone}</p>
            <ol>
              {result.fireTimes.map((instant) => (
                <li key={instant.toISOString()}>
                  <time dateTime={instant.toISOString()}>
                    {formatScheduleFireAt(instant, config.timezone)}
                  </time>
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p className="text-xs text-t3">
            {preview.error
              ? "Could not load the next runs. Try again."
              : preview.isFetching || !current
                ? "Computing next runs…"
                : "Enter a valid cron and timezone to preview the next runs."}
          </p>
        )}
      </div>
      <p className="text-xs text-t3" data-testid="loop-schedule-edit-note">
        Saving schedule edits drops missed runs that have not been materialized. Misfires run once.
      </p>
    </div>
  );
}
