"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2, X, Check, LogIn, LogOut, MoreHorizontal } from "lucide-react";

import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { errorText } from "@/lib/error-text";
import { sealSecret, type SealedEnvelope } from "@/lib/sealed-secret";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { Spinner } from "@/components/ui/spinner";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { SettingsAddButton, SettingsSection, SettingsTable } from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import type {
  OpencodeAuthMutationResult,
  OpencodeLogin,
  OpencodeProviderRow,
  OpencodeWriter,
} from "@/server/runtime/protocol";

/**
 * Settings view for the opencode credentials on one runtime host.
 *
 * Credentials live in the host's `auth.json` and nothing is persisted control
 * plane side, so this view reads back only `{provider, connected, type,
 * source}`. All 221 catalog providers are listed, connected ones first, with
 * a search filter — the 10 that declare login methods are not the only ones
 * that take a credential, and picking one out of 221 is a search problem.
 */

type Method = OpencodeProviderRow["methods"][number];
type Prompt = Method["prompts"][number];

/**
 * The shapes a mutation can answer with other than success. Derived from the
 * protocol union rather than restated, so an arm added there is a type error
 * here instead of a branch that renders nothing.
 */
/// How often an open `auto` session asks the runtime whether it resolved.
const OAUTH_POLL_MS = 3_000;

export type Blocked = Exclude<OpencodeAuthMutationResult, { status: "ok" }>;

/**
 * Rows a search box shows. The runtime already returns them connected-first
 * and then alphabetical, and that order is kept: the handful a user has set
 * up is what they came for.
 */
export function providerRowsMatching(
  rows: readonly OpencodeProviderRow[] | undefined,
  search: string,
): readonly OpencodeProviderRow[] {
  if (!rows) return [];
  const needle = search.trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter(
    (row) => row.id.toLowerCase().includes(needle) || row.name.toLowerCase().includes(needle),
  );
}

/**
 * Whether this provider has an `auth.json` entry a logout could remove.
 *
 * Deleting an entry a provider never had would change nothing, and offering
 * it anyway reads as "this will disconnect the provider" — which an
 * environment variable makes false.
 */
export function canLogout(row: OpencodeProviderRow, readOnly: boolean): boolean {
  return !readOnly && (row.source === "file" || row.source === "both");
}

const SOURCE_LABEL: Record<OpencodeProviderRow["source"], string> = {
  file: "auth.json",
  env: "environment variable",
  both: "auth.json + environment",
  authContent: "OPENCODE_AUTH_CONTENT",
  none: "not configured",
};

