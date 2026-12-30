"use client";

import { ControlHint } from "@/components/ui/control-hint";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Send, Trash2 } from "lucide-react";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";

import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { errorText } from "@/lib/error-text";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { MoreHorizontal, Pencil, Power, PowerOff } from "lucide-react";
import { trpc } from "@/components/providers";
import type { AppRouter } from "@/server/trpc/router";
import { useSettingsSubview } from "./settings-modal-shell";
import { loopWebhookErrorLabel } from "@/lib/loop-labels";
import { LOOP_CARD_TABLE } from "./loop-events-model";
import { Input } from "@/components/ui/input";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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

type Destination =
  inferRouterOutputs<AppRouter>["outgoingWebhooks"]["list"]["destinations"][number];
type TestInput = inferRouterInputs<AppRouter>["outgoingWebhooks"]["testSend"];

function TestSend({
  input,
  disabled,
  hint,
  compact = false,
}: {
  input: TestInput;
  disabled?: boolean;
  hint?: string;
  compact?: boolean;
}) {
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const send = trpc.outgoingWebhooks.testSend.useMutation();
  const testDisabled = disabled === true || send.isPending;
  function showResult(value: { ok: boolean; text: string }) {
    setResult(value);
    if (compact) {
      if (value.ok) toast.success(`Test send: ${value.text}`);
      else toast.error(value.text);
    }
  }
  async function test() {
    setResult(null);
    const start = performance.now();
    try {
      const outcome = await send.mutateAsync(input);
      showResult({
        ok: outcome.ok,
        text: outcome.ok
          ? `${String(outcome.status)} OK · ${String(Math.round(performance.now() - start))} ms`
          : loopWebhookErrorLabel(outcome.errorCode ?? "test_failed"),
      });
    } catch {
      showResult({ ok: false, text: loopWebhookErrorLabel("test_failed") });
    }
  }
  return (
    <div
      className={`flex gap-2 ${compact ? "min-w-0 flex-1 items-center" : "flex-wrap items-center"}`}
    >
      <ControlHint
        hint={hint}
        focusLabel={testDisabled ? "Test send" : undefined}
        className="shrink-0"
      >
        {(describedBy) => (
          <button
            type="button"
            className="btn btn-ghost shrink-0"
            data-testid="outgoing-webhook-test"
            aria-describedby={describedBy}
            disabled={testDisabled}
            onClick={() => {
              void test();
            }}
          >
            <PendingIcon pending={send.isPending} icon={Send} />
            Test send
          </button>
        )}
      </ControlHint>
      {result && !compact ? (
        <span
          role="status"
          className={`min-w-0 max-w-full whitespace-normal break-words rounded-md border px-2 py-0.5 text-12 ${result.ok ? "border-emerald-200 text-emerald-700" : "border-destructive/30 text-destructive"}`}
        >
          {result.text}
        </span>
      ) : null}
    </div>
  );
}

