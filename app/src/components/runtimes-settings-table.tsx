"use client";

import { MAX_RUNTIME_AGENTS, RUNTIME_NAME_MAX_LENGTH } from "@/lib/runtime-limits";
import { useToolchainsPreparing } from "@/hooks/use-toolchains-preparing";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { formatDistanceToNow } from "date-fns";
import { useEffect, useMemo, useState, type SyntheticEvent } from "react";
import { Input } from "@/components/ui/input";
import { InlineEdit } from "@/components/ui/inline-edit";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { RuntimeOpencodeAuthSection } from "@/components/opencode-auth-view";
import { RuntimeConnectHint } from "@/components/runtime-connect-hint";
import {
  RuntimeCreateForm,
  type CreatedRuntimePayload,
  type RuntimeCreateDraft,
} from "@/components/runtime-create-form";
import { RuntimeCreatedConnectPanel } from "@/components/runtime-created-connect-panel";
import {
  RuntimeEnvironmentSection,
  RuntimeToolchainForm,
  RuntimeToolchainsSection,
} from "@/components/runtime-detail-row";
import { RuntimeCapacityCell } from "@/components/runtime-capacity-cell";
import type { RuntimePresentation } from "@/lib/runtime-choice";
import { errorText } from "@/lib/error-text";
import { TOOLCHAINS_PREPARING_LABEL } from "@/lib/status-tone";
import type { RuntimeToolchain } from "@/lib/runtime-toolchains";
import type { RuntimeToolchainsStatus } from "@/server/db/schema";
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
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import {
  SettingsAddButton,
  SettingsLoading,
  SettingsRow,
  SettingsFormActions,
  SettingsSection,
  SettingsTable,
  rowActivation,
  type SettingsTableColumn,
} from "@/components/ui/settings";
import { cn } from "@/lib/utils";
import { TableCell, TableRow } from "@/components/ui/table";

/** Runtime inventory row; credential metadata is absent for Dedicated non-managers. */
export interface RuntimeSettingsRow extends RuntimePresentation {
  id: string;
  name: string;
  accountId: string;
  accountSlug: string;
  permissions: { manage: boolean; admin: boolean };
  status: string;
  socketConnected: boolean;
  availableAdapters: readonly { readonly name: string }[];
  runningAgentCount: number;
  maxAgents: number | null;
  agentIdleTimeoutSeconds: number;
  cpuCores: number | null;
  totalRamBytes: number | null;
  memUsedBytes?: number | null;
  memAvailableBytes?: number | null;
  diskUsedBytes?: number | null;
  diskAvailableBytes?: number | null;
  resourcesSampledAt?: Date | null;
  redactionNeedleCount?: number | null;
  redactionNeedleBytes?: number | null;
  redactionFull?: boolean | null;
  connectedAt: Date | null;
  opencodeAuthAdvertised: boolean;
  supportsOpencodeAuth: boolean;
  toolchains?: readonly RuntimeToolchain[];
  supportsToolchains?: boolean;
  toolchainsCapabilityKnown?: boolean;
  confidential: boolean;
  toolchainsStatus?: RuntimeToolchainsStatus | null;
  toolchainsPreparingUntil?: string | null;
  toolchainsFinishedAt?: Date | null;
  toolchainsError?: string | null;
  toolchainsErrorTail?: string | null;
  env?: { name: string; last4: string | null }[];
}

function assigneeLabel(row: RuntimePresentation): string {
  if (row.kind === "shared") return "Shared";
  return row.assignee?.name ?? row.assignee?.email ?? "Dedicated";
}

function runtimeSubtitle(row: RuntimeSettingsRow, preparing = false): React.ReactNode {
  if (preparing) {
    return <span className="text-[var(--tone-attention)]">{TOOLCHAINS_PREPARING_LABEL}</span>;
  }
  if (row.socketConnected) return "Live";
  if (row.status === "idle") return "Idle";
  if (row.status === "queued") return "Queued — waiting for host capacity";
  const status = row.status === "connected" ? "disconnected" : row.status;
  return row.connectedAt
    ? `${status} — last connected ${formatDistanceToNow(row.connectedAt, { addSuffix: true })}`
    : status;
}

