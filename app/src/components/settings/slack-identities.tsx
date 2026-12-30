"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Search, LogIn, Trash2, Unlink2 } from "lucide-react";

import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorDetail } from "@/lib/error-text";
import { inputErrors } from "@/lib/trpc-input-errors";
import { useRef, useState } from "react";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemsSkeleton,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import type { AppRouter } from "@/server/trpc/router";

/**
 * Who in this Slack workspace is who in unc.
 *
 * Addressed by CONNECTION, never by project: `external_identities` is keyed
 * `(accountId, provider, externalWorkspaceId, externalUserId)`, so one mapping
 * is a fact about the workspace that every project bound to it shares. Scoping
 * this to a project would show the same rows under whichever project the admin
 * happened to open.
 */

type SlackIdentity = inferRouterOutputs<AppRouter>["directory"]["listIdentities"][number];
type SlackLookup = inferRouterOutputs<AppRouter>["directory"]["lookupExternalUser"];
type SlackClaimSendResult = inferRouterOutputs<AppRouter>["directory"]["sendIdentityClaim"];
type SlackClaimUnavailableReason = Extract<
  SlackClaimSendResult,
  { status: "unavailable" }
>["reason"];
type AccountMember = inferRouterOutputs<AppRouter>["member"]["list"][number];

const IDENTITY_COLUMNS = [
  { key: "slackMember", label: "Slack member", className: "w-36" },
  { key: "uncUser", label: "unc user" },
  { key: "provenance", label: "Connected via", className: "w-36" },
  { key: "mappedBy", label: "Mapped by" },
  { key: "actions", label: "Actions", align: "end" as const, className: "w-20" },
] as const;

function provenanceLabel(provenance: SlackIdentity["provenance"]): string {
  switch (provenance) {
    case "email_auto_match":
      return "Email auto-match";
    case "self_serve_claim":
      return "Self-serve claim";
    case "admin_mapping":
      return "Admin mapping";
  }
}

function mapperLabel(identity: SlackIdentity, members: readonly AccountMember[]): string {
  if (identity.mappedByUserId) {
    const mapper = members.find((member) => member.userId === identity.mappedByUserId);
    return mapper ? `${mapper.name} (${mapper.email})` : identity.mappedByUserId;
  }
  return identity.provenance === "self_serve_claim" ? "Connected member" : "System";
}

function ineligibilityLabel(reason: SlackLookup["ineligibilityReason"]): string {
  switch (reason) {
    case "bot":
      return "it is a bot";
    case "deleted":
      return "the Slack account is deactivated";
    case "guest":
      return "it is a guest";
    case "external_workspace":
      return "it belongs to an external workspace or Slack Connect organization";
    case null:
      return "it is excluded from automatic matching";
  }
}

function identityMutationErrorMessage(message: string): string {
  if (message === "not_a_member") {
    return "That unc user is no longer a member of this organization. Refresh and choose a current member.";
  }
  if (message === "already_bound") {
    return "This Slack member or unc user is already connected in this workspace.";
  }
  return message;
}

function claimUnavailableMessage(reason: SlackClaimUnavailableReason): string {
  switch (reason) {
    case "bot":
      return "Bots cannot receive unc sign-up links.";
    case "deleted":
      return "This Slack account is deactivated.";
    case "guest":
      return "Slack guests cannot receive unc sign-up links.";
    case "external_workspace":
      return "Members from an external workspace or Slack Connect organization cannot receive unc sign-up links.";
    case "already_bound":
      return "This Slack member is already connected to an unc user.";
    case "no_email":
      return "Slack did not provide an email address for this member.";
    case "integration_disabled":
      return "This workspace is disconnected. Reconnect it before sending a sign-up link.";
    case "no_public_origin":
      return "A usable public app origin is not configured, so unc cannot send an external sign-up link.";
    case "external_user_not_found":
      return "That Slack member could not be found.";
    case "slack_unavailable":
      return "Slack is unavailable right now. Try again later.";
    case "dm_failed":
      return "Slack delivery could not be confirmed. The member may or may not have received the sign-up link.";
  }
  reason satisfies never;
}

