"use client";

import {
  useKbsKeyPending,
  KbsKeyPendingNotice,
} from "@/components/settings/kbs-key-pending-notice";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { errorDetail } from "@/lib/error-text";
import {
  mcpSecretBinding,
  mcpStdioSecretBinding,
  computeLast4,
  sealSecret,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import {
  mcpStdioPackageSchema,
  mcpStdioArgsSchema,
  mcpStdioEnvNameSchema,
  mcpStdioEnvValueSchema,
} from "@/lib/mcp-stdio";
import { trpc } from "@/components/providers";

import { Plus, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { InlineEdit } from "@/components/ui/inline-edit";
import { FieldError } from "@/components/ui/field-error";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsField,
  SettingsFormActions,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import { Input } from "@/components/ui/input";

export type McpAuthType = "none" | "bearer" | "oauth";

// "No token", not "None": static headers below still authenticate a server
// whose type is "none" (an `Authorization` header is the common case).
const AUTH_TYPE_LABELS: Record<McpAuthType, string> = {
  none: "No token",
  bearer: "Bearer token",
  oauth: "OAuth 2.0",
};

export interface McpServerFormInput {
  alias: string;
  url?: string;
  transport?: "http" | "stdio";
  command?: "npx" | "uvx";
  package?: string;
  args?: string[];
  env?: [string, SealedSecretInput | null][];
  authType: McpAuthType;
  bearerToken?: SealedSecretInput | null;
  oauthClientId?: string | null;
  oauthScopes?: string | null;
  staticHeaders?: [string, SealedSecretInput | null][];
}

export interface McpServerFormValue {
  transport?: "http" | "stdio";
  command?: "npx" | "uvx" | null;
  package?: string | null;
  args?: string[] | null;
  env?: { name: string; last4: string | null }[];
  alias: string;
  url: string;
  authType: McpAuthType;
  oauthClientId: string | null;
  oauthScopes: string | null;
  bearerToken: { last4: string | null } | null;
  staticHeaders: { name: string; last4: string | null }[];
}

/** Account-owned MCP server form. Credential fields stay write-only: a saved
 * value contains no bearer token. A blank token preserves the stored one at the same URL. */
export function AccountMcpServerForm({
  accountId,
  value,
  pending,
  onSubmit,
  onCancel,
}: {
  accountId: string;
  value?: McpServerFormValue;
  pending: boolean;
  onSubmit: (input: McpServerFormInput) => Promise<void>;
  onCancel: () => void;
}) {
  const kbsKeyPending = useKbsKeyPending(accountId);
  const fieldId = useId();
  const [alias, setAlias] = useState(value?.alias ?? "");
  const [url, setUrl] = useState(value?.url ?? "");
  const [authType, setAuthType] = useState<McpAuthType>(value?.authType ?? "none");
  const [bearerToken, setBearerToken] = useState("");
  const [oauthClientId, setOauthClientId] = useState(value?.oauthClientId ?? "");
  const [oauthScopes, setOauthScopes] = useState(value?.oauthScopes ?? "");
  const [headers, setHeaders] = useState<[name: string, value: string, storedName?: string][]>(
    value?.staticHeaders.map((entry) => [entry.name, "", entry.name]) ?? [],
  );
  const [removedHeaders, setRemovedHeaders] = useState<string[]>([]);
  const [clearBearer, setClearBearer] = useState(false);
  const [sealing, setSealing] = useState(false);
  const [transport, setTransport] = useState<"http" | "stdio">(value?.transport ?? "http");
  const [command, setCommand] = useState<"npx" | "uvx">(value?.command ?? "npx");
  const [packageName, setPackageName] = useState(value?.package ?? "");
  const [args, setArgs] = useState<string[]>(value?.args ?? []);
  const [env, setEnv] = useState<[name: string, value: string, storedName?: string][]>(
    value?.env?.map((entry) => [entry.name, "", entry.name]) ?? [],
  );
  const [removedEnv, setRemovedEnv] = useState<string[]>([]);
  const utils = trpc.useUtils();
  pending = pending || sealing;
  const urlChanged = value !== undefined && url.trim() !== value.url;
  const headersNeedingReentry = urlChanged
    ? value.staticHeaders.filter(
        (stored) =>
          !removedHeaders.includes(stored.name) &&
          !headers.some(
            ([name, headerValue]) => name.trim() === stored.name && headerValue.length > 0,
          ),
      )
    : [];

  const launchChanged =
    value !== undefined && (command !== value.command || packageName !== value.package);
  const envNeedingReentry = launchChanged
    ? (value.env ?? []).filter(
        (stored) =>
          !removedEnv.includes(stored.name) &&
          !env.some(([name, plaintext]) => name.trim() === stored.name && plaintext.length > 0),
      )
    : [];
  const clearUrlCredentials =
    urlChanged && (value.bearerToken !== null || value.staticHeaders.length > 0);
  const packageError = mcpStdioPackageSchema.safeParse(packageName).success
    ? null
    : "Enter a valid package (1–256 UTF-8 bytes, no whitespace or leading hyphen).";
  const argsError =
    "Use at most 64 arguments, each at most 1024 UTF-8 bytes without control characters.";
  const argsLimitError = args.length > 64 ? argsError : null;
  const argErrors = args.map((arg) =>
    mcpStdioArgsSchema.safeParse([arg]).success ? null : argsError,
  );
  const envLimitError = env.length > 32 ? "Use at most 32 environment variables." : null;
  const invalidEnv =
    "Environment names must be valid and not reserved; values must be at most 8192 UTF-8 bytes without NUL.";
  const duplicateEnv = "Environment variable names must be unique.";
  const envNames = new Set<string>();
  const envErrors = env.map(([name, plaintext]) => {
    const key = name.trim();
    const duplicate = envNames.has(key);
    envNames.add(key);
    return {
      name: !mcpStdioEnvNameSchema.safeParse(key).success
        ? invalidEnv
        : duplicate
          ? duplicateEnv
          : null,
      value: !mcpStdioEnvValueSchema.safeParse(plaintext).success ? invalidEnv : null,
    };
  });
  const stdioValidationError =
    packageError ??
    argsLimitError ??
    argErrors.find((error) => error !== null) ??
    envLimitError ??
    (envErrors.some(({ name, value }) => name === invalidEnv || value === invalidEnv)
      ? invalidEnv
      : envErrors.some(({ name }) => name === duplicateEnv)
        ? duplicateEnv
        : null);

  const submit = async (event: React.SyntheticEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const nextAlias = alias.trim();
    const nextUrl = url.trim();
    if (transport === "stdio" && (stdioValidationError || envNeedingReentry.length > 0)) {
      toast.error(
        stdioValidationError ??
          "Re-enter or remove every stored environment variable before changing the launcher or package",
      );
      return;
    }
    if (!nextAlias || (transport === "http" && !nextUrl)) {
      toast.error(transport === "stdio" ? "Alias is required" : "Alias and URL are required");
      return;
    }
    if (transport === "http" && headersNeedingReentry.length > 0) {
      toast.error("Re-enter or remove every stored header before changing the URL");
      return;
    }
    setSealing(true);
    try {
      const key = await getVerifiedSealingKey(
        await utils.account.publicKey.fetch({ accountId }, { staleTime: 0 }),
        { accountId: accountId },
      );
      if (transport === "stdio") {
        const updates = new Map<string, SealedSecretInput | null>(
          removedEnv
            .filter((name) => !env.some(([current]) => current.trim() === name))
            .map((name) => [name, null]),
        );
        for (const [name, plaintext] of env) {
          const envName = name.trim();
          const stored = value?.env?.some((entry) => entry.name === envName);
          if (!stored || plaintext.length > 0) {
            updates.set(envName, {
              envelope: await sealSecret(
                key.publicKey,
                key.kid,
                plaintext,
                mcpStdioSecretBinding(command, packageName, envName),
              ),
              last4: computeLast4(plaintext),
            });
          }
        }
        await onSubmit({
          alias: nextAlias,
          transport: "stdio",
          authType: "none",
          command,
          package: packageName,
          args,
          env: updates.size > 0 ? [...updates] : undefined,
        });
        return;
      }
      const seal = async (plaintext: string, name?: string): Promise<SealedSecretInput> => ({
        envelope: await sealSecret(
          key.publicKey,
          key.kid,
          plaintext,
          mcpSecretBinding(name === undefined ? "mcp-bearer" : "mcp-header", nextUrl, name),
        ),
        last4: computeLast4(plaintext),
      });
      const staticHeaders = new Map<string, SealedSecretInput | null>(
        removedHeaders
          .filter((name) => !headers.some(([current]) => current.trim() === name))
          .map((name) => [name, null]),
      );
      for (const [name, headerValue] of headers) {
        const nameTrimmed = name.trim();
        const stored = value?.staticHeaders.some((entry) => entry.name === nameTrimmed);
        if (nameTrimmed && (!stored || headerValue.length > 0))
          staticHeaders.set(nameTrimmed, await seal(headerValue, nameTrimmed));
      }
      await onSubmit({
        alias: nextAlias,
        url: nextUrl,
        authType,
        bearerToken: clearBearer
          ? null
          : bearerToken.length > 0
            ? await seal(bearerToken)
            : undefined,
        oauthClientId: oauthClientId.trim() || null,
        oauthScopes: oauthScopes.trim() || null,
        staticHeaders: staticHeaders.size > 0 ? [...staticHeaders] : undefined,
      });
    } catch (error) {
      toast.error(`Could not seal or save MCP credentials: ${errorDetail(error)}`);
    } finally {
      setSealing(false);
    }
  };

  if (kbsKeyPending) return <KbsKeyPendingNotice />;
  return (
    <form
      className="settings-col flex flex-col gap-6"
      onSubmit={(event) => {
        void submit(event);
      }}
      data-testid="settings-mcp-dialog"
    >
      <SettingsSection
        title="Server"
        description="The alias is how agents address this server. It is unique across the organization."
      >
        <SettingsRow label="Alias" htmlFor="mcp-alias">
          <InlineEdit
            id="mcp-alias"
            value={alias}
            onChange={setAlias}
            disabled={pending}
            placeholder="sentry"
            ariaLabel="MCP server alias"
          />
        </SettingsRow>
        {value === undefined ? (
          <SettingsRow label="Transport" htmlFor="mcp-transport">
            <Select
              value={transport}
              disabled={pending}
              onValueChange={(next) => {
                if (next === "http" || next === "stdio") setTransport(next);
              }}
            >
              <SelectTrigger id="mcp-transport">
                <SelectValue>
                  {(next: "http" | "stdio") => (next === "stdio" ? "Command (stdio)" : "HTTP")}
                </SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="http">HTTP</SelectItem>
                <SelectItem value="stdio">Command (stdio)</SelectItem>
              </SelectContent>
            </Select>
          </SettingsRow>
        ) : null}
        {transport === "http" ? (
          <>
            <SettingsRow label="URL" htmlFor="mcp-url">
              <div className="flex w-80 min-w-0 flex-col items-stretch gap-1 max-sm:w-full">
                <InlineEdit
                  id="mcp-url"
                  value={url}
                  onChange={setUrl}
                  disabled={pending}
                  placeholder="https://mcp.example.com/mcp"
                  ariaLabel="MCP server URL"
                  describedBy={clearUrlCredentials ? `${fieldId}-url-note` : undefined}
                  className="w-full"
                />
                {clearUrlCredentials ? (
                  <p
                    id={`${fieldId}-url-note`}
                    role="status"
                    className="text-sm text-muted-foreground"
                  >
                    Changing the URL clears the stored bearer token and static headers. Re-enter any
                    credentials you want to send to the new URL. Re-enter or remove every stored
                    header before saving.
                  </p>
                ) : null}
              </div>
            </SettingsRow>
            <SettingsRow label="Authentication" htmlFor="mcp-auth-type">
              <Select
                value={authType}
                disabled={pending}
                onValueChange={(next) => {
                  if (next === "none" || next === "bearer" || next === "oauth") setAuthType(next);
                }}
              >
                <SelectTrigger id="mcp-auth-type">
                  <SelectValue>{(v: McpAuthType) => AUTH_TYPE_LABELS[v]}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  {(Object.keys(AUTH_TYPE_LABELS) as McpAuthType[]).map((type) => (
                    <SelectItem key={type} value={type}>
                      {AUTH_TYPE_LABELS[type]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsRow>
            {authType === "bearer" ? (
              <SettingsRow
                label="Bearer token"
                description={
                  urlChanged
                    ? "Leave blank to clear the stored token for the new URL."
                    : value
                      ? "Leave blank to keep the stored token."
                      : "Stored write-only and never returned to the browser."
                }
                htmlFor="mcp-bearer-token"
              >
                <InlineEdit
                  id="mcp-bearer-token"
                  type="password"
                  value={bearerToken}
                  onChange={(next) => {
                    setBearerToken(next);
                    setClearBearer(false);
                  }}
                  disabled={pending}
                  placeholder={
                    value?.bearerToken && !clearBearer && !urlChanged
                      ? `••••${value.bearerToken.last4 ?? ""}`
                      : "Token"
                  }
                  ariaLabel="MCP bearer token"
                />
                {value?.bearerToken && !clearBearer ? (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={pending}
                    onClick={() => {
                      setClearBearer(true);
                      setBearerToken("");
                    }}
                  >
                    Remove stored token
                  </button>
                ) : null}
              </SettingsRow>
            ) : null}
            {authType === "oauth" ? (
              <>
                <SettingsRow
                  label="OAuth client ID"
                  description="Optional. Leave blank to use dynamic client registration when the server supports it."
                  htmlFor="mcp-oauth-client-id"
                >
                  <InlineEdit
                    id="mcp-oauth-client-id"
                    value={oauthClientId}
                    onChange={setOauthClientId}
                    disabled={pending}
                    placeholder="Dynamic registration"
                    ariaLabel="OAuth client ID"
                  />
                </SettingsRow>
                <SettingsRow
                  label="OAuth scopes"
                  description="Space-separated. Leave blank to use the server metadata."
                  htmlFor="mcp-oauth-scopes"
                >
                  <InlineEdit
                    id="mcp-oauth-scopes"
                    value={oauthScopes}
                    onChange={setOauthScopes}
                    disabled={pending}
                    placeholder="Server defaults"
                    ariaLabel="OAuth scopes"
                  />
                </SettingsRow>
              </>
            ) : null}
            {/* Inside the section, with the auth rows: headers are credentials
            too, and a separate field below read as an unrelated setting. */}
            <SettingsField label="Static headers" className="mt-2">
              <div className="flex flex-col gap-2">
                {headers.map(([name, headerValue, storedName], index) => (
                  <div key={index} className="flex items-center gap-2">
                    <Input
                      value={name}
                      disabled={pending || storedName !== undefined}
                      placeholder="Header name"
                      aria-label={`Static header ${String(index + 1)} name`}
                      onChange={(event) => {
                        const next = [...headers];
                        next[index] = [event.target.value, headerValue, storedName];
                        setHeaders(next);
                      }}
                    />
                    <Input
                      type="password"
                      value={headerValue}
                      disabled={pending}
                      aria-invalid={headersNeedingReentry.some((entry) => entry.name === name)}
                      placeholder={
                        headersNeedingReentry.some((entry) => entry.name === name)
                          ? "Re-enter or remove"
                          : value?.staticHeaders.some((entry) => entry.name === name)
                            ? `••••${value.staticHeaders.find((entry) => entry.name === name)?.last4 ?? ""}`
                            : "Value"
                      }
                      aria-label={`Static header ${String(index + 1)} value`}
                      onChange={(event) => {
                        const next = [...headers];
                        next[index] = [name, event.target.value, storedName];
                        setHeaders(next);
                      }}
                    />
                    <button
                      type="button"
                      className="iconbtn size-7 shrink-0"
                      disabled={pending}
                      aria-label={`Remove static header ${String(index + 1)}`}
                      onClick={() => {
                        if (storedName !== undefined)
                          setRemovedHeaders((names) => [...names, storedName]);
                        setHeaders((rows) => rows.filter((_, rowIndex) => rowIndex !== index));
                      }}
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost w-fit"
                  disabled={pending}
                  onClick={() => {
                    setHeaders((rows) => [...rows, ["", ""]]);
                  }}
                >
                  <Plus className="size-3.5" />
                  Add header
                </button>
              </div>
            </SettingsField>{" "}
          </>
        ) : (
          <>
            <SettingsRow label="Launcher" htmlFor="mcp-command">
              <Select
                value={command}
                disabled={pending}
                onValueChange={(next) => {
                  if (next === "npx" || next === "uvx") setCommand(next);
                }}
              >
                <SelectTrigger id="mcp-command">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="npx">npx</SelectItem>
                  <SelectItem value="uvx">uvx</SelectItem>
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow
              label="Package"
              htmlFor="mcp-package"
              description={
                command === "npx"
                  ? "npm package spec, e.g. @scope/pkg@1.2.3."
                  : "uvx tool token, e.g. mcp-server-fetch, mcp-server-fetch==1.2.0 or pkg[extra]. Its executable must have the package name."
              }
            >
              <InlineEdit
                id="mcp-package"
                value={packageName}
                onChange={setPackageName}
                disabled={pending}
                placeholder={command === "npx" ? "@scope/pkg@1.2.3" : "mcp-server-fetch"}
                ariaLabel="MCP server package"
                error={packageName ? packageError : null}
              />
            </SettingsRow>
            <p className="text-sm text-muted-foreground">
              Requires a runtime with stdio MCP enabled and an available launcher. Commands run
              without a shell.
            </p>
            {launchChanged && (value.env?.length ?? 0) > 0 ? (
              <p role="alert" className="text-sm text-muted-foreground">
                Changing the launcher or package clears stored environment variables. Re-enter or
                remove every stored variable before saving.
              </p>
            ) : null}
            <SettingsField label="Arguments">
              <div className="flex flex-col gap-2">
                {args.map((arg, index) => {
                  const error = argErrors[index];
                  const errorId = `${fieldId}-arg-${String(index)}-error`;
                  return (
                    <div key={index} className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <Input
                          value={arg}
                          disabled={pending}
                          aria-label={`Argument ${String(index + 1)}`}
                          aria-invalid={error ? true : undefined}
                          aria-describedby={error ? errorId : undefined}
                          onChange={(event) => {
                            setArgs((rows) =>
                              rows.map((item, i) => (i === index ? event.target.value : item)),
                            );
                          }}
                        />
                        <FieldError id={errorId} message={error} />
                      </div>
                      <button
                        type="button"
                        className="iconbtn size-7 shrink-0"
                        disabled={pending}
                        aria-label={`Remove argument ${String(index + 1)}`}
                        onClick={() => {
                          setArgs((rows) => rows.filter((_, i) => i !== index));
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  );
                })}
                <button
                  type="button"
                  className="btn btn-ghost w-fit"
                  disabled={pending || args.length >= 64}
                  onClick={() => {
                    setArgs((rows) => [...rows, ""]);
                  }}
                >
                  <Plus className="size-3.5" />
                  Add argument
                </button>
                <FieldError id={`${fieldId}-args-limit`} message={argsLimitError} />
              </div>
            </SettingsField>
            <SettingsField label="Environment variables" className="mt-2">
              <div className="flex flex-col gap-2">
                {env.map(([name, envValue, storedName], index) => {
                  const error = envErrors[index];
                  const nameErrorId = `${fieldId}-env-name-${String(index)}-error`;
                  const valueErrorId = `${fieldId}-env-value-${String(index)}-error`;
                  const needsReentry = envNeedingReentry.some((entry) => entry.name === name);
                  return (
                    <div key={index} className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <Input
                          value={name}
                          disabled={pending || storedName !== undefined}
                          placeholder="Variable name"
                          aria-label={`Environment variable ${String(index + 1)} name`}
                          aria-invalid={error?.name ? true : undefined}
                          aria-describedby={error?.name ? nameErrorId : undefined}
                          onChange={(event) => {
                            const next = [...env];
                            next[index] = [event.target.value, envValue, storedName];
                            setEnv(next);
                          }}
                        />
                        <FieldError id={nameErrorId} message={error?.name} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <Input
                          type="password"
                          value={envValue}
                          disabled={pending}
                          aria-invalid={needsReentry || !!error?.value}
                          aria-describedby={error?.value ? valueErrorId : undefined}
                          placeholder={
                            needsReentry
                              ? "Re-enter or remove"
                              : value?.env?.some((entry) => entry.name === name)
                                ? `••••${value.env.find((entry) => entry.name === name)?.last4 ?? ""}`
                                : "Value"
                          }
                          aria-label={`Environment variable ${String(index + 1)} value`}
                          onChange={(event) => {
                            const next = [...env];
                            next[index] = [name, event.target.value, storedName];
                            setEnv(next);
                          }}
                        />
                        <FieldError id={valueErrorId} message={error?.value} />
                      </div>
                      <button
                        type="button"
                        className="iconbtn size-7 shrink-0"
                        disabled={pending}
                        aria-label={`Remove environment variable ${String(index + 1)}`}
                        onClick={() => {
                          if (storedName !== undefined)
                            setRemovedEnv((names) => [...names, storedName]);
                          setEnv((rows) => rows.filter((_, rowIndex) => rowIndex !== index));
                        }}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  );
                })}
                <button
                  type="button"
                  className="btn btn-ghost w-fit"
                  disabled={pending || env.length >= 32}
                  onClick={() => {
                    setEnv((rows) => [...rows, ["", ""]]);
                  }}
                >
                  <Plus className="size-3.5" />
                  Add variable
                </button>
                <FieldError id={`${fieldId}-env-limit`} message={envLimitError} />
              </div>
            </SettingsField>
          </>
        )}
      </SettingsSection>

      <SettingsFormActions
        submitLabel={value ? "Save server" : "Add MCP server"}
        onCancel={onCancel}
        pending={pending}
        disabled={
          !alias.trim() ||
          (transport === "http"
            ? !url.trim() || headersNeedingReentry.length > 0
            : stdioValidationError !== null || envNeedingReentry.length > 0)
        }
        submitTestId="settings-mcp-submit"
      />
    </form>
  );
}
