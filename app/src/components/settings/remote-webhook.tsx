"use client";
import { RefreshCw, Webhook } from "lucide-react";
import { trpc } from "@/components/providers";
import { SettingsRow, SettingsLoading } from "@/components/ui/settings";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useMissingProcedureRecheck } from "@/hooks/use-remote-surfaces";
import {
  sameSnapshot,
  useLifecycleAction,
  useLifecycleReads,
  type Attachment,
} from "@/hooks/use-remote-lifecycle";

const outcomes = {
  registered: "",
  app_delivery: "Check GitHub App delivery below.",
  pending: "Hook setup pending. Check again before retrying.",
  failed: "Could not confirm hook setup. The hook is not enabled.",
  bot_denied: "Restore Maintainer access for the GitLab bot and refresh Integrations.",
  runtime_required: "Connect a runtime that can reach this repository.",
  no_public_origin: "Ask the instance administrator to set the public URL.",
};
const failures = {
  token_invalid: "Renew the original token in Integrations.",
  token_permission: "Restore webhook permissions in Integrations.",
  repo_not_found: "Verify repository access in Integrations.",
  provider_rejected: "Check the repository’s webhooks with the provider.",
  rate_limited: "Provider rate limit reached. Try later.",
  token_missing: "Check repository coverage in Integrations.",
  bot_denied: outcomes.bot_denied,
  connection_problem: "Check the repository connection in Integrations.",
  runtime_unavailable: outcomes.runtime_required,
  public_origin: outcomes.no_public_origin,
  unknown: "Setup failed. Check access before retrying.",
};
export function RemoteWebhook({ target }: { target: Attachment }) {
  const utils = trpc.useUtils();
  const client = utils.client.projectRemotes;
  const query = trpc.projectRemotes.hookStatus.useQuery(target, {
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  useMissingProcedureRecheck(query.error);
  const { hook } = useLifecycleReads(target);
  const action = useLifecycleAction("hooks", async () => {
    try {
      await hook();
    } finally {
      await utils.projectRemotes.get.invalidate({ projectId: target.projectId });
    }
  });
  const status = query.data;
  const check = (
    <button
      type="button"
      className="btn btn-ghost"
      disabled={action.pending}
      onClick={() => {
        void action.run();
      }}
    >
      Check again
    </button>
  );
  if (action.stale) return <p role="alert">Repository setup changed. Reopen settings.</p>;
  const unverified = !!(action.failed || query.error);
  if (unverified) return <div role="alert">Couldn’t verify webhook settings. {check}</div>;
  if (!status || !query.isFetchedAfterMount) return <SettingsLoading />;
  const input = { ...target, version: status.version };
  const verify = async () => {
    const fresh = await hook();
    if (!fresh.canManage || fresh.version !== input.version) return false;
    return sameSnapshot(status, fresh);
  };
  const app = status.source === "github_app";
  const pending = status.registrationPending;
  const canRegister = !pending && !app && status.canRegister;
  const content = (
    <>
      {action.message ? (
        <p role="status" className="text-13 text-t2">
          {action.message}
        </p>
      ) : null}
    </>
  );
  return (
    <>
      <SettingsRow
        label="Webhook"
        className="max-sm:flex-col max-sm:items-stretch"
        description={
          <>
            {app
              ? "Delivered by GitHub App"
              : status.isSet
                ? "Registered · " +
                  (status.registrarKind === "gitlab_bot"
                    ? "GitLab bot"
                    : status.registrarKind === "git_pat"
                      ? "PAT"
                      : "Direct hook")
                : "Not registered"}
            {!app && status.authentication
              ? status.authentication === "signed"
                ? " · Signed"
                : " · Secret token"
              : null}
            {status.replacementPending ? (
              <span className="block">
                Replacement pending. The existing hook may still be active.
              </span>
            ) : null}
            {status.registrationFailed ? (
              <span className="block" role="status">
                {outcomes.failed}
              </span>
            ) : pending ? (
              <span className="block" role="status">
                Registration pending. Check again for the outcome.
              </span>
            ) : null}
            {status.failure ? <span className="block">{failures[status.failure]}</span> : null}
            {!status.canManage && !app ? (
              <span className="block">Ask an organization admin to manage this webhook.</span>
            ) : null}
            {canRegister && status.isSet ? (
              <span className="block">Re-register may keep the existing hook.</span>
            ) : null}
            {status.canManage && !canRegister && !app && !pending && !status.registrationFailed ? (
              <span className="block">Check repository identity and access first.</span>
            ) : null}
          </>
        }
      >
        <span className="flex flex-wrap gap-2">
          {canRegister ? (
            <button
              type="button"
              className={status.isSet ? "btn btn-attention" : "btn btn-success"}
              data-testid="settings-webhook-setup"
              disabled={action.pending}
              onClick={() => {
                void action.run(verify, async () => {
                  const result = await client.registerHook.mutate(input);
                  return outcomes[result.outcome];
                });
              }}
            >
              <PendingIcon pending={action.pending} icon={status.isSet ? RefreshCw : Webhook} />
              {status.isSet ? "Re-register" : "Register"}
            </button>
          ) : null}
          {!status.registrationFailed && (pending || status.replacementPending || action.message)
            ? check
            : null}
        </span>
      </SettingsRow>
      {content}
    </>
  );
}
