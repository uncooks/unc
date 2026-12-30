"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw, Unlink2, Link2 } from "lucide-react";

import { Fragment, useRef, useState, type ReactNode } from "react";
import { KeyRound } from "lucide-react";
import { UncCloudIcon } from "@/components/unc-cloud/unc-sign-in-button";
import { GithubIcon, GitlabIcon } from "@/components/icons/forge";
import { SettingsFormActions, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { linkedAccountSessionErrorMessage } from "@/lib/forge-auth-errors";
import { useEditorSubmission } from "@/hooks/use-editor-submission";

export interface LinkedAccountView {
  providerId: string;
  kind: "github" | "gitlab_com" | "gitlab_self_hosted";
  displayName: string;
  host: string | null;
  orgSlug: string | null;
  link: { forgeLogin: string | null; linkedAt: string } | null;
  configured: boolean;
  canLink: boolean;
  canUnlink: boolean;
  canReconnect: boolean;
}

function AccountIdentityRow({
  icon,
  label,
  description,
  action,
}: {
  icon: ReactNode;
  label: string;
  description: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-[var(--tint)]">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13">{label}</span>
        <span className="block text-12 text-[var(--t3)]">{description}</span>
      </span>
      {action}
    </div>
  );
}

export function LinkedAccountsView({
  accounts,
  cloudAccount,
  hasPassword,
  pendingProvider,
  onLink,
  onUnlink,
  onReconnect,
  onSetPassword,
  error,
  onRowRef,
}: {
  accounts: readonly LinkedAccountView[];
  cloudAccount?: { description: string; action: ReactNode };
  hasPassword: boolean;
  /** Provider id of a running link or unlink, or `reconnect:<id>` for a reconnect. */
  pendingProvider: string | null;
  onLink: (providerId: string) => void;
  onUnlink: (providerId: string) => void;
  onReconnect: (providerId: string) => void;
  onSetPassword: () => void;
  error?: { providerId: string; message: string } | null;
  onRowRef?: (providerId: string, row: HTMLDivElement | null) => void;
}) {
  function rowError(providerId: string) {
    return error?.providerId === providerId ? (
      <p
        role="alert"
        className="mt-1 pl-10 text-12 text-destructive wrap-anywhere"
        data-testid="linked-account-error"
      >
        {error.message}
      </p>
    ) : null;
  }
  return (
    <SettingsSection
      title="Linked accounts"
      description="Manage your connected accounts. GitHub and GitLab connections can also sign you in."
      data-testid="settings-linked-accounts"
    >
      <div className="mt-3 flex flex-col gap-1">
        {!hasPassword ? (
          <div className="py-2" data-testid="linked-account-password">
            <AccountIdentityRow
              icon={<KeyRound className="size-4 text-[var(--t3)]" />}
              label="Password"
              description="Not set"
              action={
                <button
                  type="button"
                  className="btn btn-ghost shrink-0"
                  onClick={onSetPassword}
                  data-testid="linked-accounts-set-password"
                >
                  Set password
                </button>
              }
            />
          </div>
        ) : null}
        {accounts.map((account) => {
          const metadata = [
            account.link
              ? account.link.forgeLogin
                ? `@${account.link.forgeLogin}`
                : "Linked"
              : "Not linked",
            account.link && account.kind === "gitlab_self_hosted" ? "self-hosted GitLab" : null,
            account.orgSlug,
            account.link && !account.configured ? "Provider removed" : null,
          ].filter((item): item is string => item !== null);
          return (
            <div
              key={account.providerId}
              ref={(row) => {
                onRowRef?.(account.providerId, row);
              }}
              className="py-2"
              data-testid={`linked-account-${account.providerId}`}
            >
              <AccountIdentityRow
                icon={
                  account.kind === "github" ? (
                    <GithubIcon className={`size-4 ${account.link ? "" : "text-[var(--t3)]"}`} />
                  ) : (
                    <GitlabIcon
                      className={`size-5 ${account.link ? "" : "grayscale opacity-40"}`}
                    />
                  )
                }
                label={account.displayName}
                description={
                  <span className="flex flex-wrap items-center gap-x-1">
                    {metadata.map((item, index) => (
                      <Fragment key={`${String(index)}:${item}`}>
                        {index > 0 ? <span aria-hidden="true">·</span> : null}
                        <span>{item}</span>
                      </Fragment>
                    ))}
                  </span>
                }
                action={
                  account.link ? (
                    <span className="flex shrink-0 gap-2">
                      {account.canReconnect ? (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={pendingProvider !== null}
                          onClick={() => {
                            onReconnect(account.providerId);
                          }}
                          data-testid={`linked-account-reconnect-${account.providerId}`}
                        >
                          <PendingIcon
                            pending={pendingProvider === `reconnect:${account.providerId}`}
                            icon={RefreshCw}
                            className="size-3"
                          />
                          Reconnect
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-danger"
                        disabled={!account.canUnlink || pendingProvider !== null}
                        onClick={() => {
                          onUnlink(account.providerId);
                        }}
                        data-testid={`linked-account-unlink-${account.providerId}`}
                      >
                        <PendingIcon
                          pending={pendingProvider === account.providerId}
                          icon={Unlink2}
                          className="size-3"
                        />
                        Unlink
                      </button>
                    </span>
                  ) : account.canLink ? (
                    <button
                      type="button"
                      className="btn btn-ghost shrink-0"
                      disabled={pendingProvider !== null}
                      onClick={() => {
                        onLink(account.providerId);
                      }}
                      data-testid={`linked-account-link-${account.providerId}`}
                    >
                      <PendingIcon
                        pending={pendingProvider === account.providerId}
                        icon={Link2}
                        className="size-3"
                      />
                      Link
                    </button>
                  ) : null
                }
              />
              {rowError(account.providerId)}
              {account.link && !account.canUnlink ? (
                <p className="mt-1 pl-10 text-12 text-amber-600 dark:text-amber-400">
                  This is your only way to sign in. Link another account or{" "}
                  <button
                    type="button"
                    className="underline underline-offset-2"
                    onClick={onSetPassword}
                  >
                    set a password
                  </button>
                  .
                </p>
              ) : null}
            </div>
          );
        })}
        {cloudAccount && (
          <div
            className="py-2"
            ref={(row) => {
              onRowRef?.("unc_cloud", row);
            }}
            data-testid="linked-account-unc_cloud"
          >
            <AccountIdentityRow
              icon={<UncCloudIcon className="text-t3" />}
              label="unc cloud"
              description={cloudAccount.description}
              action={cloudAccount.action}
            />
            {rowError("unc_cloud")}
          </div>
        )}
      </div>
    </SettingsSection>
  );
}

export function SetPasswordView({
  email,
  pending,
  onSubmit,
  onCancel,
}: {
  email: string;
  pending: boolean;
  onSubmit: (password: string, matches: () => boolean) => Promise<void>;
  onCancel: () => void;
}) {
  const passwordRef = useRef<HTMLInputElement>(null);
  const confirmationRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const submission = useEditorSubmission("linked-account-password");
  const saving = submission.asyncProps["data-async"] === "saving";
  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-set-password-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || saving || saved) return;
        const password = passwordRef.current?.value ?? "";
        if (password !== confirmationRef.current?.value) {
          setError("Passwords do not match.");
          return;
        }
        if (password.length < 12) {
          setError("Use at least 12 characters.");
          return;
        }
        setError(null);
        submission.submit(async () => {
          try {
            await onSubmit(password, submission.matches);
            setSaved(true);
          } catch (failure) {
            const message = failure instanceof Error ? failure.message : "";
            setError(
              message === "password_already_set"
                ? "A password is already set. Change it from Profile."
                : (linkedAccountSessionErrorMessage(message) ??
                    "The password could not be saved. Try again."),
            );
            throw failure;
          }
        });
      }}
    >
      <SettingsSection
        title="Password"
        description={`Sign in with ${email} and this password as well as with linked accounts.`}
      >
        <SettingsRow
          label="New password"
          description="At least 12 characters."
          htmlFor="linked-new-password"
        >
          <input
            id="linked-new-password"
            ref={passwordRef}
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
            className="field w-full sm:w-80"
            {...submission.asyncProps}
            onChange={submission.changed}
          />
        </SettingsRow>
        <SettingsRow label="Confirm password" htmlFor="linked-confirm-password">
          <input
            id="linked-confirm-password"
            ref={confirmationRef}
            type="password"
            autoComplete="new-password"
            minLength={12}
            required
            className="field w-full sm:w-80"
            {...submission.asyncProps}
            onChange={submission.changed}
          />
        </SettingsRow>
      </SettingsSection>
      {error ? (
        <p role="alert" className="mt-3 text-12 text-destructive">
          {error}
        </p>
      ) : null}
      {saved && (
        <p role="status">Password set. Use Change password from Profile for another change.</p>
      )}
      <SettingsFormActions
        submitLabel="Set password"
        submitTestId="linked-password-submit"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        pending={pending || saving}
        disabled={saved}
      />
      <p className="mt-5 text-12 text-[var(--t3)]">
        After saving, you can unlink any linked account.
      </p>
    </form>
  );
}
