"use client";

import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { RuntimeToolchainForm, RuntimeToolchainsSection } from "@/components/runtime-detail-row";
import { useState } from "react";
import { useRequestErrorMessage } from "@/hooks/use-request-error-message";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { InlineEdit } from "@/components/ui/inline-edit";
import { inputErrors } from "@/lib/trpc-input-errors";
import { SettingsFormActions, SettingsRow } from "@/components/ui/settings";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectItemsSkeleton,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RUNTIME_TOOLCHAINS_MAX, type RuntimeToolchain } from "@/lib/runtime-toolchains";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";

export interface CreatedRuntimePayload {
  id: string;
  apiKey: string;
  name: string;
}

export interface RuntimeCreateDraft {
  name: string;
  pickedAccountId: string;
  assigneeUserId: string | null;
  toolchains: RuntimeToolchain[];
}

function putToolchain(
  draft: RuntimeToolchain[],
  next: RuntimeToolchain,
  previous: RuntimeToolchain | null,
): RuntimeToolchain[] {
  if (draft.some((row) => row.tool === next.tool && row.version === next.version)) {
    throw new Error("That toolchain is already listed.");
  }
  if (previous) {
    return draft.map((row) =>
      row.tool === previous.tool && row.version === previous.version ? next : row,
    );
  }
  if (draft.length >= RUNTIME_TOOLCHAINS_MAX) {
    throw new Error(`A runtime may have at most ${String(RUNTIME_TOOLCHAINS_MAX)} toolchains.`);
  }
  return [...draft, next];
}

