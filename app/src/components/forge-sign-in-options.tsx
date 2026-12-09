"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { ChevronDown, ChevronUp } from "lucide-react";
import { GithubIcon, GitlabIcon } from "@/components/icons/forge";
import { Input } from "@/components/ui/input";
import { PendingIcon } from "@/components/ui/pending-icon";

export interface LoginProviderFlags {
  github: boolean;
  gitlabCom: boolean;
  gitlabSelfHosted: boolean;
}
export const SELF_HOSTED_SIGN_IN_KEY = "unc:last-self-hosted-gitlab";

function subscribeToSavedHost(listener: () => void): () => void {
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener("storage", listener);
  };
}
function savedHostSnapshot(): string | null {
  try {
    return localStorage.getItem(SELF_HOSTED_SIGN_IN_KEY);
  } catch {
    return null;
  }
}

export function ForgeSignInOptions({
  providers,
  pending,
  onSignIn,
  onSelfHosted,
  tenantInstances,
  onTenantInstance,
}: {
  providers: LoginProviderFlags;
  pending: boolean;
  tenantInstances?: { providerId: string; host: string }[];
  onTenantInstance?: (providerId: string) => void;
  onSignIn: (provider: "github" | "gitlab") => void;
  onSelfHosted: (input: { orgSlug: string; host: string }) => void;
}) {
  const [expandedOverride, setExpanded] = useState<boolean | null>(null);
  const stored = useSyncExternalStore(subscribeToSavedHost, savedHostSnapshot, () => null);
  const remembered = useMemo(() => {
    try {
      return stored
        ? z
            .object({ orgSlug: z.string().trim().min(1), host: z.string().trim().min(1) })
            .parse(JSON.parse(stored))
        : null;
    } catch {
      return null;
    }
  }, [stored]);
  const showSelfHosted = tenantInstances === undefined && providers.gitlabSelfHosted;
  const expanded =
    showSelfHosted && (expandedOverride ?? (!providers.gitlabCom || remembered !== null));
  const prefilled = remembered !== null;
  const orgRef = useRef<HTMLInputElement>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!expanded || !remembered) return;
    if (orgRef.current) orgRef.current.value = remembered.orgSlug;
    if (hostRef.current) hostRef.current.value = remembered.host;
  }, [expanded, remembered]);
  if (!providers.github && !providers.gitlabCom && !showSelfHosted && !tenantInstances?.length)
    return null;

  return (
    <div className="flex flex-col gap-2" data-testid="login-forge-options">
      {providers.github ? (
        <button
          className="btn btn-ghost h-8 box-border w-full justify-start px-3"
          type="button"
          disabled={pending}
          onClick={() => {
            onSignIn("github");
          }}
          data-testid="login-github"
        >
          <GithubIcon className="size-5 shrink-0" />
          Continue with GitHub
        </button>
      ) : null}
      {tenantInstances?.map(({ providerId, host }) => (
        <button
          key={providerId}
          type="button"
          data-testid="login-gitlab-instance"
          title={host}
          className="btn btn-ghost h-8 box-border w-full justify-start px-3"
          disabled={pending}
          onClick={() => {
            onTenantInstance?.(providerId);
          }}
        >
          <GitlabIcon className="size-5 shrink-0" />
          <span className="truncate">Sign in with {host}</span>
        </button>
      ))}
      {providers.gitlabCom || showSelfHosted ? (
        <div>
          <div
            className="flex h-8 w-full min-w-0 items-center rounded-lg bg-[var(--tint)] text-[var(--t2)]"
            data-testid="login-gitlab-row"
          >
            {providers.gitlabCom ? (
              <button
                className="btn h-full min-w-0 flex-1 justify-start px-3 hover:text-[var(--t1)]"
                type="button"
                disabled={pending}
                onClick={() => {
                  onSignIn("gitlab");
                }}
                data-testid="login-gitlab"
              >
                <GitlabIcon className="size-5 shrink-0" />
                <span className="truncate sm:hidden">GitLab</span>
                <span className="hidden truncate sm:inline">Continue with GitLab</span>
              </button>
            ) : (
              <span className="flex min-w-0 items-center gap-2 px-3 text-13 font-semibold">
                <GitlabIcon className="size-5 shrink-0" />
                <span className="truncate sm:hidden">Self-hosted GitLab</span>
                <span className="hidden truncate sm:inline">Continue with self-hosted GitLab</span>
              </span>
            )}
            {showSelfHosted && providers.gitlabCom ? (
              <button
                className="btn h-full shrink-0 px-2 text-12 text-[var(--t3)] hover:text-[var(--t1)]"
                type="button"
                aria-expanded={expanded}
                aria-controls="login-self-hosted"
                disabled={pending}
                onClick={() => {
                  setExpanded(!expanded);
                }}
                data-testid="login-self-hosted-toggle"
              >
                Self-hosted?
                {expanded ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
              </button>
            ) : null}
          </div>
          {showSelfHosted && expanded ? (
            <form
              id="login-self-hosted"
              className="mt-2 flex flex-col gap-3 rounded-lg border border-border p-2"
              data-testid="login-self-hosted-form"
              onSubmit={(event) => {
                event.preventDefault();
                const orgSlug = orgRef.current?.value.trim() ?? "";
                const host = hostRef.current?.value.trim() ?? "";
                try {
                  localStorage.setItem(SELF_HOSTED_SIGN_IN_KEY, JSON.stringify({ orgSlug, host }));
                } catch {
                  /* Browser storage is optional. */
                }
                onSelfHosted({ orgSlug, host });
              }}
            >
              <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2">
                <label className="text-12 text-[var(--t2)]" htmlFor="login-gitlab-org">
                  Organization
                </label>
                <Input
                  id="login-gitlab-org"
                  ref={orgRef}
                  placeholder="acme"
                  required
                  disabled={pending}
                  autoComplete="off"
                />
              </div>
              <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-2">
                <label className="text-12 text-[var(--t2)]" htmlFor="login-gitlab-host">
                  GitLab URL
                </label>
                <Input
                  id="login-gitlab-host"
                  ref={hostRef}
                  placeholder="https://git.acme.internal"
                  required
                  disabled={pending}
                  autoComplete="off"
                />
              </div>
              {prefilled ? (
                <p className="text-12 text-[var(--t3)]">
                  Prefilled from your last self-hosted sign-in.
                </p>
              ) : null}
              <button
                type="submit"
                className="btn btn-primary box-border w-full"
                disabled={pending}
                data-testid="login-self-hosted-submit"
              >
                <PendingIcon pending={pending} icon={GitlabIcon} />
                Continue with self-hosted GitLab
              </button>
            </form>
          ) : null}
        </div>
      ) : null}
      <div className="my-3 flex items-center gap-3 text-12 text-[var(--t3)]">
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>
    </div>
  );
}
