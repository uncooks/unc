"use client";

import { useQueryClient } from "@tanstack/react-query";
import { readWorkflowList } from "@/lib/project-remote-writes";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { errorDetail, errorText } from "@/lib/error-text";
import { useState } from "react";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import {
  SlackAddProjectForm,
  bindRejectionMessage,
  type IntegrationProjectOption,
} from "@/components/settings/integration-settings-views";
import {
  SlackApplyManifestStep,
  SlackInstallAppStep,
  SlackMentionStep,
  SlackAppsLink,
  SlackPlaceholderManifestStep,
} from "@/components/settings/slack-setup";
import { useServerHealth } from "@/components/settings/use-server-health";
import { InlineEdit } from "@/components/ui/inline-edit";
import { SettingsFormActions, SettingsRow, SettingsSection } from "@/components/ui/settings";

/**
 * The Slack install sequence, start to finish, in one subview.
 *
 * It exists because the sequence cannot be completed anywhere else: steps 1, 2,
 * 4 and 6 are manual work inside Slack, step 3 is the only thing that creates
 * the connection, and step 4's URLs cannot be built until it has. Split across
 * a connect form and a Manage screen, the middle of the sequence had no home —
 * an admin who connected was returned to a list with the Slack app still
 * pointing at placeholder request URLs and nothing on screen saying so.
 *
 * Advancing is not a claim that a step worked. Only steps 3 and 5 write
 * anything, and only step 6 is verified — by an inbound event, the one signal
 * that proves Slack can reach unc. Everything else is a page in Slack that unc
 * cannot observe, so those steps advance on Next and trust the admin.
 *
 * Step 3 is the point of no return: after it a connection exists, and going
 * back would mean re-entering credentials, which is rotation and belongs to
 * Manage. So Back stops there.
 */

export interface SlackConnectionInput {
  externalWorkspaceId: string;
  botToken: string;
  signingSecret: string;
}

/**
 * Why a connect attempt was refused, in terms of the thing to go fix.
 *
 * Slack's own `auth.test` codes reach us verbatim through `SlackAdminError`,
 * and they are not all credential problems: `account_inactive` says the app or
 * workspace behind a perfectly well-formed token is gone. A single "check the
 * workspace ID and credentials" sends the admin to re-read fields that are
 * correct. Anything unmapped falls back to that line, which is the right
 * advice only when we genuinely do not know.
 */
export function slackConnectFailureMessage(reason: string): string {
  switch (reason) {
    case "workspace_already_connected":
      return "This workspace is already connected. Open it below and reconnect it there.";
    case "account_inactive":
      return "Slack says this token's app or workspace is deactivated. Reinstall the app to the workspace on api.slack.com/apps, then paste the fresh bot token.";
    case "token_revoked":
      return "Slack has revoked this bot token. Reinstall the app to the workspace and paste the new token.";
    case "invalid_auth":
    case "not_authed":
      return "Slack rejected this bot token. Copy it again from OAuth & Permissions — it starts with xoxb-.";
    case "workspace_token_mismatch":
      return "This bot token belongs to a different workspace than the ID you entered. Check the T-prefixed workspace ID.";
    case "missing_scope":
      return "This app is missing a scope unc needs. Re-apply the manifest from step 1, reinstall the app, and paste the new token.";
    default:
      return "Slack could not be connected. Check the workspace ID and credentials.";
  }
}

/** Install sequence, step 3 of 6: credentials, stored write-only. Steps 1 and 2
 *  produced them and step 4 needs the connection this creates, so the wizard
 *  renders those around this form rather than this form rendering them. */