export function RuntimeOpencodeAuthSection({
  runtimeId,
  accountId,
  runtimeName,
  canManage,
  live,
}: {
  runtimeId: string;
  accountId: string;
  runtimeName: string;
  canManage: boolean;
  live: boolean;
}) {
  const subview = useSettingsSubview();
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [loggingOut, setLoggingOut] = useState<string | null>(null);
  const enabled = canManage && live;
  const providers = trpc.runtime.opencodeProviders.useQuery(
    { runtimeId },
    {
      enabled,
      refetchOnWindowFocus: true,
      staleTime: 0,
    },
  );
  const logout = trpc.runtime.opencodeLogout.useMutation();
  const utils = trpc.useUtils();
  const data = enabled ? providers.data : undefined;
  const authContent = data?.authContent ?? null;
  const login = data?.login ?? null;
  const readOnly = authContent !== null;
  const rows = data?.providers.filter((row) => row.connected) ?? [];
  const refresh = () => utils.runtime.opencodeProviders.invalidate({ runtimeId });

  function openConnect() {
    if (!subview || !enabled || !data || readOnly) return;
    const id = subview.push({
      title: "Add OpenCode provider",
      subtitle: runtimeName,
      content: (
        <OpencodeConnectSubview
          runtimeId={runtimeId}
          accountId={accountId}
          rows={data.providers}
          login={login}
          onChanged={() => {
            void refresh();
            subview.pop(id);
          }}
          onClose={() => {
            void refresh();
            subview.pop(id);
          }}
          onRefresh={refresh}
        />
      ),
    });
  }

  async function runLogout(provider: string) {
    if (!enabled || readOnly) return;
    setLoggingOut(provider);
    try {
      const result = await logout.mutateAsync({ runtimeId, provider });
      if (result.status === "ok") {
        toast.success(`Signed out of ${provider}`);
        setBlocked(null);
        await refresh();
      } else {
        setBlocked(result);
      }
    } catch (error) {
      toast.error(errorText(error, "Could not sign out"));
    } finally {
      setLoggingOut(null);
    }
  }

  return (
    <SettingsSection
      variant="sub"
      title="OpenCode Auth"
      action={
        canManage ? (
          <SettingsAddButton
            label="Add provider"
            data-testid="runtime-opencode-add"
            disabled={!enabled || !data || readOnly}
            onClick={openConnect}
          />
        ) : undefined
      }
    >
      {!enabled ? (
        <p role="status" className="text-13 text-t3" data-testid="runtime-opencode-unavailable">
          {!canManage
            ? "You do not have permission to manage OpenCode credentials."
            : "Connect this runtime to manage its OpenCode credentials."}
        </p>
      ) : (
        <>
          {authContent ? (
            <div
              className="rounded-[var(--radius-8)] border border-[var(--tone-attention)]/30 bg-[var(--tone-attention-soft)] p-3 text-13 text-[var(--t2)]"
              data-testid="opencode-auth-content-notice"
            >
              <p className="font-medium text-[var(--t1)]">
                Credentials come from OPENCODE_AUTH_CONTENT
              </p>
              <p className="mt-1">
                That variable replaces the whole credential store when opencode reads it, so writing{" "}
                <code>auth.json</code> here would change nothing an agent sees. Remove{" "}
                <code>OPENCODE_AUTH_CONTENT</code> from this runtime&rsquo;s Env to manage
                credentials from here.
              </p>
              {authContent.parseError ? (
                <p className="mt-1 text-[var(--tone-error)]">
                  The variable is set but does not parse ({authContent.parseError}), so opencode
                  sees no credentials at all.
                </p>
              ) : authContent.providers.length > 0 ? (
                <p className="mt-1">It supplies: {authContent.providers.join(", ")}.</p>
              ) : null}
            </div>
          ) : null}

          {login ? (
            <LoginInFlightNotice login={login} runtimeId={runtimeId} onCancelled={refresh} />
          ) : null}
          {blocked ? (
            <OpencodeWriterNotice
              blocked={blocked}
              runtimeId={runtimeId}
              onCleared={() => {
                setBlocked(null);
              }}
            />
          ) : null}
          {providers.isPending ? (
            <div className="flex items-center gap-2 text-13 text-t3">
              <Spinner className="size-4" /> Asking {runtimeName} for its providers&hellip;
            </div>
          ) : providers.error ? (
            <p role="alert" className="text-13 text-[var(--tone-error)]">
              {providers.error.message}
            </p>
          ) : (
            <>
              <SettingsTable
                columns={[
                  { key: "provider", label: "Provider" },
                  { key: "method", label: "Method" },
                  { key: "status", label: "Status" },
                  { key: "actions", label: "", align: "end" },
                ]}
              >
                {rows.map((row) => (
                  <ProviderRow
                    key={row.id}
                    row={row}
                    readOnly={readOnly}
                    busy={loggingOut !== null}
                    onLogout={() => {
                      void runLogout(row.id);
                    }}
                  />
                ))}
              </SettingsTable>
              {rows.length === 0 ? (
                <p className="text-13 text-t3">No providers connected.</p>
              ) : null}
            </>
          )}
        </>
      )}
    </SettingsSection>
  );
}

function OpencodeWriterNotice({
  blocked,
  runtimeId,
  onCleared,
}: {
  blocked: Blocked;
  runtimeId: string;
  onCleared: () => void;
}) {
  const [clearTarget, setClearTarget] = useState<OpencodeWriter | null>(null);
  const clearWriter = trpc.runtime.clearOpencodeWriter.useMutation();
  return (
    <>
      <BlockedNotice blocked={blocked} onClear={setClearTarget} />
      {clearTarget ? (
        <div
          className="rounded-[var(--radius-8)] border border-[var(--tone-error)]/30 bg-[var(--tone-error)]/5 p-3 text-13"
          data-testid="opencode-auth-clear-writer-confirm"
        >
          <p className="font-medium text-[var(--t1)]">
            Forget agent {clearTarget.agentId} on runtime {clearTarget.runtimeId}?
          </p>
          <p className="mt-1 text-[var(--t2)]">
            unc cannot tell whether that opencode process is still running. If it is, and it
            refreshes an OAuth token after this, writing credentials from here can revert the
            refreshed token and cost a re-login for that provider. Stop the agent instead when you
            can.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              className="btn btn-danger"
              disabled={clearWriter.isPending}
              onClick={() => {
                void (async () => {
                  try {
                    const result = await clearWriter.mutateAsync({
                      runtimeId,
                      entryId: clearTarget.entryId,
                    });
                    if (result.outcome === "alive") {
                      toast.error("That agent is running, so nothing was forgotten");
                    } else {
                      toast.success("Writer forgotten");
                      onCleared();
                    }
                    setClearTarget(null);
                  } catch (error) {
                    toast.error(errorText(error, "Could not forget it"));
                  }
                })();
              }}
            >
              <PendingIcon pending={clearWriter.isPending} icon={Trash2} className="size-3.5" />
              Forget it
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setClearTarget(null);
              }}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : null}
    </>
  );
}