function showClaimSendResult(result: SlackClaimSendResult): void {
  switch (result.status) {
    case "sent":
      switch (result.mode) {
        case "new":
          toast.success("Sign-up link sent in Slack");
          return;
        case "resent":
          toast.success("Sign-up link resent in Slack");
          return;
      }
      result.mode satisfies never;
      return;
    case "pending":
      toast.info("Another sign-up link operation is already in progress. Try again shortly.");
      return;
    case "unavailable":
      toast.error(claimUnavailableMessage(result.reason));
      return;
  }
  result satisfies never;
}

function SlackIdentityMappingForm({
  accountIntegrationId,
  workspaceLabel,
  members,
  membersLoading,
  onDone,
}: {
  accountIntegrationId: string;
  workspaceLabel: string;
  members: readonly AccountMember[];
  membersLoading: boolean;
  onDone: () => void;
}) {
  const utils = trpc.useUtils();
  const [externalUserId, setExternalUserId] = useState("");
  const [selectedUserId, setSelectedUserId] = useState("");
  const [lookup, setLookup] = useState<SlackLookup | null>(null);
  const [lookupPending, setLookupPending] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const lookupGeneration = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const submission = useEditorSubmission(`slack-map-identity:${accountIntegrationId}`);
  const saving = submission.asyncProps["data-async"] === "saving";

  const sendIdentityClaim = trpc.directory.sendIdentityClaim.useMutation();

  const mapIdentity = trpc.directory.mapIdentity.useMutation({
    onSuccess: async () => {
      await utils.directory.listIdentities.invalidate({ accountIntegrationId });
      toast.success("Slack identity connected");
      if (submission.matches()) onDone();
    },
    onError: (error) => {
      toast.error(identityMutationErrorMessage(error.message));
    },
  });

  const lookupExternalUser = async (requestedMemberId?: string): Promise<void> => {
    const memberId = requestedMemberId ?? externalUserId.trim();
    if (!memberId) {
      setLookupError("Enter a Slack member ID first.");
      return;
    }
    setLookupPending(true);
    const generation = ++lookupGeneration.current;
    setLookupError(null);
    setLookup(null);
    try {
      const result = await utils.directory.lookupExternalUser.fetch({
        accountIntegrationId,
        externalUserId: memberId,
      });
      if (lookupGeneration.current === generation) setLookup(result);
    } catch (error) {
      const detail = errorDetail(error);
      const stale = lookupGeneration.current !== generation;
      const fieldRefusal = detail === "user_not_found" || !!inputErrors(error).externalUserId;
      if (stale && fieldRefusal) return;
      const message = `Could not look up that Slack member: ${detail}`;
      const form = formRef.current;
      if (stale || !actionSurfaceIsVisible(form)) toast.error(message);
      else setLookupError(message);
    } finally {
      if (lookupGeneration.current === generation) setLookupPending(false);
    }
  };

  const sendSignUpLink = async (): Promise<void> => {
    if (!lookup) return;
    const memberId = lookup.externalUserId;
    const generation = lookupGeneration.current;
    try {
      const result = await sendIdentityClaim.mutateAsync({
        accountIntegrationId,
        externalUserId: memberId,
      });
      showClaimSendResult(result);
      if (lookupGeneration.current === generation) await lookupExternalUser(memberId);
    } catch (error) {
      const message = errorDetail(error);
      toast.error(`Could not send a sign-up link: ${message}`);
    }
  };

  const operationPending = lookupPending || saving || sendIdentityClaim.isPending;

  const submit = (event: React.SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (operationPending || !lookup || lookup.isBot || !selectedUserId) return;
    submission.submit(() =>
      mapIdentity.mutateAsync({
        accountIntegrationId,
        externalUserId: lookup.externalUserId,
        userId: selectedUserId,
      }),
    );
  };

  return (
    <form
      className="settings-col flex flex-col"
      onSubmit={submit}
      ref={formRef}
      data-testid="settings-slack-identity-form"
    >
      <SettingsSection
        title="Add user connection"
        description={`Connect a Slack member from ${workspaceLabel} to an existing unc organization member.`}
      >
        <SettingsRow
          label="Slack member ID"
          htmlFor="slack-member-id"
          description={
            <>
              In Slack, open the member&apos;s profile, choose <strong>More</strong>, then choose{" "}
              <strong>Copy member ID</strong>.
            </>
          }
        >
          <div className="flex min-w-0 items-start gap-2">
            <InlineEdit
              id="slack-member-id"
              value={externalUserId}
              onChange={(value) => {
                submission.changed();
                lookupGeneration.current += 1;
                setLookupPending(false);
                setExternalUserId(value);
                setLookup(null);
                setLookupError(null);
              }}
              {...submission.asyncProps}
              autoFocus
              placeholder="U01234567"
              ariaLabel="Slack member ID"
              error={lookupError}
              data-testid="settings-slack-member-id"
            />
            <button
              type="button"
              className="btn btn-ghost shrink-0"
              disabled={operationPending || externalUserId.trim().length === 0}
              onClick={() => {
                void lookupExternalUser();
              }}
              data-testid="settings-slack-member-lookup"
            >
              <PendingIcon pending={lookupPending} icon={Search} className="size-4" />
              Look up
            </button>
          </div>
        </SettingsRow>

        {lookup ? (
          <div
            className="my-2 rounded-[var(--radius-8)] bg-[var(--bubble)] p-3 text-13"
            data-testid="settings-slack-lookup-result"
          >
            <div className="font-medium text-[var(--t1)]">{lookup.displayName}</div>
            <div className="text-[var(--t3)]">
              {lookup.email ?? "No email visible"} ·{" "}
              <span className="mono">{lookup.externalUserId}</span>
            </div>
            {!lookup.autoBindingEligible ? (
              <div
                className={`mt-3 rounded-[var(--radius-6)] p-2 ${
                  lookup.isBot
                    ? "bg-[var(--tone-error-soft)] text-[var(--tone-error)]"
                    : "bg-[var(--tone-attention-soft)] text-[var(--tone-attention)]"
                }`}
                role="alert"
                data-testid="settings-slack-eligibility-warning"
              >
                Automatic matching excludes this member because{" "}
                {ineligibilityLabel(lookup.ineligibilityReason)}.
                {lookup.isBot
                  ? " Bots cannot be connected manually."
                  : " Continuing creates an intentional admin override."}
              </div>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3">
              <button
                type="button"
                className="btn btn-primary"
                disabled={operationPending}
                onClick={() => {
                  void sendSignUpLink();
                }}
                data-testid="settings-slack-send-claim"
              >
                <PendingIcon
                  pending={sendIdentityClaim.isPending}
                  icon={LogIn}
                  className="size-4"
                />
                {lookup.claimPending ? "Resend sign-up link" : "Send sign-up link"}
              </button>
              <span className="text-[var(--t3)]">
                Sends a 24-hour link by Slack DM. Manual Connect below remains available for an
                intentional override.
              </span>
            </div>
          </div>
        ) : null}

        <SettingsRow
          label="unc member"
          description="Only existing members of this organization can be connected."
        >
          <Select
            value={selectedUserId}
            onValueChange={(value) => {
              if (typeof value === "string" && value !== selectedUserId) {
                submission.changed();
                setSelectedUserId(value);
              }
            }}
            disabled={membersLoading}
          >
            <SelectTrigger
              {...submission.asyncProps}
              className="max-w-80"
              data-testid="settings-slack-unc-member"
            >
              <SelectValue>
                {() => {
                  const selected = members.find((member) => member.userId === selectedUserId);
                  return selected ? `${selected.name} (${selected.email})` : "Select an unc member";
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {membersLoading ? (
                <SelectItemsSkeleton />
              ) : members.length === 0 ? (
                <div className="p-2 text-13 text-t3">No organization members available.</div>
              ) : (
                members.map((member) => (
                  <SelectItem key={member.userId} value={member.userId}>
                    {member.name} ({member.email})
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>
        </SettingsRow>
      </SettingsSection>
      <SettingsFormActions
        submitLabel="Connect"
        cancelLabel="Back"
        onCancel={() => {
          submission.changed();
          onDone();
        }}
        pending={saving}
        disabled={!lookup || lookup.isBot || !selectedUserId || membersLoading || operationPending}
        submitTestId="settings-slack-identity-submit"
      />
    </form>
  );
}

export function SlackIdentityManager({
  accountId,
  accountIntegrationId,
  workspaceLabel,
}: {
  accountId: string;
  accountIntegrationId: string;
  workspaceLabel: string;
}) {
  const utils = trpc.useUtils();
  const [mode, setMode] = useState<"list" | "add">("list");
  const [removeTargetId, setRemoveTargetId] = useState<string | null>(null);
  const identityInput = { accountIntegrationId };
  const {
    data: identities,
    isLoading,
    error,
  } = trpc.directory.listIdentities.useQuery(identityInput);
  const { data: members, isLoading: membersLoading } = trpc.member.list.useQuery({ accountId });
  const removeTarget =
    (identities ?? []).find((identity) => identity.id === removeTargetId) ?? null;

  const unmapIdentity = trpc.directory.unmapIdentity.useMutation({
    onSuccess: async () => {
      await utils.directory.listIdentities.invalidate(identityInput);
      toast.success("Slack identity disconnected");
      setRemoveTargetId(null);
    },
    onError: (mutationError) => {
      toast.error(mutationError.message);
    },
  });

  if (mode === "add") {
    return (
      <SlackIdentityMappingForm
        accountIntegrationId={accountIntegrationId}
        workspaceLabel={workspaceLabel}
        members={members ?? []}
        membersLoading={membersLoading}
        onDone={() => {
          setMode("list");
        }}
      />
    );
  }

  return (
    <SettingsSection
      title="User connections"
      description="Which Slack members map to which unc organization members. One mapping covers every project this workspace reaches."
      action={
        <SettingsAddButton
          label="Add mapping"
          onClick={() => {
            setMode("add");
          }}
          data-testid="settings-slack-identity-add"
        />
      }
      data-testid="settings-slack-identities"
    >
      {isLoading ? (
        <SettingsLoading />
      ) : error ? (
        <p className="text-13 text-[var(--tone-error)]" role="alert">
          {error.message}
        </p>
      ) : !identities || identities.length === 0 ? (
        <p className="text-13 text-[var(--t3)]" data-testid="settings-slack-identities-empty">
          No Slack identities are connected yet.
        </p>
      ) : (
        <SettingsTable
          columns={IDENTITY_COLUMNS}
          className="min-w-[700px]"
          data-testid="settings-slack-identities-table"
        >
          {identities.map((identity) => (
            <TableRow key={identity.id} data-testid="settings-slack-identity-row">
              <TableCell className="mono">{identity.externalUserId}</TableCell>
              <TableCell>
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="name truncate">{identity.name}</span>
                  <span className="truncate text-[var(--t3)]">{identity.email}</span>
                </div>
              </TableCell>
              <TableCell>{provenanceLabel(identity.provenance)}</TableCell>
              <TableCell className="max-w-56 truncate" title={mapperLabel(identity, members ?? [])}>
                {mapperLabel(identity, members ?? [])}
              </TableCell>
              <TableCell className="text-end">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={unmapIdentity.isPending}
                  onClick={() => {
                    setRemoveTargetId(identity.id);
                  }}
                  data-testid="settings-slack-identity-remove"
                >
                  <PendingIcon pending={unmapIdentity.isPending} icon={Trash2} />
                  Remove
                </button>
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}

      <AlertDialog
        open={removeTarget != null}
        onOpenChange={(open) => {
          if (!open) setRemoveTargetId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect Slack identity?</AlertDialogTitle>
            <AlertDialogDescription>
              {removeTarget
                ? `Disconnect Slack member ${removeTarget.externalUserId} from ${removeTarget.name} (${removeTarget.email}). Their Slack traffic will no longer carry this unc identity in any project.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={unmapIdentity.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={unmapIdentity.isPending || !removeTarget}
              data-testid="settings-slack-identity-remove-confirm"
              onClick={(event) => {
                event.preventDefault();
                if (!removeTarget) return;
                unmapIdentity.mutate({ accountIntegrationId, identityId: removeTarget.id });
              }}
            >
              <PendingIcon pending={unmapIdentity.isPending} icon={Unlink2} />
              Disconnect
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
