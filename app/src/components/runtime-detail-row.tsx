"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { MoreHorizontal, Pencil, Trash2 } from "lucide-react";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { errorText } from "@/lib/error-text";
import {
  isRuntimeToolchainTool,
  isRuntimeToolchainVersion,
  RUNTIME_TOOLCHAINS_MAX,
  runtimeToolchainVersionsUrl,
  type RuntimeToolchain,
} from "@/lib/runtime-toolchains";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { runtimeEnvBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";

import { useEffect, useRef, useState } from "react";
import { format } from "date-fns";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { Input } from "@/components/ui/input";
import { FieldError } from "@/components/ui/field-error";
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
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  type SettingsTableColumn,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";

const TOOLCHAIN_DESCRIPTION = (
  <>
    Tools installed with mise for every agent on this runtime.
    <br />
    Applied on next restart. A project&apos;s <code>.mise.toml</code> and agent mise settings take
    precedence; commands the image provides outside mise, such as agent CLIs, keep their version.
  </>
);

function toolchainLabel({ tool, version }: RuntimeToolchain): string {
  return `${tool}@${version}`;
}

export function RuntimeToolchainsSection({
  toolchains,
  canManage,
  disabled = false,
  variant,
  needsUpdate,
  confidential,
  installFailure,
  onEdit,
  onRemove,
}: {
  toolchains: readonly RuntimeToolchain[];
  canManage: boolean;
  disabled?: boolean;
  variant?: "section" | "sub";
  needsUpdate?: boolean;
  confidential?: boolean;
  installFailure?: {
    finishedAt: Date | null;
    error: string | null;
    errorTail: string | null;
  };
  onEdit: (row: RuntimeToolchain | null) => void;
  onRemove: (row: RuntimeToolchain) => Promise<void> | void;
}) {
  const [target, setTarget] = useState<RuntimeToolchain | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const deleting = useRef(false);
  const atLimit = toolchains.length >= RUNTIME_TOOLCHAINS_MAX;
  const capReason = `A runtime may have at most ${String(RUNTIME_TOOLCHAINS_MAX)} toolchains.`;
  const columns: SettingsTableColumn[] = [
    { key: "tool", label: "Tool", className: "w-[29%]" },
    { key: "version", label: "Version" },
    ...(canManage ? [{ key: "actions", label: "", className: "w-12" }] : []),
  ];

  async function remove(row: RuntimeToolchain) {
    if (deleting.current) return;
    deleting.current = true;
    setPending(true);
    setError(undefined);
    try {
      await onRemove(row);
      setTarget(null);
    } catch (caught) {
      setError(errorText(caught, "Could not delete toolchain"));
    } finally {
      deleting.current = false;
      setPending(false);
    }
  }

  return (
    <SettingsSection
      variant={variant}
      title="Toolchains"
      description={TOOLCHAIN_DESCRIPTION}
      data-testid="runtime-toolchains"
      action={
        canManage ? (
          <span title={atLimit ? capReason : undefined}>
            <SettingsAddButton
              label="Add toolchain"
              data-testid="runtime-toolchain-add"
              disabled={disabled || atLimit}
              onClick={() => {
                onEdit(null);
              }}
            />
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-2">
        {!canManage ? (
          <p className="text-12 text-t3">You do not have permission to change runtime toolchains</p>
        ) : null}
        {needsUpdate ? (
          <p
            role="status"
            className="rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-t1"
            data-testid="runtime-toolchains-update-notice"
          >
            Runtime needs an update to apply toolchains
          </p>
        ) : null}
        {confidential ? (
          <p
            role="status"
            className="rounded-8 bg-[var(--tone-attention-soft)] p-3 text-13 text-t1"
            data-testid="runtime-toolchains-confidential"
          >
            Tools installed by the runtime are not covered by attestation (HOST_DATA)
          </p>
        ) : null}
        {installFailure ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-13 text-destructive"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <p className="font-semibold">Toolchain install failed</p>
              {installFailure.finishedAt ? (
                <time
                  dateTime={installFailure.finishedAt.toISOString()}
                  className="text-12 text-t3"
                >
                  {format(installFailure.finishedAt, "PPp")}
                </time>
              ) : null}
            </div>
            {installFailure.error ? (
              <p className="mt-1 break-words">{installFailure.error}</p>
            ) : null}
            {installFailure.errorTail ? (
              <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-background p-3 font-mono text-12 text-t1">
                {installFailure.errorTail}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
      <SettingsTable columns={columns}>
        {toolchains.map((row) => {
          const label = toolchainLabel(row);
          return (
            <TableRow key={label} data-testid={`runtime-toolchain-row-${label}`}>
              <TableCell className="break-all whitespace-normal">{row.tool}</TableCell>
              <TableCell className="break-all whitespace-normal text-12">{row.version}</TableCell>
              {canManage ? (
                <TableCell>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      className="btn btn-ghost shrink-0"
                      aria-label={`Actions for ${label}`}
                      disabled={disabled}
                    >
                      <MoreHorizontal className="size-4" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onClick={() => {
                          onEdit(row);
                        }}
                      >
                        <Pencil />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onClick={() => {
                          setError(undefined);
                          setTarget(row);
                        }}
                      >
                        <Trash2 />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </TableCell>
              ) : null}
            </TableRow>
          );
        })}
        {toolchains.length === 0 ? (
          <TableRow>
            <TableCell colSpan={columns.length} className="text-t3">
              No toolchains.
            </TableCell>
          </TableRow>
        ) : null}
      </SettingsTable>
      {canManage && toolchains.length > 0 ? (
        <p className="pt-2 pl-2 text-12 text-t3">
          {toolchains.length} / {RUNTIME_TOOLCHAINS_MAX} tools
        </p>
      ) : null}
      <AlertDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open && !deleting.current) setTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Delete toolchain {target && toolchainLabel(target)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              It will be removed from this runtime&apos;s toolchain configuration.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="text-13 text-destructive">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              type="button"
              disabled={pending}
              onClick={(event) => {
                event.preventDefault();
                if (target) void remove(target);
              }}
            >
              <PendingIcon pending={pending} icon={Trash2} />
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

const TOOLCHAIN_SEARCH_DEBOUNCE_MS = 200;

export function RuntimeToolchainForm({
  runtimeKey,
  toolchain,
  onSave,
  onClose,
}: {
  runtimeKey: string;
  toolchain: RuntimeToolchain | null;
  onSave: (next: RuntimeToolchain, previous: RuntimeToolchain | null) => Promise<void> | void;
  onClose: () => void;
}) {
  const [saved, setSaved] = useState(toolchain);
  const [tool, setTool] = useState(toolchain?.tool ?? "");
  const [backend, setBackend] = useState<string | null>(null);
  const [version, setVersion] = useState(toolchain?.version ?? "");
  const [error, setError] = useState<string>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const submission = useEditorSubmission(
    `toolchain:${runtimeKey}:${toolchain ? toolchainLabel(toolchain) : "new"}`,
  );
  const pending = submission.asyncProps["data-async"] === "saving";
  const search = useDebouncedValue(query.trim(), TOOLCHAIN_SEARCH_DEBOUNCE_MS);
  const searchResult = trpc.runtime.searchToolchainRegistry.useQuery(
    { query: search },
    { enabled: !saved && open },
  );
  const toolDetails = trpc.runtime.searchToolchainRegistry.useQuery(
    { query: tool },
    { enabled: !!saved && !backend && !tool.includes(":") },
  );
  const matches = query.trim() === search ? (searchResult.data ?? []) : [];
  const explicitTool =
    search.includes(":") && isRuntimeToolchainTool(search) && search === query.trim()
      ? { name: search, description: "Use this backend tool", backend: search }
      : null;
  const options = explicitTool ? [explicitTool, ...matches.slice(0, 19)] : matches;
  const backendSpec =
    backend ?? toolDetails.data?.find((match) => match.name === tool)?.backend ?? tool;
  const exact = isRuntimeToolchainVersion(version);
  const invalidVersion = version.length > 0 && !exact;
  const canSave = tool !== "" && exact && saved?.version !== version;

  function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !canSave) return;
    setError(undefined);
    submission.submit(async () => {
      const next = { tool, version };
      try {
        await onSave(next, saved);
        setSaved(next);
        if (mounted.current && submission.matches()) onClose();
      } catch (caught) {
        setError(errorText(caught, "Could not save toolchain"));
        throw caught;
      }
    });
  }

  return (
    <form data-testid="runtime-toolchain-form" onSubmit={submit}>
      <SettingsRow label="Tool" htmlFor={saved ? undefined : "runtime-toolchain-tool"}>
        {saved ? (
          <span className="w-full break-all text-14 sm:w-80" data-testid="runtime-toolchain-tool">
            {tool}
          </span>
        ) : (
          <Combobox
            items={options.map((option) => option.name)}
            filter={null}
            value={tool || null}
            disabled={pending}
            open={open}
            onOpenChange={(next) => {
              setOpen(next);
              if (!next) setQuery("");
            }}
            inputValue={query}
            onInputValueChange={setQuery}
            onValueChange={(next) => {
              const selected = options.find((option) => option.name === next);
              if (!selected) return;
              submission.changed();
              setTool(selected.name);
              setBackend(selected.backend);
            }}
          >
            <ComboboxTrigger
              id="runtime-toolchain-tool"
              aria-label="Tool"
              data-testid="runtime-toolchain-tool"
              className="w-full min-w-0 sm:w-80"
            >
              {tool ? (
                <span className="truncate">{tool}</span>
              ) : (
                <span className="truncate text-t3">Search mise registry…</span>
              )}
            </ComboboxTrigger>
            <ComboboxContent className="w-[min(92vw,var(--anchor-width))]">
              <ComboboxInput
                aria-label="Search mise registry"
                placeholder="Search mise registry…"
                maxLength={256}
              />
              <ComboboxEmpty>
                {searchResult.isError
                  ? "Could not search the registry."
                  : searchResult.isFetching || query.trim() !== search
                    ? "Searching…"
                    : "No tools match."}
              </ComboboxEmpty>
              <ComboboxList>
                {(name: string) => (
                  <ComboboxItem key={name} value={name}>
                    <span className="flex min-w-0 flex-col">
                      <span>{name}</span>
                      <span className="shead-desc">
                        {options.find((option) => option.name === name)?.description}
                      </span>
                    </span>
                  </ComboboxItem>
                )}
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        )}
      </SettingsRow>
      <SettingsRow label="Version" htmlFor="runtime-toolchain-version" className="items-start">
        <div className="flex w-full min-w-0 flex-col gap-1 sm:w-80">
          <Input
            {...submission.asyncProps}
            id="runtime-toolchain-version"
            data-testid="runtime-toolchain-version"
            value={version}
            placeholder="22.11.0"
            maxLength={64}
            aria-invalid={invalidVersion}
            aria-describedby={
              invalidVersion
                ? "runtime-toolchain-version-help runtime-toolchain-version-error"
                : "runtime-toolchain-version-help"
            }
            onChange={(event) => {
              submission.changed();
              setVersion(event.target.value);
            }}
          />
          <div id="runtime-toolchain-version-help" className="text-12 text-t3">
            <p>
              Exact version, e.g. 22.11.0. Installation fails if it doesn&apos;t exist. ·{" "}
              <a
                href={runtimeToolchainVersionsUrl(backendSpec)}
                rel="noopener noreferrer"
                target="_blank"
                className="text-t1 underline underline-offset-2"
              >
                Find versions
              </a>
            </p>
            {tool ? (
              <p>
                or run <code className="break-all">mise ls-remote {tool}</code>
              </p>
            ) : null}
          </div>
          {invalidVersion ? (
            <p
              id="runtime-toolchain-version-error"
              role="alert"
              className="text-12 text-destructive"
            >
              Use an exact version like 22.11.0
            </p>
          ) : null}
        </div>
      </SettingsRow>
      {error ? (
        <p role="alert" className="mt-3 text-13 text-destructive">
          {error}
        </p>
      ) : null}
      <SettingsFormActions
        onCancel={onClose}
        submitLabel="Save"
        submitTestId="runtime-toolchain-save"
        pending={pending}
        disabled={!canSave}
      />
    </form>
  );
}

/** Server-side rule, mirrored so a bad name is caught before the round-trip. */
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

interface RuntimeEnvRow {
  name: string;
  last4: string | null;
}

function maskedValue(row: RuntimeEnvRow): string {
  return `••••${row.last4 ?? ""}`;
}

export function RuntimeEnvironmentSection({
  runtimeId,
  runtimeName,
  accountId,
  env,
  canManage,
  onSaved,
}: {
  runtimeId: string;
  runtimeName: string;
  accountId: string;
  env: readonly RuntimeEnvRow[];
  canManage: boolean;
  onSaved: () => Promise<void>;
}) {
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const remove = trpc.runtime.deleteEnvVar.useMutation();
  const columns: SettingsTableColumn[] = [
    { key: "name", label: "Name" },
    { key: "value", label: "Value" },
  ];
  if (canManage) columns.push({ key: "actions", label: "", align: "end" });
  async function refresh() {
    await Promise.all([onSaved(), utils.runtime.opencodeProviders.invalidate({ runtimeId })]);
  }
  function open(previous: RuntimeEnvRow | null) {
    if (!subview || !canManage) return;
    const id = subview.push({
      title: previous ? "Edit environment variable" : "Add environment variable",
      subtitle: runtimeName,
      content: (
        <RuntimeEnvVarForm
          runtimeId={runtimeId}
          accountId={accountId}
          previous={previous}
          existing={env.map(({ name }) => name)}
          onSaved={refresh}
          onClose={() => {
            subview.pop(id);
          }}
        />
      ),
    });
  }
  return (
    <SettingsSection
      variant="sub"
      title="Environment"
      description="Variables passed to agents started on this runtime."
      action={
        canManage ? (
          <SettingsAddButton
            label="Add variable"
            data-testid="runtime-env-add"
            onClick={() => {
              open(null);
            }}
          />
        ) : undefined
      }
    >
      <SettingsTable columns={columns}>
        {env.map((row) => (
          <TableRow key={row.name} data-testid={`runtime-env-row-${row.name}`}>
            <TableCell className="break-all whitespace-normal font-mono">{row.name}</TableCell>
            <TableCell className="font-mono text-t3">{maskedValue(row)}</TableCell>
            {canManage ? (
              <TableCell className="text-end">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    className="btn btn-ghost"
                    aria-label={`Actions for ${row.name}`}
                  >
                    <MoreHorizontal className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onClick={() => {
                        open(row);
                      }}
                    >
                      <Pencil />
                      Edit
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      variant="destructive"
                      onClick={() => {
                        setDeleteTarget(row.name);
                      }}
                    >
                      <Trash2 />
                      Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </SettingsTable>
      {env.length === 0 ? <p className="text-13 text-t3">No environment variables.</p> : null}
      <AlertDialog
        open={canManage && deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete environment variable {deleteTarget}?</AlertDialogTitle>
            <AlertDialogDescription>
              New agents started on this runtime will no longer receive it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={remove.isPending}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget === null || !canManage || remove.isPending) return;
                void (async () => {
                  try {
                    await remove.mutateAsync({ runtimeId, key: deleteTarget });
                    setDeleteTarget(null);
                    await refresh();
                  } catch (error) {
                    toast.error(errorText(error, "Could not remove environment variable"));
                  }
                })();
              }}
            >
              <PendingIcon pending={remove.isPending} icon={Trash2} /> Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}

export function RuntimeEnvVarForm({
  runtimeId,
  accountId,
  previous,
  existing,
  onSaved,
  onClose,
}: {
  runtimeId: string;
  accountId: string;
  previous: RuntimeEnvRow | null;
  existing: readonly string[];
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const utils = trpc.useUtils();
  const set = trpc.runtime.setEnvVar.useMutation();
  const submission = useEditorSubmission(`runtime-env:${runtimeId}:${previous?.name ?? "add"}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const [storedRow, setStoredRow] = useState(previous);
  const [name, setName] = useState(previous?.name ?? "");
  const [value, setValue] = useState("");
  const key = name.trim();
  const valid = key.length <= 256 && ENV_KEY_REGEX.test(key);
  const duplicate = storedRow === null && existing.includes(key);
  const nameError = duplicate
    ? "A variable with this name already exists."
    : key && !valid
      ? "Use letters, numbers, and underscores. Do not start with a number."
      : null;
  const fieldRow = "grid grid-cols-1 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] sm:gap-4";

  return (
    <form
      className="settings-col flex flex-col"
      data-testid="runtime-env-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || duplicate || pending) return;
        if (value === "") {
          if (storedRow !== null) onClose();
          return;
        }
        submission.submit(async () => {
          try {
            const publicKey = await getVerifiedSealingKey(
              await utils.runtime.envSealingKey.fetch({ runtimeId }),
              { accountId },
            );
            const envelope = await sealSecret(
              publicKey.publicKey,
              publicKey.kid,
              value,
              runtimeEnvBinding(key),
            );
            const last4 = computeLast4(value);
            await set.mutateAsync({ runtimeId, key, value: { envelope, last4 } });
            setStoredRow({ name: key, last4 });
            setValue((current) => (current === value ? "" : current));
            await onSaved();
            if (submission.matches()) onClose();
          } catch (error) {
            toast.error(errorText(error, "Could not save environment variable"));
            throw error;
          }
        });
      }}
    >
      <SettingsRow label="Name" htmlFor="runtime-env-name" className={fieldRow}>
        <div className="min-w-0">
          <Input
            {...submission.asyncProps}
            id="runtime-env-name"
            value={name}
            readOnly={storedRow !== null || pending}
            onChange={(event) => {
              if (storedRow !== null || pending) return;
              submission.changed();
              setName(event.target.value);
            }}
            placeholder="API_TOKEN"
            className="font-mono"
            maxLength={256}
            spellCheck={false}
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? "runtime-env-name-error" : undefined}
          />
          <FieldError id="runtime-env-name-error" message={nameError} />
        </div>
      </SettingsRow>
      <SettingsRow
        label="Value"
        htmlFor="runtime-env-value"
        className={fieldRow}
        description={
          storedRow === null
            ? "The value is sealed before it leaves your browser."
            : "Leave blank to keep the stored value."
        }
      >
        <Textarea
          {...submission.asyncProps}
          id="runtime-env-value"
          value={value}
          placeholder={storedRow === null ? "Value" : maskedValue(storedRow)}
          onChange={(event) => {
            submission.changed();
            setValue(event.target.value);
          }}
          className="min-w-0 [-webkit-text-security:disc]"
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
        />
      </SettingsRow>
      <SettingsFormActions
        submitLabel="Save"
        submitTestId="runtime-env-submit"
        pending={pending}
        disabled={!valid || duplicate || (storedRow === null && value === "")}
        onCancel={() => {
          submission.changed();
          onClose();
        }}
      />
    </form>
  );
}