function WebhookForm({
  projectId,
  destination,
  onClose,
}: {
  projectId: string;
  destination: Destination | null;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const [name, setName] = useState(destination?.name ?? "");
  const [url, setUrl] = useState(destination?.url ?? "");
  const [authName, setAuthName] = useState(destination?.authHeaderName ?? "");
  const [authValue, setAuthValue] = useState("");
  const [clearAuth, setClearAuth] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submission = useEditorSubmission(`${projectId}:webhook:${destination?.id ?? "new"}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const [createdId, setCreatedId] = useState<string>();
  const create = trpc.outgoingWebhooks.create.useMutation();
  const update = trpc.outgoingWebhooks.update.useMutation();
  const keep = destination?.hasAuthHeader === true && !clearAuth && authValue === "";
  const authHeader =
    clearAuth || (!authName && !authValue) ? null : { name: authName, value: authValue };
  const storedAuthChanged =
    keep && (url !== destination.url || authName !== destination.authHeaderName);
  const testInput: TestInput =
    keep && !storedAuthChanged ? { id: destination.id } : { projectId, url, authHeader };
  const invalidAuth = !keep && !clearAuth && Boolean(authName) !== Boolean(authValue);
  async function save() {
    setError(null);
    try {
      const fields = {
        name,
        url,
        enabled: destination?.enabled ?? true,
        authHeader: keep ? ("keep" as const) : authHeader,
      };
      const id = destination?.id ?? createdId;
      if (id) await update.mutateAsync({ ...fields, id });
      else {
        const created = await create.mutateAsync({ ...fields, projectId });
        setCreatedId(created.id);
      }
      await utils.outgoingWebhooks.list.invalidate({ projectId });
      await utils.loop.listDestinations.invalidate({ projectId });
      if (submission.matches()) onClose();
    } catch (e) {
      setError(errorText(e, "Could not save the webhook"));
      throw e;
    }
  }
  return (
    <form
      data-testid="outgoing-webhook-form"
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || invalidAuth) return;
        submission.submit(save);
      }}
    >
      <SettingsRow
        label="Name"
        htmlFor="outgoing-webhook-name"
        description="Shown in the loop channel picker."
      >
        <Input
          {...submission.asyncProps}
          id="outgoing-webhook-name"
          data-testid="outgoing-webhook-name"
          className="w-full sm:w-80"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
          }}
          required
          maxLength={200}
        />
      </SettingsRow>
      <SettingsRow
        label="URL"
        htmlFor="outgoing-webhook-url"
        description="HTTP(S). Private and loopback addresses are refused."
      >
        <Input
          {...submission.asyncProps}
          id="outgoing-webhook-url"
          data-testid="outgoing-webhook-url"
          className="w-full sm:w-80"
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
          }}
          required
          type="url"
          maxLength={8192}
        />
      </SettingsRow>
      <SettingsRow
        label="Auth header name"
        htmlFor="outgoing-webhook-auth-name"
        description="Optional. Sent with every call."
      >
        <Input
          {...submission.asyncProps}
          id="outgoing-webhook-auth-name"
          data-testid="outgoing-webhook-auth-name"
          className="w-full sm:w-80"
          value={authName}
          onChange={(e) => {
            setAuthName(e.target.value);
          }}
          disabled={keep}
          maxLength={256}
        />
      </SettingsRow>
      <SettingsRow
        label="Auth header value"
        htmlFor="outgoing-webhook-auth-value"
        description={
          keep
            ? "Stored — keep unless replaced. Never shown again."
            : "Optional. Write-only — stored, never shown again."
        }
      >
        <div className="flex w-full items-center gap-2 sm:w-80">
          <Input
            {...submission.asyncProps}
            id="outgoing-webhook-auth-value"
            data-testid="outgoing-webhook-auth-value"
            value={authValue}
            type="password"
            autoComplete="new-password"
            placeholder={keep ? "Stored value" : ""}
            maxLength={16384}
            onChange={(e) => {
              setAuthValue(e.target.value);
              setClearAuth(false);
            }}
          />
          {destination?.hasAuthHeader ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                submission.changed();
                setClearAuth(true);
                setAuthName("");
                setAuthValue("");
              }}
            >
              Clear
            </button>
          ) : null}
        </div>
      </SettingsRow>
      <div className="mt-4 flex flex-col gap-2">
        <TestSend
          key={JSON.stringify(testInput)}
          input={testInput}
          disabled={!url || invalidAuth || storedAuthChanged}
          hint={
            storedAuthChanged
              ? "Save first to test with the stored authentication header"
              : undefined
          }
        />
        <p className="text-12 text-[var(--t3)]">Sends a sample payload marked as a test.</p>
      </div>
      {error ? (
        <p role="alert" className="mt-3 text-13 text-destructive">
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        submitLabel="Save"
        submitTestId="outgoing-webhook-save"
        onCancel={onClose}
        pending={pending}
        disabled={!name.trim() || !url || invalidAuth}
      />
    </form>
  );
}

export function ProjectSettingsOutgoingWebhooks({ projectId }: { projectId: string }) {
  const query = trpc.outgoingWebhooks.list.useQuery({ projectId });
  const capabilities = trpc.directory.integrationCapabilities.useQuery({ projectId });
  const canManage = capabilities.data?.canManage === true;
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const [deleteTarget, setDeleteTarget] = useState<Destination | null>(null);
  const [deleteError, setDeleteError] = useState<{ id: string; message: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteDialog = useRef<HTMLDivElement>(null);
  const remove = trpc.outgoingWebhooks.delete.useMutation();
  async function refresh() {
    await utils.outgoingWebhooks.list.invalidate({ projectId });
    await utils.loop.listDestinations.invalidate({ projectId });
  }
  function edit(destination: Destination | null) {
    subview?.open({
      title: destination ? "Edit outgoing webhook" : "New outgoing webhook",
      subtitle: "Integrations",
      content: (
        <WebhookForm
          projectId={projectId}
          destination={destination}
          onClose={() => {
            subview.close();
          }}
        />
      ),
    });
  }
  async function deleteDestination() {
    if (!deleteTarget || deleting) return;
    const { id } = deleteTarget;
    setDeleteError(null);
    setDeleting(true);
    try {
      await remove.mutateAsync({ id });
      await refresh();
      setDeleteTarget(null);
    } catch (error) {
      const message = errorText(error, "Could not delete the webhook");
      if (actionSurfaceIsVisible(deleteDialog.current)) setDeleteError({ id, message });
      else toast.error(message);
    } finally {
      setDeleting(false);
    }
  }
  const columns = [
    { key: "name", label: "Name", className: canManage ? "w-[24%]" : "w-1/2" },
    { key: "url", label: "URL" },
    ...(canManage
      ? [
          { key: "auth", label: "Auth header", className: "w-28" },
          { key: "delivery", label: "Last delivery", className: "w-28" },
          { key: "actions", label: "", className: "w-36" },
        ]
      : []),
  ];
  return (
    <SettingsSection
      title="Outgoing webhooks"
      description="Destinations loops can add as channels. JSON payload: task ref, message text, Result on close."
      data-testid="outgoing-webhooks"
      action={
        canManage ? (
          <SettingsAddButton
            label="Add outgoing webhook"
            data-testid="outgoing-webhook-add"
            onClick={() => {
              edit(null);
            }}
          />
        ) : undefined
      }
    >
      {query.error ? (
        <p role="alert" className="text-13 text-destructive">
          {query.error.message}
        </p>
      ) : null}
      {query.isLoading ? (
        <SettingsLoading />
      ) : (
        <SettingsTable columns={columns} className={LOOP_CARD_TABLE}>
          {query.data?.destinations.map((destination) => (
            <TableRow key={destination.id} data-testid={`outgoing-webhook-row-${destination.id}`}>
              <TableCell className="whitespace-normal @max-[51rem]/settings:col-span-2">
                <span className="block break-words">{destination.name}</span>
                {canManage && !destination.enabled ? (
                  <span className="ml-2 text-12 text-[var(--t3)]">Disabled</span>
                ) : null}
              </TableCell>
              <TableCell
                className="whitespace-normal break-all text-12 @max-[51rem]/settings:col-span-2"
                title={canManage ? destination.url : destination.host}
              >
                {canManage ? destination.url : destination.host}
              </TableCell>
              {canManage ? (
                <>
                  <TableCell className="whitespace-normal text-12">
                    <span className="block text-t3 @min-[51rem]/settings:hidden">Auth header</span>
                    <span
                      className="block truncate"
                      title={destination.authHeaderName ?? undefined}
                    >
                      {destination.authHeaderName ?? "—"}
                    </span>
                  </TableCell>
                  <TableCell
                    className={
                      destination.lastDelivery?.status === "failed"
                        ? "text-destructive"
                        : "text-[var(--t3)]"
                    }
                  >
                    <span className="mr-1 text-t3 @min-[51rem]/settings:hidden">Last delivery</span>
                    {destination.lastDelivery
                      ? `${destination.lastDelivery.status} · ${formatDistanceToNow(destination.lastDelivery.at, { addSuffix: true })}`
                      : "Never"}
                  </TableCell>
                  <TableCell className="@max-[51rem]/settings:col-span-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <TestSend input={{ id: destination.id }} compact />
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          className="btn btn-ghost shrink-0"
                          aria-label={`Actions for ${destination.name}`}
                        >
                          <MoreHorizontal className="size-4" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={() => {
                              edit(destination);
                            }}
                          >
                            <Pencil />
                            Edit
                          </DropdownMenuItem>
                          <WebhookEnabledItem projectId={projectId} destination={destination} />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => {
                              setDeleteError(null);
                              setDeleteTarget(destination);
                            }}
                          >
                            <Trash2 />
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </TableCell>
                </>
              ) : null}
            </TableRow>
          ))}
          {query.data?.destinations.length === 0 ? (
            <TableRow>
              <TableCell colSpan={columns.length} className="text-[var(--t3)]">
                No outgoing webhooks
              </TableCell>
            </TableRow>
          ) : null}
        </SettingsTable>
      )}
      {canManage && query.data ? (
        <details className="mt-3 text-12 text-[var(--t3)]">
          <summary className="cursor-pointer">Payload format</summary>
          <p className="mt-2">{query.data.receiverContract}</p>
        </details>
      ) : null}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (open || deleting) return;
          setDeleteError(null);
          setDeleteTarget(null);
        }}
      >
        <AlertDialogContent ref={deleteDialog}>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete outgoing webhook?</AlertDialogTitle>
            <AlertDialogDescription>
              Loops using {deleteTarget?.name} will no longer be able to deliver to this
              destination.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && deleteError.id === deleteTarget?.id ? (
            <p
              role="alert"
              className="text-13 text-destructive"
              data-testid="outgoing-webhook-delete-error"
            >
              {deleteError.message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                void deleteDestination();
              }}
            >
              <PendingIcon pending={deleting} icon={Trash2} />
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

function WebhookEnabledItem({
  projectId,
  destination,
}: {
  projectId: string;
  destination: Destination;
}) {
  const utils = trpc.useUtils();
  const input = { projectId };
  const source = useSettingSource(
    getQueryKey(trpc.outgoingWebhooks.list, input, "query"),
    () =>
      utils.outgoingWebhooks.list
        .getData(input)
        ?.destinations.find((row) => row.id === destination.id)?.enabled,
  );
  const update = trpc.outgoingWebhooks.update.useMutation({
    onSuccess: () => {
      void utils.loop.listDestinations.invalidate({ projectId });
    },
  });
  const enabled = useAsyncControl({
    key: `${projectId}:${destination.id}:enabled`,
    value: destination.enabled,
    ...source,
    commit: (next) => {
      const latest =
        utils.outgoingWebhooks.list
          .getData(input)
          ?.destinations.find((row) => row.id === destination.id) ?? destination;
      if (!latest.url) throw new Error("This destination has no URL.");
      return update.mutateAsync({
        id: latest.id,
        name: latest.name,
        url: latest.url,
        enabled: next,
        authHeader: "keep",
      });
    },
  });
  return (
    <DropdownMenuItem
      closeOnClick={false}
      {...enabled.asyncProps}
      disabled={!destination.url}
      onClick={() => {
        void enabled.set((shown) => !shown);
      }}
    >
      {enabled.value ? <PowerOff /> : <Power />}
      {enabled.value ? "Disable" : "Enable"}
    </DropdownMenuItem>
  );
}