function RuntimeStatusChip({ row }: { row: RuntimeSettingsRow }) {
  const preparing = useToolchainsPreparing(row.socketConnected ? row : null);
  return (
    <span
      className={cn(
        "chip",
        preparing
          ? "attention"
          : row.socketConnected
            ? "active"
            : row.status === "queued"
              ? "attention"
              : row.status === "idle"
                ? "done"
                : "inactive",
      )}
      title={
        !row.socketConnected && row.status === "queued"
          ? "Waiting for host capacity; it starts when room frees up"
          : undefined
      }
    >
      {preparing
        ? TOOLCHAINS_PREPARING_LABEL
        : row.socketConnected
          ? "Live"
          : row.status === "queued"
            ? "Queued"
            : row.status === "idle"
              ? "Idle"
              : row.status === "connected"
                ? "disconnected"
                : row.status}
    </span>
  );
}

function RuntimeSettingsDetails({
  initialRow,
  accountId,
  onInvalidate,
  onRemoveRuntime,
  deleteTestId,
}: {
  initialRow: RuntimeSettingsRow;
  accountId?: string;
  onInvalidate: () => Promise<void>;
  onRemoveRuntime: (row: RuntimeSettingsRow) => void;
  deleteTestId: string;
}) {
  const subview = useSettingsSubview();
  const updateHeader = subview?.updateHeader;
  // The settings shell keeps the tab mounted behind its subview. Subscribe to
  // the same cache key so changes while this detail is open reach the section.
  const mine = trpc.runtime.listDedicatedToMe.useQuery(undefined, { enabled: accountId == null });
  const account = trpc.runtime.listForAccount.useQuery(
    { accountId: accountId ?? "" },
    { enabled: accountId != null },
  );
  const liveRows = accountId == null ? mine.data : account.data;
  const row: RuntimeSettingsRow | undefined = liveRows
    ? liveRows.find((candidate) => candidate.id === initialRow.id)
    : initialRow;
  const actions = useMemo(
    () =>
      row ? (
        <RuntimeDetailActions row={row} onRemove={onRemoveRuntime} deleteTestId={deleteTestId} />
      ) : null,
    [deleteTestId, onRemoveRuntime, row],
  );
  const title = row?.name ?? initialRow.name;
  const preparing = useToolchainsPreparing(row?.socketConnected ? row : null);
  const subtitle = useMemo(
    () => (row ? runtimeSubtitle(row, preparing) : "Runtime unavailable"),
    [row, preparing],
  );
  useEffect(() => {
    updateHeader?.({ title, subtitle, action: actions });
  }, [actions, subtitle, title, updateHeader]);

  const add = trpc.runtime.addToolchain.useMutation();
  const update = trpc.runtime.updateToolchain.useMutation();
  const remove = trpc.runtime.removeToolchain.useMutation();
  if (!row) return null;
  const { id: runtimeId, name } = row;
  const canManage = row.permissions.manage;
  const showDetail = canManage || row.kind === "shared";

  function editToolchain(toolchain: RuntimeToolchain | null) {
    if (!subview) return;
    const entryId = subview.push({
      title: toolchain ? "Edit toolchain" : "Add toolchain",
      subtitle: name,
      content: (
        <RuntimeToolchainForm
          runtimeKey={runtimeId}
          toolchain={toolchain}
          onClose={() => {
            subview.pop(entryId);
          }}
          onSave={async (next, previous) => {
            if (previous) {
              await update.mutateAsync({ runtimeId, ...next, fromVersion: previous.version });
            } else {
              await add.mutateAsync({ runtimeId, ...next });
            }
            await onInvalidate();
          }}
        />
      ),
    });
  }

  return (
    <div className="flex flex-col gap-8" data-testid="runtime-view">
      <RuntimeStatus row={row} />
      <RuntimeSettingsForm
        row={row}
        showAssignee={accountId !== undefined}
        onSaved={onInvalidate}
      />
      {showDetail ? (
        <>
          <RuntimeToolchainsSection
            variant="sub"
            toolchains={row.toolchains ?? []}
            canManage={canManage}
            needsUpdate={row.toolchainsCapabilityKnown === true && row.supportsToolchains === false}
            confidential={row.confidential}
            installFailure={
              row.toolchainsStatus === "failed"
                ? {
                    finishedAt: row.toolchainsFinishedAt ?? null,
                    error: row.toolchainsError ?? null,
                    errorTail: row.toolchainsErrorTail ?? null,
                  }
                : undefined
            }
            onEdit={editToolchain}
            onRemove={async (toolchain) => {
              await remove.mutateAsync({ runtimeId, ...toolchain });
              await onInvalidate();
            }}
          />
          <RuntimeEnvironmentSection
            runtimeId={runtimeId}
            runtimeName={name}
            accountId={row.accountId}
            env={row.env ?? []}
            canManage={canManage}
            onSaved={onInvalidate}
          />
          {row.opencodeAuthAdvertised ? (
            <RuntimeOpencodeAuthSection
              runtimeId={runtimeId}
              runtimeName={name}
              accountId={row.accountId}
              canManage={canManage}
              live={row.socketConnected && row.supportsOpencodeAuth}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function RuntimeDetailActions({
  row,
  onRemove,
  deleteTestId,
}: {
  row: RuntimeSettingsRow;
  onRemove: (row: RuntimeSettingsRow) => void;
  deleteTestId: string;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <RuntimeConnectHint runtimeId={row.id} />
      {row.permissions.admin ? (
        <button
          type="button"
          className="btn btn-danger"
          data-testid={deleteTestId}
          onClick={() => {
            onRemove(row);
          }}
        >
          Remove
        </button>
      ) : null}
    </div>
  );
}

/**
 * Per-scope testids. Row/delete are builders so the account scope can emit a
 * flat `account-runtime-row` while the org scope emits `org-runtime-row-<id>`,
 * matching each surface's existing e2e selectors exactly. `table`/`deleteConfirm`
 * are optional — the account scope never carried them.
 */
export interface RuntimesSettingsTableTestIds {
  addButton: string;
  table?: string;
  row: (id: string) => string;
  dialog: string;
  deleteButton: (id: string) => string;
  deleteConfirm?: string;
}

export interface RuntimesSettingsTableProps {
  /** Section header. Defaults to "Runtimes". */
  title?: React.ReactNode;
  description: React.ReactNode;
  rows: RuntimeSettingsRow[] | undefined;
  isLoading: boolean;
  canCreate: boolean;
  leadingAction?: React.ReactNode;
  /** Fixed organization for the organization tab; the profile chooses one. */
  accountId?: string;
  adminAccounts?: readonly { id: string; slug: string }[];
  initialAssigneeUserId?: string;
  createDialogTitle: React.ReactNode;
  showAccount?: boolean;
  /** Refetch the caller's list query after create/delete/env-save. */
  onInvalidate: () => Promise<void>;
  testIds: RuntimesSettingsTableTestIds;
}

const NAME_COLUMN: SettingsTableColumn = { key: "name", label: "Name" };
const ACCOUNT_COLUMN: SettingsTableColumn = { key: "account", label: "Account" };
const ASSIGNEE_COLUMN: SettingsTableColumn = { key: "assignee", label: "Assignee" };
const REST_COLUMNS: SettingsTableColumn[] = [
  { key: "status", label: "Status" },
  // Elastic: takes what the fixed columns don't, and ellipses inside that
  // rather than at a guessed cap.
  { key: "adapters", label: "Adapters", className: "w-full" },
  { key: "agents", label: "Agents", align: "end" },
  { key: "connected", label: "Last connected" },
];

/** Two-phase create (form → reveal-once key), self-contained for the subview. */
function RuntimeCreateFlow({
  accountId,
  adminAccounts,
  initialAssigneeUserId,
  dialogTestId,
  onDone,
  initialDraft,
  onReturnToDraft,
}: {
  accountId?: string;
  adminAccounts?: readonly { id: string; slug: string }[];
  initialAssigneeUserId?: string;
  dialogTestId?: string;
  onDone: () => void;
  initialDraft?: RuntimeCreateDraft;
  onReturnToDraft: (draft: RuntimeCreateDraft) => void;
}) {
  const [created, setCreated] = useState<CreatedRuntimePayload | null>(null);

  return (
    <div data-testid={dialogTestId}>
      {created == null ? (
        <RuntimeCreateForm
          accountId={accountId}
          adminAccounts={adminAccounts}
          initialAssigneeUserId={initialAssigneeUserId}
          onCancel={onDone}
          initialDraft={initialDraft}
          onReturnToDraft={onReturnToDraft}
          onCreated={(payload) => {
            setCreated(payload);
          }}
        />
      ) : (
        <RuntimeCreatedConnectPanel created={created} onDone={onDone} />
      )}
    </div>
  );
}

export function RuntimesSettingsTable({
  title = "Runtimes",
  description,
  rows,
  isLoading,
  canCreate,
  leadingAction,
  accountId,
  adminAccounts,
  initialAssigneeUserId,
  createDialogTitle,
  showAccount = false,
  onInvalidate,
  testIds,
}: RuntimesSettingsTableProps) {
  const columns = showAccount
    ? [NAME_COLUMN, ACCOUNT_COLUMN, ...REST_COLUMNS]
    : [NAME_COLUMN, ASSIGNEE_COLUMN, ...REST_COLUMNS];
  const [deleteTarget, setDeleteTarget] = useState<{
    id: string;
    name: string;
    entryId: number;
  } | null>(null);
  const subview = useSettingsSubview();

  const deleteMut = trpc.runtime.delete.useMutation({
    onSuccess: async () => {
      toast.success("Runtime removed");
      await onInvalidate();
    },
    onError: (e) => {
      toast.error(e.message);
    },
  });

  const sortedRows = useMemo(() => {
    const list = rows ?? [];
    return [...list].sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      if (byName !== 0) return byName;
      return a.id.localeCompare(b.id);
    });
  }, [rows]);

  function openRuntime(row: RuntimeSettingsRow): void {
    if (!subview) return;
    function removeRuntime(candidate: RuntimeSettingsRow) {
      setDeleteTarget({ id: candidate.id, name: candidate.name, entryId });
    }
    const deleteTestId = testIds.deleteButton(row.id);
    const entryId = subview.open({
      title: row.name,
      subtitle: runtimeSubtitle(row),
      action: (
        <RuntimeDetailActions row={row} onRemove={removeRuntime} deleteTestId={deleteTestId} />
      ),
      content: (
        <RuntimeSettingsDetails
          initialRow={row}
          accountId={accountId}
          onInvalidate={onInvalidate}
          onRemoveRuntime={removeRuntime}
          deleteTestId={deleteTestId}
        />
      ),
    });
  }

  function openCreate(initialDraft?: RuntimeCreateDraft): void {
    if (!subview) return;
    const entryId = subview.open({
      title: createDialogTitle,
      content: (
        <RuntimeCreateFlow
          accountId={accountId}
          adminAccounts={adminAccounts}
          initialAssigneeUserId={initialAssigneeUserId}
          dialogTestId={testIds.dialog}
          initialDraft={initialDraft}
          onReturnToDraft={openCreate}
          onDone={() => {
            subview.close(entryId);
          }}
        />
      ),
    });
  }

  return (
    <SettingsSection
      title={title}
      description={description}
      action={
        leadingAction || canCreate ? (
          <div className="flex flex-wrap items-start gap-2">
            {leadingAction}
            {canCreate && (
              <SettingsAddButton
                label="Add runtime"
                data-testid={testIds.addButton}
                onClick={() => {
                  openCreate();
                }}
              />
            )}
          </div>
        ) : undefined
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : sortedRows.length === 0 ? null : (
        <SettingsTable columns={columns} data-testid={testIds.table}>
          {sortedRows.map((row) => {
            return (
              <TableRow
                key={row.id}
                data-testid={testIds.row(row.id)}
                className="cursor-pointer"
                {...rowActivation(() => {
                  openRuntime(row);
                })}
              >
                <TableCell className="name" data-testid="runtime-row-name">
                  {row.name}
                </TableCell>
                {showAccount ? (
                  <TableCell className="text-[var(--t3)] text-sm">{row.accountSlug}</TableCell>
                ) : (
                  <TableCell
                    data-testid={`org-runtime-assignee-${row.id}`}
                    className="text-t3 text-sm"
                  >
                    {assigneeLabel(row)}
                  </TableCell>
                )}
                {/* One status chip, using the tone from `status-tone.ts`. */}
                <TableCell>
                  <RuntimeStatusChip row={row} />
                </TableCell>
                <TableCell className="w-full max-w-0 truncate text-[var(--t3)] text-sm">
                  {row.availableAdapters.length === 0
                    ? "—"
                    : row.availableAdapters.map((a) => a.name).join(", ")}
                </TableCell>
                <TableCell className="text-end tabular-nums text-[var(--t3)] text-sm">
                  <RuntimeCapacityCell
                    runningAgentCount={row.runningAgentCount}
                    maxAgents={row.maxAgents}
                    cpuCores={row.cpuCores}
                    totalRamBytes={row.totalRamBytes}
                    memUsedBytes={row.memUsedBytes}
                    memAvailableBytes={row.memAvailableBytes}
                    diskUsedBytes={row.diskUsedBytes}
                    diskAvailableBytes={row.diskAvailableBytes}
                    resourcesSampledAt={row.resourcesSampledAt}
                    redactionNeedleCount={row.redactionNeedleCount}
                    redactionNeedleBytes={row.redactionNeedleBytes}
                    redactionFull={row.redactionFull}
                  />
                </TableCell>
                <TableCell className="text-[var(--t3)] text-sm">
                  {row.connectedAt
                    ? formatDistanceToNow(row.connectedAt, { addSuffix: true })
                    : "—"}
                </TableCell>
              </TableRow>
            );
          })}
        </SettingsTable>
      )}

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove runtime?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `“${deleteTarget.name}” will be deleted. Agents can no longer use this runtime until a new one is registered.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMut.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              data-testid={testIds.deleteConfirm}
              disabled={deleteMut.isPending || deleteTarget == null}
              onClick={(e) => {
                e.preventDefault();
                if (deleteTarget) {
                  deleteMut.mutate(
                    { id: deleteTarget.id },
                    {
                      onSuccess: () => {
                        setDeleteTarget((current) => (current === deleteTarget ? null : current));
                        subview?.close(deleteTarget.entryId);
                      },
                    },
                  );
                }
              }}
            >
              <PendingIcon pending={deleteMut.isPending} icon={Trash2} data-icon="inline-start" />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

function resourceBytes(bytes: number | null | undefined): string {
  if (bytes == null) return "Unavailable";
  return `${(bytes / 2 ** 30).toLocaleString(undefined, { maximumFractionDigits: 1 })} GiB`;
}

function RuntimeStatus({ row }: { row: RuntimeSettingsRow }) {
  const diskTotal =
    row.diskUsedBytes != null && row.diskAvailableBytes != null
      ? row.diskUsedBytes + row.diskAvailableBytes
      : null;
  const ramTotal =
    row.totalRamBytes ??
    (row.memUsedBytes != null && row.memAvailableBytes != null
      ? row.memUsedBytes + row.memAvailableBytes
      : null);
  return (
    <section
      aria-label="Status"
      className="flex flex-col gap-3"
      data-testid="runtime-settings-status"
    >
      <div>
        <RuntimeStatusChip row={row} />
      </div>
      {row.socketConnected ? (
        <dl className="grid grid-cols-3 gap-4 rounded-8 border p-3 text-13">
          <div>
            <dt className="text-t3">CPU</dt>
            <dd>{row.cpuCores === null ? "Unavailable" : `${String(row.cpuCores)} cores`}</dd>
          </div>
          <div>
            <dt className="text-t3">RAM</dt>
            <dd>
              {resourceBytes(row.memUsedBytes)} / {resourceBytes(ramTotal)}
            </dd>
          </div>
          <div>
            <dt className="text-t3">Disk</dt>
            <dd>
              {resourceBytes(row.diskUsedBytes)} / {resourceBytes(diskTotal)}
            </dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}

export function RuntimeSettingsForm({
  row,
  showAssignee,
  onSaved,
}: {
  row: Pick<
    RuntimeSettingsRow,
    "id" | "name" | "permissions" | "maxAgents" | "agentIdleTimeoutSeconds" | "kind" | "assignee"
  >;
  showAssignee: boolean;
  onSaved: () => Promise<void>;
}) {
  const [nameDraft, setName] = useState<string | null>(null);
  const [limitDraft, setLimit] = useState<string | null>(null);
  const [idleDraft, setIdle] = useState<string | null>(null);
  const [limitBadInput, setLimitBadInput] = useState(false);
  const [idleBadInput, setIdleBadInput] = useState(false);
  const submission = useEditorSubmission(`runtime:${row.id}:settings`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const mutation = trpc.runtime.updateSettings.useMutation();
  const name = nameDraft ?? row.name;
  const trimmedName = name.trim();
  const validName = trimmedName !== "" && name.length <= RUNTIME_NAME_MAX_LENGTH;
  const limit = limitDraft ?? (row.maxAgents === null ? "" : String(row.maxAgents));
  const idle = idleDraft ?? String(row.agentIdleTimeoutSeconds / 60);
  const maxAgents = limit === "" ? null : Number(limit);
  const seconds = Number(idle) * 60;
  const agentIdleTimeoutSeconds = Math.round(seconds);
  const validLimit =
    !limitBadInput &&
    (maxAgents === null ||
      (Number.isInteger(maxAgents) && maxAgents >= 1 && maxAgents <= MAX_RUNTIME_AGENTS));
  const validIdle =
    !idleBadInput &&
    idle !== "" &&
    Math.abs(seconds - agentIdleTimeoutSeconds) < 0.000001 &&
    agentIdleTimeoutSeconds >= 30 &&
    agentIdleTimeoutSeconds <= 86_400;
  const changed =
    trimmedName !== row.name ||
    maxAgents !== row.maxAgents ||
    agentIdleTimeoutSeconds !== row.agentIdleTimeoutSeconds;
  const { manage } = row.permissions;
  const updateLimit = (event: SyntheticEvent<HTMLInputElement>) => {
    submission.changed();
    setLimit(event.currentTarget.value);
    setLimitBadInput(event.currentTarget.validity.badInput);
  };
  const updateIdle = (event: SyntheticEvent<HTMLInputElement>) => {
    submission.changed();
    setIdle(event.currentTarget.value);
    setIdleBadInput(event.currentTarget.validity.badInput);
  };
  return (
    <SettingsSection variant="sub" title="Settings">
      <form
        className="settings-col flex flex-col"
        data-testid="runtime-settings-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!manage || !validName || !validLimit || !validIdle || !changed || pending) return;
          submission.submit(async () => {
            try {
              await mutation.mutateAsync({
                runtimeId: row.id,
                name: trimmedName,
                maxAgents,
                agentIdleTimeoutSeconds,
              });
              await onSaved();
              setName((current) => (current === nameDraft ? null : current));
              setLimit((current) => (current === limitDraft ? null : current));
              setIdle((current) => (current === idleDraft ? null : current));
            } catch (error) {
              toast.error(errorText(error, "Could not save runtime settings"));
              throw error;
            }
          });
        }}
      >
        <SettingsRow label="Name" htmlFor="runtime-settings-name-input">
          <InlineEdit
            id="runtime-settings-name-input"
            data-testid="runtime-settings-name"
            data-async={submission.asyncProps["data-async"]}
            value={name}
            disabled={!manage}
            placeholder="e.g. mac"
            ariaLabel="Name"
            onChange={(next) => {
              submission.changed();
              setName(next);
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Max agents"
          htmlFor="runtime-max-agents"
          description={`Leave blank for the default of ${String(MAX_RUNTIME_AGENTS)} agents.`}
        >
          <Input
            id="runtime-max-agents"
            data-testid="runtime-settings-max-agents"
            {...submission.asyncProps}
            type="number"
            min={1}
            max={MAX_RUNTIME_AGENTS}
            value={limit}
            placeholder={String(MAX_RUNTIME_AGENTS)}
            readOnly={!manage}
            className="w-28"
            aria-invalid={!validLimit}
            onChange={updateLimit}
            onInput={updateLimit}
          />
        </SettingsRow>
        <SettingsRow
          label="Agent idle timeout"
          htmlFor="runtime-agent-idle-timeout"
          description="Park an idle agent after this many minutes."
        >
          <div className="flex items-center gap-2">
            <Input
              id="runtime-agent-idle-timeout"
              data-testid="runtime-settings-idle-timeout"
              {...submission.asyncProps}
              type="number"
              min={0.5}
              max={1440}
              step="any"
              value={idle}
              readOnly={!manage}
              className="w-28"
              aria-invalid={!validIdle}
              onChange={updateIdle}
              onInput={updateIdle}
            />
            <span className="text-13 text-t3">min</span>
          </div>
        </SettingsRow>
        {showAssignee ? (
          <SettingsRow label="Dedicated to">
            <span data-testid="runtime-settings-dedicated-to" className="text-13 text-t3">
              {assigneeLabel(row)}
            </span>
          </SettingsRow>
        ) : null}
        {!validName ? (
          <p role="alert" className="text-13 text-[var(--tone-error)]">
            {`Enter a name of at most ${String(RUNTIME_NAME_MAX_LENGTH)} characters.`}
          </p>
        ) : null}
        {!validLimit ? (
          <p role="alert" className="text-13 text-[var(--tone-error)]">
            {`Enter a whole number from 1 to ${String(MAX_RUNTIME_AGENTS)}, or leave blank for the default.`}
          </p>
        ) : null}
        {!validIdle ? (
          <p role="alert" className="text-13 text-[var(--tone-error)]">
            Enter 0.5–1440 minutes, in whole seconds.
          </p>
        ) : null}
        {manage ? (
          <SettingsFormActions
            submitLabel="Save"
            pending={pending}
            disabled={!validName || !validLimit || !validIdle || !changed}
            submitTestId="runtime-settings-save"
            onCancel={() => {
              submission.changed();
              setName(null);
              setLimit(null);
              setIdle(null);
              setLimitBadInput(false);
              setIdleBadInput(false);
            }}
          />
        ) : null}
      </form>
    </SettingsSection>
  );
}
