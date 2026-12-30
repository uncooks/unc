"use client";

import { useEffect, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { GitlabIcon } from "@/components/icons/forge";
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
import { InlineEdit } from "@/components/ui/inline-edit";
import { Input } from "@/components/ui/input";
import { SettingsFormActions, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { Spinner } from "@/components/ui/spinner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorText } from "@/lib/error-text";
import type { GitlabInstanceIntegrationView } from "./integration-settings-views";

const URL_ERROR_CODES = new Set([
  "private_host_not_allowed",
  "invalid_gitlab_host",
  "gitlab_host_unreachable",
  "host_exists",
]);

export function gitlabInstanceErrorMessage(code: string): string {
  switch (code) {
    case "private_host_not_allowed":
      return "This host resolves to a private address. Ask your unc instance admin to add it under Profile settings → Private GitLab hosts.";
    case "invalid_gitlab_host":
      return "Enter an HTTPS GitLab URL without a path, query or username.";
    case "gitlab_host_unreachable":
      return "This GitLab host could not be resolved. Check the URL and try again.";
    case "host_exists":
      return "This organization already has a GitLab instance with that URL.";
    case "invalid_reservation":
      return "This form expired. Go back and open Add GitLab instance again.";
    default:
      return "The GitLab instance could not be added. Review the fields and try again.";
  }
}

async function copyRedirectUri(uri: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(uri);
    toast.success("Redirect URI copied");
  } catch {
    toast.error("Could not copy the redirect URI");
  }
}

export function GitlabInstanceSubview({
  accountId,
  onDone,
}: {
  accountId: string;
  onDone: () => void;
}) {
  const utils = trpc.useUtils();
  const {
    mutate: reserve,
    data: reservation,
    isPending: reserving,
    error: reservationError,
  } = trpc.accountGitlabInstance.prepare.useMutation();
  const create = trpc.accountGitlabInstance.create.useMutation();
  const submission = useEditorSubmission(`gitlab-instance:${accountId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const [consumedId, setConsumedId] = useState<string>();
  const ready = reservation && reservation.id !== consumedId && !reserving;
  const [hostUrl, setHostUrl] = useState("");
  const [applicationId, setApplicationId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const urlGeneration = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  useEffect(() => {
    reserve({ accountId });
  }, [accountId, reserve]);

  return (
    <form
      className="settings-col flex flex-col"
      ref={formRef}
      data-testid="settings-gitlab-instance-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || pending || !hostUrl.trim() || !applicationId.trim() || !clientSecret) return;
        setError(null);
        setUrlError(null);
        const submittedUrl = urlGeneration.current;
        const submittedForm = formRef.current;
        submission.submit(async () => {
          try {
            await create.mutateAsync({
              accountId,
              id: reservation.id,
              hostUrl,
              applicationId,
              clientSecret,
            });
            setConsumedId(reservation.id);
            await utils.directory.listAccountIntegrations.invalidate({ accountId });
            toast.success("GitLab instance added");
            if (submission.matches()) {
              setClientSecret("");
              onDone();
            } else {
              reserve({ accountId });
            }
          } catch (failure) {
            const code = errorText(failure, "gitlab_instance_create_failed");
            const fieldRefusal = URL_ERROR_CODES.has(code);
            if (!fieldRefusal || urlGeneration.current === submittedUrl) {
              const message = gitlabInstanceErrorMessage(code);
              if (!actionSurfaceIsVisible(submittedForm)) {
                toast.error(message);
              } else if (fieldRefusal) {
                setUrlError(message);
              } else {
                setError(message);
              }
            }
            throw failure;
          }
        });
      }}
    >
      <SettingsSection
        title="Instance"
        description="Register an OAuth application on the instance with this redirect URI and scopes."
      >
        <SettingsRow
          label="Redirect URI"
          htmlFor="gitlab-instance-redirect-uri"
          description={
            <>
              Scopes: <code>openid, email, read_user, write_repository</code>.
            </>
          }
        >
          {ready ? (
            <div className="flex min-w-0 flex-1 items-center gap-2 sm:max-w-[60%]">
              <Input
                id="gitlab-instance-redirect-uri"
                className="min-w-0 flex-1 font-mono text-13"
                readOnly
                value={reservation.redirectUri}
                data-testid="gitlab-instance-redirect-uri"
              />
              <button
                type="button"
                className="btn btn-ghost"
                data-testid="gitlab-instance-redirect-copy"
                onClick={() => {
                  void copyRedirectUri(reservation.redirectUri);
                }}
              >
                <Copy width={14} height={14} aria-hidden />
                <span aria-hidden>Copy</span>
                <span className="sr-only">Copy redirect URI</span>
              </button>
            </div>
          ) : (
            <span className="flex items-center gap-2 text-12 text-[var(--t3)]">
              {reserving ? (
                <>
                  <Spinner className="size-3" />
                  Preparing redirect URI…
                </>
              ) : (
                "Redirect URI unavailable."
              )}
            </span>
          )}
        </SettingsRow>
        {reservationError ? (
          <p role="alert" className="text-12 text-destructive">
            The redirect URI could not be prepared.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => {
                reserve({ accountId });
              }}
            >
              Try again
            </button>
            .
          </p>
        ) : null}
        <SettingsRow label="GitLab URL" htmlFor="gitlab-instance-url">
          <InlineEdit
            id="gitlab-instance-url"
            value={hostUrl}
            onChange={(value) => {
              submission.changed();
              urlGeneration.current += 1;
              setHostUrl(value);
              setUrlError(null);
            }}
            placeholder="https://git.acme.internal"
            ariaLabel="GitLab URL"
            error={urlError}
            {...submission.asyncProps}
          />
        </SettingsRow>
        <SettingsRow label="Application ID" htmlFor="gitlab-instance-application-id">
          <InlineEdit
            id="gitlab-instance-application-id"
            value={applicationId}
            onChange={(value) => {
              submission.changed();
              setApplicationId(value);
            }}
            placeholder="OAuth application ID"
            {...submission.asyncProps}
          />
        </SettingsRow>
        <SettingsRow
          label="Secret"
          description="Write-only. Shown as its last four characters after saving."
          htmlFor="gitlab-instance-secret"
        >
          <InlineEdit
            id="gitlab-instance-secret"
            value={clientSecret}
            onChange={(value) => {
              submission.changed();
              setClientSecret(value);
            }}
            type="password"
            placeholder="OAuth application secret"
            {...submission.asyncProps}
          />
        </SettingsRow>
      </SettingsSection>
      {error ? (
        <p role="alert" className="mt-3 text-12 text-destructive">
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Add GitLab instance"
        submitTestId="settings-gitlab-instance-submit"
        onCancel={() => {
          submission.changed();
          onDone();
        }}
        pending={pending}
        disabled={!ready || !hostUrl.trim() || !applicationId.trim() || !clientSecret}
      />
    </form>
  );
}

export function GitlabInstanceDetailView({
  integration,
  pending,
  onRemove,
}: {
  integration: GitlabInstanceIntegrationView;
  pending: boolean;
  onRemove: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="settings-col flex flex-col gap-6" data-testid="settings-gitlab-instance-detail">
      <SettingsSection
        title={
          <span className="flex items-center gap-2">
            <GitlabIcon className="size-5" />
            GitLab instance
          </span>
        }
        description="Members link their own GitLab accounts to sign in to unc."
      >
        <SettingsRow label="GitLab URL">
          <span className="text-13">https://{integration.host}</span>
        </SettingsRow>
        <SettingsRow label="Application ID">
          <span className="mono text-12 break-all">{integration.applicationId}</span>
        </SettingsRow>
        <SettingsRow label="Secret">
          <span className="mono text-12">••••{integration.secretLast4 ?? ""}</span>
        </SettingsRow>
        <SettingsRow label="Health">
          <span className="chip active">Configured</span>
        </SettingsRow>
        <SettingsRow label="Project access">
          <span className="chip inactive pill">Sign-in only</span>
        </SettingsRow>
      </SettingsSection>
      {!integration.readOnly ? (
        <div className="flex justify-end">
          <button
            className="btn btn-danger"
            type="button"
            disabled={pending}
            data-testid="settings-gitlab-instance-remove"
            onClick={() => {
              setConfirm(true);
            }}
          >
            Remove
          </button>
        </div>
      ) : (
        <p className="text-12 text-[var(--t3)]">Operator-managed · read-only</p>
      )}
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove GitLab instance?</AlertDialogTitle>
            <AlertDialogDescription>
              All linked accounts for {integration.host} will be deleted. Members will no longer be
              able to sign in through this instance.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                void onRemove().then(
                  () => {
                    setConfirm(false);
                  },
                  () => {
                    toast.error("The GitLab instance could not be removed. Try again.");
                  },
                );
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
