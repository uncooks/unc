"use client";
import { useState } from "react";
import { RefreshCw, Webhook } from "lucide-react";
import { trpc } from "@/components/providers";
import { SettingsRow, SettingsAttentionCallout, SettingsLoading } from "@/components/ui/settings";
import { PendingIcon } from "@/components/ui/pending-icon";
import { useMissingProcedureRecheck } from "@/hooks/use-remote-surfaces";
import {
  sameSnapshot,
  useLifecycleAction,
  useLifecycleReads,
  type Attachment,
} from "@/hooks/use-remote-lifecycle";
import type { Retirement } from "@/lib/project-remote-writes";

const outcomes = {
  registered: "",
  app_delivery: "Check GitHub App delivery below.",
  pending: "Hook setup pending. Check again before retrying.",
  manual: "Verify the outstanding hook before continuing.",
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
const reasons = {
  credential_unavailable: "Restore the original registrar in Integrations, then retry.",
  callback_changed: "Callback changed. Verify ownership before removing anything.",
  registration_unconfirmed: "Registration unconfirmed.",
  cleanup_unconfirmed: "Cleanup unconfirmed.",
};
interface Removal {
  status: Extract<Retirement, { kind: "manual" }>;
  version: string;
  checking: boolean;
  current: () => boolean;
  refresh: () => Promise<void>;
}
export function RemoteWebhook({ target, removal }: { target: Attachment; removal?: Removal }) {
  const utils = trpc.useUtils();
  const client = utils.client.projectRemotes;
  const query = trpc.projectRemotes.hookStatus.useQuery(target, {
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  useMissingProcedureRecheck(query.error);
  const { hook } = useLifecycleReads(target);
  const action = useLifecycleAction(
    "hooks",
    async () => {
      try {
        await hook();
      } finally {
        if (removal) await removal.refresh();
        else await utils.projectRemotes.get.invalidate({ projectId: target.projectId });
      }
    },
    removal?.current,
  );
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
      {removal ? "Check webhook" : "Check again"}
    </button>
  );
  if (action.stale) return <p role="alert">Repository setup changed. Reopen settings.</p>;
  const unverified = !!(action.failed || query.error);
  if (
    (unverified && !(removal && status)) ||
    (removal && status && status.version !== removal.version)
  )
    return <div role="alert">Couldn’t verify webhook settings. {check}</div>;
  const reviewPending =
    action.pending || !!(removal && (removal.checking || query.isFetching || unverified));
  if (!status || !query.isFetchedAfterMount) return <SettingsLoading />;
  const manual = removal
    ? { ...removal.status.block, owner: removal.status.owner }
    : status.manualBlock;
  const coordinates = removal
    ? "recovery" in removal.status
      ? removal.status.recovery
      : null
    : status.recovery;
  const input = { ...target, version: status.version };
  const verify = async () => {
    const fresh = await hook();
    if (!fresh.canManage || fresh.version !== input.version) return false;
    if (!removal) return sameSnapshot(status, fresh);
    // Only the drain selects the retirement blocker and its lease eligibility.
    const result = await client.removalPreflight.query(input);
    return !!result.retirement && sameSnapshot(result.retirement, removal.status);
  };
  const app = status.source === "github_app";
  const pending = status.registrationPending;
  const canRegister = !removal && !pending && !manual && !app && status.canRegister;
  const content = (
    <>
      {action.message ? (
        <p role="status" className="text-13 text-t2">
          {action.message}
        </p>
      ) : null}
      {manual && status.canManage ? (
        <SettingsAttentionCallout className="text-tone-attention-text">
          <div className="flex min-w-0 flex-col items-start gap-2 wrap-anywhere">
            <p>Manual review required. {reasons[manual.code]}</p>
            <span>
              {manual.owner.kind}{" "}
              {manual.owner.kind === "registration"
                ? manual.owner.attemptId
                : manual.owner.cleanupId}{" "}
              · generation {manual.generation}
            </span>
            {coordinates ? (
              <span>
                {coordinates.host} · repository {coordinates.repositoryId} · original{" "}
                {coordinates.registrar === "git_pat" ? "PAT" : "GitLab bot"} integration{" "}
                {coordinates.integrationId}
                {coordinates.hookId
                  ? " · hook " + coordinates.hookId
                  : coordinates.marker
                    ? " · registration marker " + coordinates.marker
                    : ""}
              </span>
            ) : null}
            {coordinates?.notBefore ? (
              <p role="status">
                Recovery pending. Check again after {coordinates.notBefore.toLocaleString()}.
              </p>
            ) : null}
            {coordinates?.canRetry ? (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={reviewPending}
                onClick={() => {
                  void action.run(verify, async () => {
                    await client.retryHook.mutate({
                      ...input,
                      owner: manual.owner,
                      generation: manual.generation,
                    });
                    return "Retry requested. Check again for the outcome.";
                  });
                }}
              >
                Retry with original registrar
              </button>
            ) : null}
            {coordinates?.canAcknowledge ? (
              <Acknowledge
                key={JSON.stringify([target, status.version, manual])}
                pending={action.pending}
                unverified={reviewPending}
                submit={(evidence) => {
                  void action.run(verify, async () => {
                    await client.acknowledgeHook.mutate({
                      ...input,
                      owner: manual.owner,
                      generation: manual.generation,
                      evidence,
                    });
                    return "Verification recorded. Check current status.";
                  });
                }}
              />
            ) : coordinates && (coordinates.hookId || coordinates.marker) ? (
              coordinates.notBefore ? null : (
                <p>Recovery unavailable. Check again or contact the instance operator.</p>
              )
            ) : (
              <p>
                Blocked. Ask the instance operator to verify this exact attempt against provider
                audit records. Supply the details above and account {target.accountId}, project{" "}
                {target.projectId}, attachment {target.remoteId}. Absence from the hook list is not
                proof.
              </p>
            )}
          </div>
        </SettingsAttentionCallout>
      ) : null}
    </>
  );
  if (removal)
    return (
      <>
        {unverified ? <div role="alert">Couldn’t verify webhook settings. {check}</div> : null}
        {content}
        {!status.canManage ? <p>Ask an organization admin to review this hook.</p> : null}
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
            {pending ? (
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
            {status.canManage && !canRegister && !app && !pending && !manual ? (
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
          {pending || status.replacementPending || manual || action.message ? check : null}
        </span>
      </SettingsRow>
      {content}
    </>
  );
}

function Acknowledge({
  pending,
  unverified,
  submit,
}: {
  pending: boolean;
  unverified: boolean;
  submit: (value: string) => void;
}) {
  const [value, setValue] = useState("");
  const [review, setReview] = useState(false);
  if (!review)
    return (
      <button
        type="button"
        className="btn btn-ghost"
        onClick={() => {
          setReview(true);
        }}
      >
        Verify manually
      </button>
    );
  return (
    <>
      <label>
        Confirm the exact hook was removed or creation was definitively rejected. Enter a nonsecret
        audit reference, not a token or callback.
        <input
          className="mt-2 w-full rounded-8 border bg-transparent p-2 text-tone-attention-text"
          aria-label="Verification evidence"
          maxLength={512}
          value={value}
          readOnly={pending}
          onChange={(e) => {
            setValue(e.target.value);
          }}
        />
      </label>
      <button
        type="button"
        className="btn btn-attention"
        disabled={unverified || !value.trim()}
        onClick={() => {
          submit(value.trim());
        }}
      >
        <span className="text-tone-attention-text">Acknowledge cleanup</span>
      </button>
    </>
  );
}