function OpencodeConnectSubview({
  runtimeId,
  accountId,
  rows,
  login,
  onChanged,
  onClose,
  onRefresh,
}: {
  runtimeId: string;
  accountId: string;
  rows: readonly OpencodeProviderRow[];
  login: OpencodeLogin | null;
  onChanged: () => void;
  onClose: () => void;
  onRefresh: () => Promise<void>;
}) {
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState<string | null>(login?.provider ?? null);
  const [activeLogin, setActiveLogin] = useState(login);
  const [blocked, setBlocked] = useState<Blocked | null>(null);
  const [cancelGeneration, setCancelGeneration] = useState(0);
  const selected = rows.find(({ id }) => id === provider);
  const matches = providerRowsMatching(rows, search);
  return (
    <div className="settings-col flex flex-col gap-3" data-testid="runtime-opencode-auth-dialog">
      {activeLogin ? (
        <LoginInFlightNotice
          login={activeLogin}
          runtimeId={runtimeId}
          onCancelled={async () => {
            setActiveLogin(null);
            setCancelGeneration((current) => current + 1);
            await onRefresh();
          }}
        />
      ) : null}
      {blocked ? (
        <OpencodeWriterNotice
          blocked={blocked}
          runtimeId={runtimeId}
          onCleared={() => {
            setBlocked(null);
          }}
        />
      ) : null}
      {selected ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <p className="font-medium">{selected.name}</p>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setProvider(null);
                setBlocked(null);
              }}
            >
              Change provider
            </button>
          </div>
          <ConnectForm
            key={selected.id}
            row={selected}
            runtimeId={runtimeId}
            sealingAccountId={accountId}
            resume={activeLogin?.provider === selected.id ? activeLogin : null}
            cancelGeneration={cancelGeneration}
            onBlocked={setBlocked}
            onChanged={onChanged}
          />
        </div>
      ) : (
        <>
          <input
            className="field"
            value={search}
            placeholder="Search providers"
            aria-label="Search OpenCode providers"
            data-testid="opencode-auth-search"
            onChange={(event) => {
              setSearch(event.target.value);
            }}
          />
          <ul
            className="max-h-72 overflow-y-auto divide-y divide-[var(--line)]"
            data-testid="opencode-auth-provider-list"
          >
            {matches.map((row) => (
              <li key={row.id}>
                <button
                  type="button"
                  className="w-full px-2 py-2 text-left hover:bg-[var(--surface-hover)]"
                  data-testid={`opencode-provider-${row.id}`}
                  onClick={() => {
                    setProvider(row.id);
                    setBlocked(null);
                  }}
                >
                  {row.name}
                  <span className="ml-2 text-13 text-t3">{row.id}</span>
                </button>
              </li>
            ))}
            {matches.length === 0 ? (
              <li className="py-3 text-13 text-t3">No providers match your search.</li>
            ) : null}
          </ul>
        </>
      )}
      <div className="flex justify-end">
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