export function SlackConnectionForm({
  pending,
  onSubmit,
  onCancel,
  cancelLabel,
}: {
  pending: boolean;
  onSubmit: (input: SlackConnectionInput, matches: () => boolean) => Promise<void>;
  onCancel: () => void;
  cancelLabel?: string;
}) {
  const submission = useEditorSubmission("slack-connect");
  const saving = submission.asyncProps["data-async"] === "saving";
  const [externalWorkspaceId, setExternalWorkspaceId] = useState("");
  const [botToken, setBotToken] = useState("");
  const [signingSecret, setSigningSecret] = useState("");

  return (
    <form
      className="settings-col flex flex-col gap-6"
      data-testid="settings-slack-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || saving) return;
        const input = {
          externalWorkspaceId: externalWorkspaceId.trim(),
          botToken: botToken.trim(),
          signingSecret: signingSecret.trim(),
        };
        if (!input.externalWorkspaceId || !input.botToken || !input.signingSecret) {
          toast.error("Workspace ID, bot token, and signing secret are required");
          return;
        }
        submission.submit(() => onSubmit(input, submission.matches));
      }}
    >
      <SettingsSection
        title="Step 3 — Connect in unc"
        // No name field: `auth.test` returns the workspace name during the
        // connect, so asking for one only invites a second name for the same
        // workspace.
        description="Credentials are write-only. Enter them here, and unc never returns them to a browser."
      >
        {/* Every field names the page it is copied from. None of the three is
            derivable from anything unc already holds, and two of them live
            under different headings of the same Slack app config. */}
        <SettingsRow
          label="Workspace ID"
          htmlFor="slack-workspace-id"
          description="Open the workspace at app.slack.com in a browser: the URL reads app.slack.com/client/T01234567/… that T-prefixed segment is the ID"
        >
          <InlineEdit
            id="slack-workspace-id"
            value={externalWorkspaceId}
            onChange={(value) => {
              submission.changed();
              setExternalWorkspaceId(value);
            }}
            {...submission.asyncProps}
            placeholder="T01234567"
            ariaLabel="Slack workspace ID"
          />
        </SettingsRow>
        <SettingsRow
          label="Bot token"
          htmlFor="slack-bot-token"
          description={
            <>
              <SlackAppsLink /> → your app → <strong>OAuth &amp; Permissions</strong> → <br />
              <strong>Bot User OAuth Token</strong>
            </>
          }
        >
          <InlineEdit
            id="slack-bot-token"
            type="password"
            value={botToken}
            onChange={(value) => {
              submission.changed();
              setBotToken(value);
            }}
            {...submission.asyncProps}
            placeholder="xoxb-..."
            ariaLabel="Slack bot token"
          />
        </SettingsRow>
        <SettingsRow
          label="Signing secret"
          htmlFor="slack-signing-secret"
          description={
            <>
              <SlackAppsLink /> → your app → <strong>Basic Information</strong> →{" "}
              <strong>App Credentials</strong> → <strong>Signing Secret</strong>
            </>
          }
        >
          <InlineEdit
            id="slack-signing-secret"
            type="password"
            value={signingSecret}
            onChange={(value) => {
              submission.changed();
              setSigningSecret(value);
            }}
            {...submission.asyncProps}
            placeholder="Signing secret"
            ariaLabel="Slack signing secret"
          />
        </SettingsRow>
      </SettingsSection>
      <SettingsFormActions
        submitLabel="Connect Slack"
        onCancel={() => {
          submission.changed();
          onCancel();
        }}
        cancelLabel={cancelLabel}
        pending={pending || saving}
        disabled={!externalWorkspaceId.trim() || !botToken.trim() || !signingSecret.trim()}
        submitTestId="settings-slack-submit"
      />
    </form>
  );
}

/** How often step 6 asks whether Slack has reached us yet. The admin is
 *  switching to Slack and back, so the answer has to be waiting when they
 *  return; nothing else on this surface polls. */
const EVENT_POLL_MS = 3000;

/**
 * One instructional step: content, then Back/Next.
 *
 * A form, not a div, so Enter advances the step the way it submits every other
 * settings form — and so the pane owns exactly one `SettingsFormActions`. The
 * two steps that carry a real form of their own (3 and 5) render that form
 * instead of this, since a form inside a form is invalid.
 */
function SlackWizardPane({
  nextLabel,
  onNext,
  backLabel,
  onBack,
  children,
}: {
  nextLabel: string;
  onNext: () => void;
  backLabel: string;
  onBack: () => void;
  children: React.ReactNode;
}) {
  return (
    <form
      className="settings-col flex flex-col gap-6"
      data-testid="settings-slack-wizard"
      onSubmit={(event) => {
        event.preventDefault();
        onNext();
      }}
    >
      {children}
      <SettingsFormActions submitLabel={nextLabel} cancelLabel={backLabel} onCancel={onBack} />
    </form>
  );
}