export function RuntimeCreateForm({
  accountId,
  adminAccounts = [],
  initialAssigneeUserId = null,
  onCancel,
  cancelLabel = "Cancel",
  onCreated,
  onboarding,
  onboardingSkipError,
  initialDraft,
  onReturnToDraft,
}: {
  onboardingSkipError?: string | null;
  onboarding?: () => { revision: number };
  adminAccounts?: readonly { id: string; slug: string }[];
  initialAssigneeUserId?: string | null;
  accountId?: string;
  onCancel?: () => void;
  cancelLabel?: string;
  onCreated?: (created: inferRouterOutputs<AppRouter>["runtime"]["create"]) => void;
  initialDraft?: RuntimeCreateDraft;
  onReturnToDraft?: (draft: RuntimeCreateDraft) => void;
}) {
  const requestErrorMessage = useRequestErrorMessage();
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const [name, setName] = useState(initialDraft?.name ?? "");
  const [toolchains, setToolchains] = useState<RuntimeToolchain[]>(initialDraft?.toolchains ?? []);
  const choosesAccount = onboarding == null && accountId == null;
  const [pickedAccountId, setPickedAccountId] = useState(initialDraft?.pickedAccountId ?? "");
  const [assigneeUserId, setAssigneeUserId] = useState(
    initialDraft ? initialDraft.assigneeUserId : initialAssigneeUserId,
  );
  // A refusal of the name, shown under it until the name changes.
  const [nameError, setNameError] = useState<string | null>(null);
  const targetAccount =
    accountId ??
    adminAccounts.find(({ id }) => id === pickedAccountId)?.id ??
    (adminAccounts.length === 1 ? adminAccounts[0]?.id : undefined);
  const members = trpc.member.list.useQuery(
    { accountId: targetAccount ?? "" },
    {
      enabled: targetAccount !== undefined && onboarding === undefined,
    },
  );
  const kbsKeyPending = useKbsKeyPending(targetAccount);

  const createMut = trpc.runtime.create.useMutation({
    onSuccess: (data) => {
      void utils.runtime.list.invalidate();
      void utils.runtime.listForProject.invalidate();
      void utils.runtime.listForAccount.invalidate({ accountId: data.accountId });
      void utils.runtime.listDedicatedToMe.invalidate();
      toast.success("Runtime created");
      onCreated?.(data);
    },
    onError: (e) => {
      const refused = inputErrors(e).name;
      if (refused) {
        setNameError(refused);
        return;
      }
      const message = requestErrorMessage(e);
      if (message) toast.error(message);
    },
  });
  const isPending = createMut.isPending;

  function editToolchain(row: RuntimeToolchain | null) {
    if (isPending || !subview || !onReturnToDraft) return;

    // The settings shell swaps the whole subview. Keep the unsaved runtime
    // fields in the return callback rather than relying on a mounted form.
    let draft: RuntimeCreateDraft = { name, assigneeUserId, pickedAccountId, toolchains };
    const onClose = () => {
      onReturnToDraft(draft);
    };
    subview.open({
      title: row ? "Edit toolchain" : "Add toolchain",
      subtitle: name.trim() || "New runtime",
      onBack: onClose,
      content: (
        <RuntimeToolchainForm
          runtimeKey="create"
          toolchain={row}
          onSave={(next, previous) => {
            draft = { ...draft, toolchains: putToolchain(draft.toolchains, next, previous) };
          }}
          onClose={onClose}
        />
      ),
    });
  }

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (isPending) return;
    if (kbsKeyPending) {
      toast.error("KBS key not registered");
      return;
    }
    const n = name.trim();
    if (!n) {
      setNameError("Name is required");
      return;
    }
    if (onboarding) {
      createMut.mutate({ name: n, onboarding: onboarding() });
      return;
    }
    if (!targetAccount) {
      toast.error("Account is required");
      return;
    }
    if (
      assigneeUserId !== null &&
      !members.data?.some((member) => member.userId === assigneeUserId)
    ) {
      toast.error("Select a member of this account");
      return;
    }
    createMut.mutate({ accountId: targetAccount, name: n, toolchains, assigneeUserId });
  }

  return (
    <form onSubmit={submit} className="settings-col flex flex-col">
      <SettingsRow label="Name" htmlFor="runtime-name">
        <InlineEdit
          id="runtime-name"
          value={name}
          onChange={(next) => {
            setName(next);
            setNameError(null);
          }}
          disabled={isPending}
          placeholder="e.g. mac"
          ariaLabel="Name"
          error={nameError}
          data-testid="settings-runtime-name"
        />
      </SettingsRow>
      {choosesAccount ? (
        <SettingsRow
          label="Account"
          htmlFor="runtime-create-account"
          description="The account whose tasks this runtime runs."
        >
          <Select
            value={targetAccount ?? ""}
            disabled={isPending}
            onValueChange={(value) => {
              if (value == null || value === targetAccount) return;
              setPickedAccountId(value);
              setAssigneeUserId(initialAssigneeUserId);
            }}
          >
            <SelectTrigger id="runtime-create-account" data-testid="settings-runtime-account">
              <SelectValue>
                {() =>
                  adminAccounts.find(({ id }) => id === targetAccount)?.slug ?? "Select an account"
                }
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                {adminAccounts.map(({ id, slug }) => (
                  <SelectItem key={id} value={id}>
                    {slug}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
      ) : null}
      {!onboarding ? (
        <SettingsRow
          label="Dedicated to"
          htmlFor="runtime-create-assignee"
          description="Choose Shared to let any member use this runtime."
        >
          <Select
            value={assigneeUserId ?? ""}
            disabled={!targetAccount || isPending}
            onValueChange={(value) => {
              if (value !== null) setAssigneeUserId(value || null);
            }}
          >
            <SelectTrigger id="runtime-create-assignee" data-testid="settings-runtime-dedicated-to">
              <SelectValue>
                {() => {
                  if (assigneeUserId === null) return "Shared";
                  const member = members.data?.find(({ userId }) => userId === assigneeUserId);
                  return member?.name ?? member?.email ?? "You";
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              <SelectGroup>
                <SelectItem value="">Shared</SelectItem>
                {members.isLoading ? <SelectItemsSkeleton /> : null}
                {(members.data ?? []).map(({ userId, name, email }) => (
                  <SelectItem key={userId} value={userId}>
                    {name || email}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </SettingsRow>
      ) : null}
      {!onboarding ? (
        <div className="mt-4">
          <RuntimeToolchainsSection
            toolchains={toolchains}
            canManage
            disabled={isPending}
            onEdit={editToolchain}
            onRemove={(removed) => {
              setToolchains((current) =>
                current.filter(
                  (row) => row.tool !== removed.tool || row.version !== removed.version,
                ),
              );
            }}
          />
        </div>
      ) : null}
      {kbsKeyPending ? <KbsKeyPendingNotice /> : null}
      {onboardingSkipError ? (
        <p
          role="alert"
          className="mt-4 text-13 text-destructive wrap-anywhere"
          data-testid="onboarding-runtime-skip-error"
        >
          {onboardingSkipError}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Create"
        onCancel={onCancel ?? (() => undefined)}
        cancelLabel={cancelLabel}
        pending={isPending}
        disabled={
          kbsKeyPending ||
          (choosesAccount && !targetAccount) ||
          (onboarding == null && assigneeUserId !== null && members.isLoading)
        }
        submitTestId="settings-runtime-submit"
      />
    </form>
  );
}
