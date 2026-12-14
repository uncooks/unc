"use client";

import { useId, useState } from "react";
import { TRPCClientError } from "@trpc/client";
import { trpc } from "@/components/providers";
import { INLINE_SAVE_GUTTER, InlineSaveCheck } from "@/components/ui/inline-save-check";
import { SettingsLoading, SettingsSection } from "@/components/ui/settings";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { cn } from "@/lib/utils";
import type { AppRouter } from "@/server/trpc/router";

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
  const [failure, setFailure] = useState<{ text: string; message: string } | null>(null);
  const inputId = useId();
  const helpId = useId();
  const errorId = useId();
  const save = trpc.instanceAdmin.privateForgeHosts.set.useMutation();
  const submission = useEditorSubmission("private-forge-hosts");
  const pending = submission.asyncProps["data-async"] === "saving";
  const savedText =
    data?.rules
      .map(({ hostname, cidrs }) => (cidrs.length ? `${hostname}=${cidrs.join("|")}` : hostname))
      .join("\n") ?? "";
  const text = draft ?? savedText;
  const dirty = text !== savedText;
  const error = failure?.text === text ? failure.message : null;

  function submit(): void {
    if (!dirty || pending) return;
    const submitted = text;
    setFailure(null);
    submission.submit(async () => {
      try {
        const saved = await save.mutateAsync({ rules: rulesFromText(submitted) });
        utils.instanceAdmin.privateForgeHosts.get.setData(undefined, saved);
        setDraft((current) => (current === submitted ? null : current));
      } catch (cause) {
        setFailure({
          text: submitted,
          message:
            cause instanceof TRPCClientError &&
            (cause as TRPCClientError<AppRouter>).data?.code === "BAD_REQUEST"
              ? "Use unique, exact lowercase hostnames and valid CIDRs."
              : "Could not save private GitLab host rules.",
        });
        throw cause;
      }
    });
  }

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
        <div className="flex flex-col gap-2">
          <label htmlFor={inputId} className="text-14 font-medium">
            Allowed hosts
          </label>
          <p id={helpId} className="shead-desc">
            Enter one exact lowercase hostname per line. To restrict its IP ranges, use{" "}
            <code>gitlab.example.com=10.0.0.0/8|fd00::/8</code>. Loopback and link-local addresses
            require an explicit CIDR. Save a blank list to deny all private hosts.
          </p>
          <div className="relative">
            <textarea
              id={inputId}
              aria-describedby={error ? `${helpId} ${errorId}` : helpId}
              aria-invalid={error ? true : undefined}
              spellCheck={false}
              className={cn(
                "field block min-h-28 w-full font-mono text-13 aria-invalid:border-destructive",
                dirty && INLINE_SAVE_GUTTER,
              )}
              {...submission.asyncProps}
              value={text}
              onChange={(event) => {
                submission.changed();
                setFailure(null);
                setDraft(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  submit();
                } else if (event.key === "Escape" && dirty) {
                  event.preventDefault();
                  event.stopPropagation();
                  submission.changed();
                  setFailure(null);
                  setDraft(null);
                }
              }}
            />
            {dirty && (
              <InlineSaveCheck
                placement="end"
                data-testid="settings-private-forge-hosts-save"
                disabled={pending}
                onSave={submit}
              />
            )}
          </div>
          {error ? (
            <p id={errorId} role="alert" className="text-13 text-[var(--tone-error)]">
              {error}
            </p>
          ) : null}
        </div>
      )}
    </SettingsSection>
  );
}