type WizardStep = 1 | 2 | 3 | 4 | 5 | 6;

/** Where the wizard opens. A connection that already exists never replays the
 *  steps that created it. */
export type SlackWizardStart =
  | { kind: "connect" }
  | { kind: "resume"; accountIntegrationId: string };

export function SlackSetupWizard({
  accountId,
  projects,
  start,
  onExit,
}: {
  accountId: string;
  projects: readonly IntegrationProjectOption[];
  start: SlackWizardStart;
  /** Leaving the wizard, finished or not. A part-done connection is not lost:
   *  it is listed with no events received, and Manage offers Resume. */
  onExit: () => void;
}) {
  const [step, setStep] = useState<WizardStep>(start.kind === "resume" ? 4 : 1);
  const [accountIntegrationId, setAccountIntegrationId] = useState<string | null>(
    start.kind === "resume" ? start.accountIntegrationId : null,
  );

  const client = useQueryClient();
  const utils = trpc.useUtils();
  const health = useServerHealth();
  const connect = trpc.directory.connectSlack.useMutation();
  const grantProject = trpc.directory.grantProjectAccess.useMutation();
  const setDefaultProject = trpc.directory.setDefaultProject.useMutation();

  // Only step 6 waits on an answer from Slack, so only step 6 asks — and it
  // asks for the whole connection because `events` is installation-wide state
  // on the same projection the detail reads.
  const detailQuery = trpc.directory.getAccountIntegration.useQuery(
    { id: accountIntegrationId ?? "" },
    {
      enabled: accountIntegrationId !== null && step === 6,
      refetchInterval: (query) =>
        query.state.data?.events.status === "received" ? false : EVENT_POLL_MS,
    },
  );
  const received = detailQuery.data?.events.status === "received";

  const refresh = async (): Promise<void> => {
    await Promise.all([
      utils.directory.listAccountIntegrations.invalidate({ accountId }),
      accountIntegrationId
        ? utils.directory.getAccountIntegration.invalidate({ id: accountIntegrationId })
        : Promise.resolve(),
    ]);
  };

  const externalPublicOrigin = health?.externalPublicOrigin ?? null;

  if (step === 1) {
    return (
      <SlackWizardPane
        nextLabel="Next"
        onNext={() => {
          setStep(2);
        }}
        backLabel="Cancel"
        onBack={onExit}
      >
        <SlackPlaceholderManifestStep />
      </SlackWizardPane>
    );
  }

  if (step === 2) {
    return (
      <SlackWizardPane
        nextLabel="Next"
        onNext={() => {
          setStep(3);
        }}
        backLabel="Back"
        onBack={() => {
          setStep(1);
        }}
      >
        <SlackInstallAppStep />
      </SlackWizardPane>
    );
  }

  if (step === 3) {
    return (
      <SlackConnectionForm
        pending={connect.isPending}
        cancelLabel="Back"
        onCancel={() => {
          setStep(2);
        }}
        onSubmit={async (input, matches) => {
          try {
            const connected = await connect.mutateAsync({ accountId, ...input });
            await utils.directory.listAccountIntegrations.invalidate({ accountId });
            toast.success(
              `Slack connected — ${connected.externalWorkspaceName ?? input.externalWorkspaceId}`,
            );
            setAccountIntegrationId(connected.accountIntegrationId);
            if (matches()) setStep(4);
          } catch (error) {
            toast.error(
              errorText(
                error,
                slackConnectFailureMessage("slack_auth_failed"),
                slackConnectFailureMessage,
              ),
            );
            throw error;
          }
        }}
      />
    );
  }

  // Past step 3 the connection exists, so every step below has an id to work
  // with. It can only be missing if step 3 was skipped, which it cannot be.
  if (accountIntegrationId === null) return null;

  if (step === 4) {
    return (
      // No Back: step 3 created the connection, and re-entering credentials is
      // rotation, which Manage owns.
      <SlackWizardPane
        nextLabel="Next"
        onNext={() => {
          setStep(5);
        }}
        backLabel="Finish later"
        onBack={onExit}
      >
        <SlackApplyManifestStep
          integrationId={accountIntegrationId}
          externalPublicOrigin={externalPublicOrigin}
        />
      </SlackWizardPane>
    );
  }

  if (step === 5) {
    return (
      <div className="settings-col flex flex-col gap-6" data-testid="settings-slack-wizard">
        <SettingsSection
          title="Step 5 — Default project"
          description="Set the default project where conversations land."
        >
          <SlackAddProjectForm
            projects={projects}
            pending={grantProject.isPending}
            projectLabel="Default integration project"
            projectDescription="A Slack conversation that continues no existing task creates its task here. It is also the first project this workspace may reach; add more later under Manage."
            submitLabel="Set default project"
            cancelLabel="Back"
            secondaryAction={
              // Runtime setup can require leaving this subview. Keep the
              // installation flow reachable without a binding.
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setStep(6);
                }}
                data-testid="settings-slack-skip-default-project"
              >
                Skip for now
              </button>
            }
            onCancel={() => {
              setStep(4);
            }}
            loadProjectOptions={async (projectId) => {
              const [runtimes, workflows] = await Promise.all([
                utils.runtime.listForProject.fetch({ projectId }),
                readWorkflowList(utils, client, projectId),
              ]);
              return {
                runtimes: runtimes.map(({ id, name, kind, assignee }) => ({
                  id,
                  name,
                  kind,
                  assignee,
                })),
                workflows: workflows
                  .filter((workflow) => !workflow.isGoalWorkflow)
                  .map((workflow) => ({ id: workflow.id, name: workflow.name })),
              };
            }}
            onSubmit={async (input, matches) => {
              try {
                // READ THE CLOCK, never assume it. This step was written for a
                // connection the wizard had just created, where the revision
                // could only be 0 — but Manage renders the wizard for ANY
                // connection Slack has never reached, and a resume starts at
                // step 4, so the connection arriving here may already have
                // bindings, a default project and a revision of its own. A
                // hardcoded 0 refused every one of those saves, leaving the
                // installation with no default project at all.
                const current = await utils.directory.getAccountIntegration.fetch({
                  id: accountIntegrationId,
                });
                const granted = await grantProject.mutateAsync({
                  accountIntegrationId,
                  projectId: input.projectId,
                  accessRevision: current.accessRevision,
                  binding: {
                    runtimeId: input.runtimeId,
                    workflowId: input.workflowId,
                    taskNotificationsEnabled: input.taskNotificationsEnabled,
                  },
                });
                // The grant ADOPTS the default only when the connection has
                // none. A resumed connection whose default points elsewhere
                // would otherwise leave this step's own label unkept: it says
                // default project, so the project chosen here becomes one.
                if (
                  current.defaultProjectId !== null &&
                  current.defaultProjectId !== input.projectId
                ) {
                  await setDefaultProject.mutateAsync({
                    accountIntegrationId,
                    projectId: input.projectId,
                    accessRevision: granted.accessRevision,
                  });
                }
                await refresh();
                if (matches()) setStep(6);
              } catch (error) {
                const reason = errorDetail(error);
                // `bindRejectionMessage` passes anything it does not recognise
                // straight through, so an unmapped server code still beats a
                // generic sentence.
                toast.error(
                  reason.includes("slack_binding_configuration_required")
                    ? "Choose a runtime and workflow before setting the default project."
                    : reason.includes("integration_access_changed")
                      ? // The revision was read moments ago, so this is a real
                        // concurrent edit — another admin, or this connection
                        // open in a second tab — not the stale-clock bug above.
                        "This connection's project access changed while you were choosing. Try again."
                      : reason
                        ? bindRejectionMessage(reason)
                        : "The default project could not be set. Review the fields and try again.",
                );
                throw error;
              }
            }}
          />
        </SettingsSection>
      </div>
    );
  }

  return (
    <SlackWizardPane
      nextLabel={received ? "Done" : "Finish later"}
      onNext={onExit}
      backLabel="Back"
      onBack={() => {
        setStep(5);
      }}
    >
      <SlackMentionStep received={received} />
    </SlackWizardPane>
  );
}