export function BlockedNotice({
  blocked,
  onClear,
}: {
  blocked: Blocked;
  onClear?: (writer: OpencodeWriter) => void;
}) {
  if (blocked.status === "blockedByAuthContent") {
    return (
      <p
        className="rounded-[var(--radius-8)] border border-[var(--tone-attention)]/30 bg-[var(--tone-attention-soft)] p-3 text-13 text-[var(--t2)]"
        data-testid="opencode-auth-blocked"
      >
        OPENCODE_AUTH_CONTENT is set on this runtime, so credentials are read-only here.
      </p>
    );
  }
  if (blocked.status === "blockedByLogin") {
    return (
      <p
        className="rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-13 text-[var(--t2)]"
        data-testid="opencode-auth-blocked"
      >
        {blocked.holder
          ? `A sign-in for ${blocked.holder.provider} is in progress. It ends by writing that provider's credential, so any change made now would be reversed. Cancel it or wait for it to finish.`
          : "Another sign-in is in progress on this host. Wait for it to finish."}
      </p>
    );
  }
  return (
    <div
      className="rounded-[var(--radius-8)] border border-[var(--tone-error)]/30 bg-[var(--tone-error)]/5 p-3 text-13"
      data-testid="opencode-auth-blocked"
    >
      <p className="font-medium text-[var(--t1)]">Credentials cannot be changed right now</p>
      <p className="mt-1 text-[var(--t2)]">
        This store holds an OAuth credential ({blocked.oauthProviders.join(", ")}), and opencode
        rewrites the whole file when it refreshes one of those. Writing over a refresh consumes the
        old token permanently, so these agents have to stop first:
      </p>
      <ul className="mt-2 space-y-1">
        {blocked.writers.map((writer) => (
          <li key={writer.entryId} className="flex items-center gap-2">
            <span className="text-[var(--t1)]">
              agent {writer.agentId} on runtime {writer.runtimeId}
            </span>
            <span className="text-[var(--t3)]">
              {writer.liveness === "alive" ? "running" : "cannot be verified"}
            </span>
            {writer.liveness === "unverifiable" && onClear ? (
              <button
                type="button"
                className="btn btn-ghost"
                data-testid={`opencode-auth-clear-${writer.entryId}`}
                onClick={() => {
                  onClear(writer);
                }}
              >
                Forget it
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {blocked.foreignProcesses > 0 ? (
        <p className="mt-2 text-[var(--t2)]" data-testid="opencode-auth-foreign-writers">
          {blocked.foreignProcesses === 1
            ? "An opencode process started outside unc is also reading this store. Stop it and try again."
            : `${String(blocked.foreignProcesses)} opencode processes started outside unc are also reading this store. Stop them and try again.`}
        </p>
      ) : null}
      {blocked.writers.length === 0 && blocked.foreignProcesses === 0 ? (
        <p className="mt-2 text-[var(--t2)]">Whatever was holding the store has gone. Try again.</p>
      ) : null}
    </div>
  );
}

/// The login the RUNTIME reports, which is the only authority on it.
///
/// A form's own `oauth` state dies with its component, so a reload, a closed
/// row or a remounted panel would otherwise leave a live session invisible:
/// Sign in answers `blockedByLogin` and nothing on screen can finish it or
/// let it go. Both surfaces render this.
export function LoginInFlightNotice({
  login,
  runtimeId,
  onCancelled,
}: {
  login: OpencodeLogin;
  runtimeId: string;
  onCancelled: () => Promise<void>;
}) {
  const cancelOauth = trpc.runtime.cancelOpencodeOauth.useMutation();
  return (
    <div
      className="rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--content)] p-3 text-13"
      data-testid="opencode-auth-login-in-flight"
    >
      <p className="text-[var(--t1)]">
        A sign-in for <span className="font-medium">{login.provider}</span> is in progress.
      </p>
      {login.instructions ? <p className="mt-1 text-[var(--t2)]">{login.instructions}</p> : null}
      <div className="mt-2 flex items-center gap-2">
        {login.url ? (
          <a
            href={login.url}
            target="_blank"
            rel="noreferrer"
            className="btn btn-primary inline-block"
          >
            Open sign-in page
          </a>
        ) : null}
        <button
          type="button"
          className="btn btn-ghost"
          data-testid="opencode-auth-cancel-login"
          disabled={cancelOauth.isPending}
          onClick={() => {
            void (async () => {
              try {
                await cancelOauth.mutateAsync({ runtimeId, provider: login.provider });
                await onCancelled();
              } catch (error) {
                toast.error(errorText(error, "Could not cancel the sign-in"));
              }
            })();
          }}
        >
          <PendingIcon pending={cancelOauth.isPending} icon={X} className="size-3.5" />
          Cancel
        </button>
      </div>
      <p className="mt-2 text-[var(--t3)]">
        Only one sign-in runs at a time, and credential changes wait for it. Cancel to unblock them.
      </p>
    </div>
  );
}

export function ProviderRow({
  row,
  readOnly,
  busy,
  onLogout,
}: {
  row: OpencodeProviderRow;
  readOnly: boolean;
  busy: boolean;
  onLogout: () => void;
}) {
  return (
    <TableRow data-testid={`runtime-opencode-row-${row.id}`}>
      <TableCell className="whitespace-normal">
        <span className="font-medium">{row.name}</span>
        {row.source === "env" && row.envVars.length > 0 ? (
          <p className="mt-1 text-12 text-t3" data-testid={`opencode-env-note-${row.id}`}>
            Connected by {row.envVars.join(", ")} in Environment.
          </p>
        ) : null}
        {row.source === "both" && row.envVars.length > 0 ? (
          <p className="mt-1 text-12 text-t3">
            Signing out leaves {row.envVars.join(", ")} connected through Environment.
          </p>
        ) : null}
      </TableCell>
      <TableCell className="text-t3" data-testid={`opencode-source-${row.id}`}>
        {row.connected ? (
          <>
            <div>
              {row.credentialType === "api"
                ? "API key"
                : row.credentialType === "oauth"
                  ? "OAuth"
                  : row.credentialType === "wellknown"
                    ? "Well-known"
                    : SOURCE_LABEL[row.source]}
            </div>
            {row.credentialType !== null ? (
              <div className="text-12">{SOURCE_LABEL[row.source]}</div>
            ) : null}
          </>
        ) : (
          "—"
        )}
      </TableCell>
      <TableCell>{row.connected ? <span className="chip active">Connected</span> : "—"}</TableCell>
      <TableCell className="text-end">
        {canLogout(row, readOnly) ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              className="btn btn-ghost"
              disabled={busy}
              aria-label={`Actions for ${row.name}`}
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                variant="destructive"
                data-testid={`opencode-logout-${row.id}`}
                onClick={onLogout}
              >
                <LogOut />
                Logout
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

/**
 * The credential form for one provider.
 *
 * 211 of the 221 providers declare no login method at all and take a bare api
 * key, which is exactly what the CLI's own prompt does. The other ten declare
 * methods, each `api` (a key plus its extra prompt fields) or `oauth`.
 */
export function ConnectForm({
  row,
  runtimeId,
  sealingAccountId,
  resume,
  cancelGeneration = 0,
  onBlocked,
  onChanged,
}: {
  row: OpencodeProviderRow;
  runtimeId: string;
  sealingAccountId: string | null;
  /// The runtime's own session for THIS provider, if it has one. What makes
  /// the poll and code controls survive a reload or a remount.
  resume?: OpencodeLogin | null;
  /// Bumped by the parent whenever a login is cancelled. A session this form
  /// started before the bump is gone from the runtime, so it stops showing.
  cancelGeneration?: number;
  onBlocked: (blocked: Blocked) => void;
  onChanged: () => void;
}) {
  const [methodIndex, setMethodIndex] = useState<number | null>(
    row.methods.length === 0 ? null : (row.methods[0]?.index ?? null),
  );
  const [key, setKey] = useState("");
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [code, setCode] = useState("");
  const [oauth, setOauth] = useState<{
    mode: "auto" | "code";
    url: string;
    cancelGenerationAtStart: number;
  } | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const session = activeOauthSession({
    local: oauth,
    resumed: resume ?? null,
    dismissed,
    cancelGeneration,
  });

  const setApiKey = trpc.runtime.setOpencodeApiKey.useMutation();
  const startOauth = trpc.runtime.startOpencodeOauth.useMutation();
  const submitCode = trpc.runtime.submitOpencodeOauthCode.useMutation();
  const utils = trpc.useUtils();
  async function sealFields(
    values: Record<string, string>,
    path: string,
  ): Promise<Record<string, SealedEnvelope>> {
    if (!sealingAccountId) throw new Error("Runtime is not scoped to an account for sealing");
    const fetchedKey = await utils.runtime.authSealingKey.fetch({ runtimeId });
    const key = await getVerifiedSealingKey(fetchedKey, { accountId: sealingAccountId });
    return Object.fromEntries(
      await Promise.all(
        Object.entries(values).map(
          async ([name, value]) =>
            [
              name,
              await sealSecret(key.publicKey, key.kid, value, {
                purpose: "opencode-auth",
                target: row.id,
                label: `${path}.${name}`,
              }),
            ] as const,
        ),
      ),
    );
  }
  async function sealValue(value: string, label: string): Promise<SealedEnvelope> {
    if (!sealingAccountId) throw new Error("Runtime is not scoped to an account for sealing");
    const fetchedKey = await utils.runtime.authSealingKey.fetch({ runtimeId });
    const key = await getVerifiedSealingKey(fetchedKey, { accountId: sealingAccountId });
    return sealSecret(key.publicKey, key.kid, value, {
      purpose: "opencode-auth",
      target: row.id,
      label,
    });
  }

  const method: Method | null =
    methodIndex === null ? null : (row.methods.find((m) => m.index === methodIndex) ?? null);
  const prompts = useMemo(
    () => (method?.prompts ?? []).filter((prompt) => promptApplies(prompt, inputs)),
    [method, inputs],
  );
  const answers = useMemo(() => applicableAnswers(prompts, inputs), [prompts, inputs]);

  // While an `auto` session is pending, ask the runtime whether its background
  // callback has resolved. Kept as an explicit poll rather than a query with a
  // refetch interval: completing a login merges a credential and rewrites the
  // model catalog, which is a mutation.
  const poll = trpc.runtime.pollOpencodeOauth.useMutation();
  const pending =
    setApiKey.isPending || startOauth.isPending || submitCode.isPending || poll.isPending;

  function handleResult(
    result:
      | { status: "ok" }
      | { status: "pending" }
      | { status: "failed"; reason: string }
      | Blocked
      | { status: "loopbackUnsupported"; headlessMethod: { index: number; label: string } | null },
  ): "settled" | "pending" | "retry" {
    switch (result.status) {
      case "ok":
        toast.success(`${row.name} connected`);
        onChanged();
        return "settled";
      case "pending":
        return "pending";
      case "failed":
        setFailure(FAILURE_TEXT[result.reason] ?? result.reason);
        return sessionFate(result);
      case "loopbackUnsupported":
        setFailure(
          result.headlessMethod
            ? `That sign-in expects a browser on the runtime host. Use “${result.headlessMethod.label}” instead.`
            : "That sign-in expects a browser on the runtime host, which unc cannot reach.",
        );
        return "settled";
      default:
        onBlocked(result);
        return sessionFate(result);
    }
  }

  function settle() {
    setOauth(null);
    // The runtime's `login` is only as fresh as the last providers fetch, so
    // a settled session has to be dismissed explicitly or it comes straight
    // back from `resume`.
    setDismissed(true);
  }

  const pollOnce = useCallback(
    async function pollOnce() {
      try {
        const result = await poll.mutateAsync({ runtimeId, provider: row.id });
        if (handleResult(result) === "settled") settle();
      } catch (error) {
        toast.error(errorText(error, "Could not check the sign-in"));
      }
    },
    // `handleResult` closes over this render's state and is re-made every
    // render, so the interval below reads it through the ref instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [poll, runtimeId, row.id],
  );
  const pollRef = useRef(pollOnce);
  pollRef.current = pollOnce;

  // The runtime resolves an `auto` callback in the background, so nothing
  // tells the browser it finished. Poll while the session is open so the user
  // who came back from the provider's tab sees it connected without pressing
  // anything; the button stays for the case where they want it now.
  const autoPending = session?.mode === "auto";
  useEffect(() => {
    if (!autoPending) return;
    const timer = setInterval(() => {
      void pollRef.current();
    }, OAUTH_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [autoPending]);

  return (
    <div className="mt-2 space-y-2 rounded-[var(--radius-8)] border border-[var(--line)] p-2">
      {row.methods.length > 1 ? (
        <div className="flex flex-wrap gap-2">
          {row.methods.map((candidate) => (
            <button
              key={candidate.index}
              type="button"
              className={candidate.index === methodIndex ? "btn btn-primary" : "btn btn-ghost"}
              data-testid={`opencode-method-${row.id}-${String(candidate.index)}`}
              onClick={() => {
                setMethodIndex(candidate.index);
                settle();
                setFailure(null);
              }}
            >
              {candidate.label}
            </button>
          ))}
        </div>
      ) : null}

      {failure ? (
        <p className="text-13 text-[var(--tone-error)]" data-testid={`opencode-failure-${row.id}`}>
          {failure}
        </p>
      ) : null}

      {session ? (
        <div className="space-y-2 text-13">
          <a
            href={session.url}
            target="_blank"
            rel="noreferrer"
            className="btn btn-primary inline-block"
          >
            Open sign-in page
          </a>
          {session.mode === "code" ? (
            <div className="flex gap-2">
              <input
                className="field"
                value={code}
                placeholder="Code from the browser"
                aria-label={`${row.name} sign-in code`}
                data-testid={`opencode-code-${row.id}`}
                onChange={(event) => {
                  setCode(event.target.value);
                }}
              />
              <button
                type="button"
                className="btn btn-primary shrink-0"
                disabled={code.length === 0 || pending}
                onClick={() => {
                  void (async () => {
                    try {
                      const result = await submitCode.mutateAsync({
                        runtimeId,
                        provider: row.id,
                        code: await sealValue(code, "code"),
                      });
                      const fate = handleResult(result);
                      if (fate === "settled") {
                        settle();
                        setCode("");
                      } else if (fate === "pending") {
                        // The runtime answers `pending` when another call is
                        // already merging this credential. One follow-up ends
                        // the login instead of leaving the form on a code
                        // that already worked.
                        await pollOnce();
                      }
                    } catch (error) {
                      toast.error(errorText(error, "Could not submit the code"));
                    }
                  })();
                }}
              >
                <PendingIcon pending={pending} icon={Check} className="size-3.5" />
                Submit code
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn btn-ghost"
              data-testid={`opencode-poll-${row.id}`}
              disabled={pending}
              onClick={() => void pollOnce()}
            >
              <PendingIcon pending={pending} icon={Check} className="size-3.5" />
              I have approved it
            </button>
          )}
        </div>
      ) : method?.type === "oauth" ? (
        <>
          {prompts.map((prompt) => (
            <PromptField
              key={prompt.key}
              prompt={prompt}
              value={inputs[prompt.key] ?? ""}
              testId={`opencode-input-${row.id}-${prompt.key}`}
              onChange={(value) => {
                setInputs((current) => ({ ...current, [prompt.key]: value }));
              }}
            />
          ))}
          <button
            type="button"
            className="btn btn-primary"
            data-testid={`opencode-start-oauth-${row.id}`}
            disabled={pending}
            onClick={() => {
              void (async () => {
                setFailure(null);
                try {
                  const result = await startOauth.mutateAsync({
                    runtimeId,
                    provider: row.id,
                    method: method.index,
                    inputs: await sealFields(answers, "inputs"),
                  });
                  if (result.status === "ok") {
                    setDismissed(false);
                    setOauth({
                      mode: result.mode,
                      url: result.url,
                      cancelGenerationAtStart: cancelGeneration,
                    });
                    if (result.instructions) toast.info(result.instructions);
                  } else {
                    handleResult(result);
                  }
                  await utils.runtime.opencodeProviders.invalidate({ runtimeId });
                } catch (error) {
                  toast.error(errorText(error, "Could not start sign-in"));
                }
              })();
            }}
          >
            <PendingIcon pending={pending} icon={LogIn} className="size-3.5" />
            Sign in
          </button>
        </>
      ) : (
        <>
          {prompts.map((prompt) => (
            <PromptField
              key={prompt.key}
              prompt={prompt}
              value={inputs[prompt.key] ?? ""}
              testId={`opencode-input-${row.id}-${prompt.key}`}
              onChange={(value) => {
                setInputs((current) => ({ ...current, [prompt.key]: value }));
              }}
            />
          ))}
          <div className="flex gap-2">
            <input
              type="password"
              className="field"
              value={key}
              placeholder={`${row.name} API key`}
              aria-label={`${row.name} API key`}
              data-testid={`opencode-key-${row.id}`}
              onChange={(event) => {
                setKey(event.target.value);
              }}
            />
            <button
              type="button"
              className="btn btn-primary shrink-0"
              data-testid={`opencode-save-key-${row.id}`}
              disabled={key.length === 0 || pending}
              onClick={() => {
                void (async () => {
                  setFailure(null);
                  try {
                    const result = await setApiKey.mutateAsync({
                      runtimeId,
                      provider: row.id,
                      key: await sealValue(key, "key"),
                      // An untouched optional field is not metadata.
                      metadata: await sealFields(
                        Object.fromEntries(
                          Object.entries(answers).filter(([, value]) => value.length > 0),
                        ),
                        "metadata",
                      ),
                    });
                    if (handleResult(result) === "settled" && result.status === "ok") {
                      setKey("");
                    }
                  } catch (error) {
                    toast.error(errorText(error, "Could not store the API key"));
                  }
                })();
              }}
            >
              <PendingIcon pending={pending} icon={Check} className="size-3.5" />
              Save
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Failure reasons the runtime can return, in words a user can act on. */
const FAILURE_TEXT: Record<string, string> = {
  authorize_failed: "The provider refused to start the sign-in.",
  callback_failed: "The provider did not complete the sign-in.",
  code_rejected: "That code was rejected. Try a fresh one.",
  provider_unreachable: "The runtime host could not reach the provider.",
  timed_out: "The sign-in expired before it finished.",
  cancelled: "The sign-in was cancelled.",
  env_changed: "This runtime's environment changed, so the sign-in was abandoned.",
};

/**
 * A prompt can declare a `when` condition against another prompt's answer
 * (openai's azure form does this), so a field is shown only when the answer it
 * depends on matches.
 */
/// Which OAuth session an open form should show.
///
/// A form that just started one owns it. Otherwise the runtime's own session
/// for this provider stands in, so a reload or a remounted panel still has
/// the poll and code controls that finish it. `dismissed` covers the gap
/// between settling a session and the providers refetch that clears it
/// server-side.
///
/// `cancelGeneration` is what a Cancel elsewhere on the page can reach. The
/// notice that cancels a login cannot touch this form's own state, so
/// without this a form that started the cancelled session keeps showing it:
/// a code submission answers `NoSession` forever and an auto session polls
/// that same error every three seconds, with no way out but unmounting the
/// whole surface.
export function activeOauthSession(input: {
  local: { mode: "auto" | "code"; url: string; cancelGenerationAtStart: number } | null;
  resumed: OpencodeLogin | null;
  dismissed: boolean;
  cancelGeneration: number;
}): { mode: "auto" | "code"; url: string } | null {
  const live =
    input.local && input.local.cancelGenerationAtStart === input.cancelGeneration
      ? input.local
      : null;
  if (live) return { mode: live.mode, url: live.url };
  if (input.dismissed || !input.resumed) return null;
  return { mode: input.resumed.mode, url: input.resumed.url };
}

/// Whether the runtime still holds a session this result can be retried on.
///
/// Two failures leave it alive: a code the provider refused, and a provider
/// that did not answer. So does a blocked commit, which parks the credential
/// on the session so the user can stop the agent the notice names and finish
/// the login, instead of earning a second credential for nothing. Clearing
/// the panel in those cases throws away work the user already did.
export function sessionFate(result: { status: string; reason?: string }): "settled" | "retry" {
  if (result.status === "failed") {
    return result.reason === "code_rejected" || result.reason === "provider_unreachable"
      ? "retry"
      : "settled";
  }
  return result.status === "ok" ? "settled" : "retry";
}

/// The answers for the prompts that are still showing.
///
/// `inputs` keeps what the user typed into a field a later answer hid, so
/// sending it whole would send an enterprise URL with a github.com login, or
/// store it in auth.json as metadata.
export function applicableAnswers(
  prompts: readonly Prompt[],
  inputs: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(prompts.map((prompt) => [prompt.key, inputs[prompt.key] ?? ""]));
}

export function promptApplies(prompt: Prompt, inputs: Record<string, string>): boolean {
  if (!prompt.when) return true;
  const value = inputs[prompt.when.key] ?? "";
  return prompt.when.op === "eq" ? value === prompt.when.value : value !== prompt.when.value;
}

export function PromptField({
  prompt,
  value,
  testId,
  onChange,
}: {
  prompt: Prompt;
  value: string;
  testId: string;
  onChange: (value: string) => void;
}) {
  if (prompt.type === "select") {
    return (
      <label className="block text-13 text-[var(--t2)]">
        {prompt.message}
        <select
          className="field mt-1"
          value={value}
          data-testid={testId}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        >
          <option value="">Choose&hellip;</option>
          {prompt.options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <label className="block text-13 text-[var(--t2)]">
      {prompt.message}
      <input
        className="field mt-1"
        value={value}
        placeholder={prompt.placeholder ?? ""}
        data-testid={testId}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
    </label>
  );
}
