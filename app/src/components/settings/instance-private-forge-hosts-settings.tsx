"use client";

import { useId, useState } from "react";
import { trpc } from "@/components/providers";
import { SettingsFormActions, SettingsLoading, SettingsSection } from "@/components/ui/settings";

function rulesFromText(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const separator = line.indexOf("=");
      return separator === -1
        ? { hostname: line, cidrs: [] }
        : {
            hostname: line.slice(0, separator).trim(),
            cidrs: line
              .slice(separator + 1)
              .split("|")
              .map((cidr) => cidr.trim()),
          };
    });
}

export function InstancePrivateForgeHostsSettings() {
  const utils = trpc.useUtils();
  const { data, isError } = trpc.instanceAdmin.privateForgeHosts.get.useQuery();
  const [draft, setDraft] = useState<string | null>(null);
  const inputId = useId();
  const helpId = useId();
  const save = trpc.instanceAdmin.privateForgeHosts.set.useMutation({
    onSuccess: (saved) => {
      utils.instanceAdmin.privateForgeHosts.get.setData(undefined, saved);
      setDraft(null);
    },
  });
  const savedText =
    data?.rules
      .map(({ hostname, cidrs }) => (cidrs.length ? `${hostname}=${cidrs.join("|")}` : hostname))
      .join("\n") ?? "";

  return (
    <SettingsSection
      title="Private GitLab hosts"
      description="Allow self-hosted GitLab sign-in and token requests to reach selected private networks."
    >
      {isError ? (
        <p role="alert" className="shead-desc">
          Could not load private GitLab host rules.
        </p>
      ) : !data ? (
        <SettingsLoading />
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending) save.mutate({ rules: rulesFromText(draft ?? savedText) });
          }}
          className="flex flex-col gap-2"
        >
          <label htmlFor={inputId} className="text-14 font-medium">
            Allowed hosts
          </label>
          <p id={helpId} className="shead-desc">
            Enter one exact lowercase hostname per line. To restrict its IP ranges, use{" "}
            <code>gitlab.example.com=10.0.0.0/8|fd00::/8</code>. Loopback and link-local addresses
            require an explicit CIDR. Save a blank list to deny all private hosts.
          </p>
          <textarea
            id={inputId}
            aria-describedby={helpId}
            spellCheck={false}
            className="field min-h-28 font-mono text-13"
            value={draft ?? savedText}
            disabled={save.isPending}
            onChange={(event) => {
              save.reset();
              setDraft(event.target.value);
            }}
          />
          {save.isError ? (
            <p role="alert" className="text-13 text-[var(--tone-error)]">
              {save.error.data?.code === "BAD_REQUEST"
                ? "Use unique, exact lowercase hostnames and valid CIDRs."
                : "Could not save private GitLab host rules."}
            </p>
          ) : null}
          <SettingsFormActions
            submitLabel="Save rules"
            cancelLabel="Reset edits"
            disabled={data.source === "stored" && (draft === null || draft === savedText)}
            pending={save.isPending}
            onCancel={() => {
              if (save.isPending) return;
              save.reset();
              setDraft(null);
            }}
          />
        </form>
      )}
    </SettingsSection>
  );
}
