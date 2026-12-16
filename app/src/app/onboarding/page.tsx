"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Plus, RefreshCw } from "lucide-react";

import { ConnectionEdge } from "@/components/connection-edge";
import { HideTransportErrors, useRequestErrorMessage } from "@/hooks/use-request-error-message";
import {
  browserServerReachability,
  reachabilityFetch,
  subscribeOnline,
} from "@/lib/server-reachability";
import { replaceEqualDeep, useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { settleObservedReads } from "@/lib/authoritative-read";
import { errorText } from "@/lib/error-text";
import { Check, FolderGit2, GitBranch, Plug, Server, UserPlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import {
  ProjectCreateForm,
  type OnboardingProjectRepository,
} from "@/components/project-create-form";
import { RuntimeCreateForm, type CreatedRuntimePayload } from "@/components/runtime-create-form";
import { RuntimeCreatedConnectPanel } from "@/components/runtime-created-connect-panel";
import { OnboardingGit } from "@/components/onboarding-git";
import { type ActionGuard, useRemoteSurfaces } from "@/hooks/use-remote-surfaces";
import { RemoteSurfacesRetry } from "@/components/repository-cutover";
import { Input } from "@/components/ui/input";
import { SettingsLoading, SettingsRow, SettingsSection } from "@/components/ui/settings";
import { Toaster } from "@/components/ui/sonner";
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
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useMounted } from "@/hooks/use-mounted";
import { authClient } from "@/lib/auth-client";
import { slugifyHandle } from "@/lib/slugify-handle";
import { normalizeAccountSlug } from "@/lib/account-slug";
import { accountSlugFieldSchema } from "@/lib/slug-regex";
import { FieldError } from "@/components/ui/field-error";
import { useEntityUrls } from "@/contexts/tenant-host";
import { trpc } from "@/components/providers";
import { cn } from "@/lib/utils";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "@/server/trpc/router";
type RouterOutputs = inferRouterOutputs<AppRouter>;
type RouterInputs = inferRouterInputs<AppRouter>;
import {
  safeOnboardingRepositoryUrl,
  type OnboardingDraftPatch,
  type OnboardingStagedToken,
} from "@/lib/onboarding";

type Progress = NonNullable<RouterOutputs["bootstrap"]["status"]["progress"]>;
type BootStatus = RouterOutputs["bootstrap"]["status"];

/**
 * Setup progress only moves forward, whichever read answers last: a status
 * behind the cached progress revision keeps the cached one, and so does any
 * progress once the page saw setup complete (`sawProgress` and none cached).
 */
function newestStatus(
  cached: BootStatus | undefined,
  next: BootStatus,
  sawProgress: boolean,
): BootStatus {
  if (!cached || !next.progress) return next;
  if (!cached.progress) return sawProgress ? cached : next;
  return next.progress.revision < cached.progress.revision ? cached : next;
}
function projectRepository(
  progress: Progress,
  stagedToken: OnboardingStagedToken | null,
): OnboardingProjectRepository | null {
  const { draft, sources } = progress;
  if (!draft.connectRepository) return null;
  const repoUrl = safeOnboardingRepositoryUrl(draft.repoUrl);
  const connection: OnboardingProjectRepository["connection"] = !sources[draft.source]
    ? null
    : draft.source === "pat"
      ? { kind: "pat" }
      : draft.integrationId.trim()
        ? {
            kind: draft.source === "github" ? "github_app" : "gitlab_bot",
            integrationId: draft.integrationId,
          }
        : null;
  const gitToken =
    repoUrl && connection?.kind === "pat" && stagedToken?.origin === new URL(repoUrl).origin
      ? { envelope: stagedToken.envelope, last4: stagedToken.last4 }
      : undefined;
  return { repoUrl, connection, gitToken };
}

/** Sign-up inputs that can carry their own error; `slug` is the organization handle. */
type SignUpField = "email" | "handle" | "password" | "slug";

/** The sign-up route's per-input refusals, or null when it named none. */
function signUpFieldErrors(
  fields: Partial<Record<string, string>> | undefined,
): Partial<Record<SignUpField, string>> | null {
  const refused: Partial<Record<SignUpField, string>> = {};
  for (const field of ["email", "handle", "password"] as const) {
    const message = fields?.[field];
    if (message) refused[field] = message;
  }
  return Object.keys(refused).length ? refused : null;
}

/** Ties an input to its `FieldError` while it has one. */
function fieldErrorProps(id: string, message: string | undefined) {
  return {
    "aria-invalid": message ? true : undefined,
    "aria-describedby": message ? id : undefined,
  } as const;
}

const STEPS = [
  { label: "Sign up", icon: UserPlus },
  { label: "Runtime", icon: Server },
  { label: "Connect", icon: Plug },
  { label: "Git", icon: GitBranch },
  { label: "Project", icon: FolderGit2 },
];
const PAGE = "flex min-h-svh w-full items-stretch justify-center sm:items-center sm:p-6";
const SURFACE =
  "flex min-h-svh w-full flex-col overflow-hidden bg-[var(--content)] sm:min-h-0 sm:h-[min(85svh,760px)] sm:max-w-[1040px] sm:flex-row sm:rounded-[var(--radius-12)] sm:border sm:border-[var(--line)] sm:shadow-[var(--shadow-lg)]";
function StepRailItem({ current, index }: { current: number; index: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const active = current === index;
  useEffect(() => {
    if (!active) return;
    const scroll = () => {
      ref.current?.scrollIntoView({ inline: "nearest", block: "nearest" });
    };
    scroll();
    window.addEventListener("resize", scroll);
    return () => {
      window.removeEventListener("resize", scroll);
    };
  }, [active]);
  const state = active ? "current" : current > index ? "done" : "upcoming";
  const Icon = STEPS[index]?.icon ?? GitBranch;
  const props = {
    "aria-current": active ? ("step" as const) : undefined,
    "data-testid": `onboarding-step-${index + 1}`,
    "data-state": state,
    className: cn(
      "flex min-h-8 shrink-0 items-center gap-2 rounded-8 px-2.5 py-1.5 text-left text-14",
      state === "current" && "bg-[var(--sel)] text-t1",
      state === "done" && "text-t2",
      state === "upcoming" && "text-t3",
    ),
  };
  const content = (
    <>
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-[var(--radius-6)]",
          state === "done" && "bg-[var(--tone-active-soft)] text-[var(--tone-active)]",
          state === "current" && "bg-[var(--tint)] text-t1",
          state === "upcoming" && "text-t3",
        )}
      >
        {state === "done" ? (
          <Check className="size-3.5" aria-label="Done" />
        ) : (
          <Icon className="size-3.5" />
        )}
      </span>
      <span>{STEPS[index]?.label}</span>
    </>
  );
  return (
    <div ref={ref} {...props}>
      {content}
    </div>
  );
}
export default function OnboardingPage() {
  return (
    <HideTransportErrors>
      <OnboardingContent />
    </HideTransportErrors>
  );
}

function OnboardingContent() {
  const requestErrorMessage = useRequestErrorMessage();
  const { projectPath } = useEntityUrls();
  const router = useRouter();
  const mounted = useMounted();
  const session = authClient.useSession();
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const progressRef = useRef<Progress | null>(null);
  const boot = trpc.bootstrap.status.useQuery(undefined, {
    retry: false,
    // Every answer lands through here, a refresh's as well as a direct read's:
    // an older status never replaces the progress this page already shows.
    structuralSharing: (cached, next) =>
      replaceEqualDeep(
        cached,
        newestStatus(
          cached as BootStatus | undefined,
          next as BootStatus,
          progressRef.current !== null,
        ),
      ),
  });
  const { mutateAsync: saveProgress } = trpc.bootstrap.save.useMutation();
  const replaceMutation = trpc.bootstrap.replaceOnboardingRuntime.useMutation();
  const progress = boot.data?.progress ?? null;
  const [externalRevision, setExternalRevision] = useState(0);
  const externalRevisionRef = useRef(0);
  const [stagedToken, setStagedToken] = useState<OnboardingStagedToken | null>(null);
  useEffect(() => {
    if (progress) {
      if (progressRef.current && progress.revision > progressRef.current.revision) {
        externalRevisionRef.current = progress.revision;
        setExternalRevision(progress.revision);
        const repoUrl = safeOnboardingRepositoryUrl(progress.draft.repoUrl);
        setStagedToken((token) =>
          token &&
          (!repoUrl ||
            new URL(repoUrl).origin !== token.origin ||
            !progress.sources.pat ||
            !progress.draft.connectRepository)
            ? null
            : token,
        );
      }
      if (!progressRef.current || progress.revision >= progressRef.current.revision)
        progressRef.current = progress;
    }
  }, [progress]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [handle, setHandle] = useState("");
  const [orgHandle, setOrgHandle] = useState("");
  const [handleTouched, setHandleTouched] = useState(false);
  const [orgTouched, setOrgTouched] = useState(false);
  const [pending, setPending] = useState(false);
  // Set while one submit creates both the account and the organization: the
  // progress row the sign-up creates must not swap in the organization-only form.
  const [registering, setRegistering] = useState(false);
  // Sign-up refusals of one input, shown under it and cleared when it changes.
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<SignUpField, string>>>({});
  const clearFieldErrors = (...fields: SignUpField[]) => {
    setFieldErrors((current) =>
      fields.some((field) => current[field])
        ? Object.fromEntries(
            Object.entries(current).filter(([field]) => !fields.includes(field as SignUpField)),
          )
        : current,
    );
  };
  const [verificationSentTo, setVerificationSentTo] = useState<string | null>(null);
  // Returning from the verification link: suggest the handle the account step would have.
  const sessionEmail = session.data?.user.email;
  const orgValue =
    orgTouched || orgHandle || !progress || !sessionEmail
      ? orgHandle
      : normalizeAccountSlug(sessionEmail.split("@")[0]?.split("+")[0] ?? "");
  const [error, setError] = useState<Error | string | null>(null);
  const [projectCreating, setProjectCreating] = useState(false);
  const displayedError = requestErrorMessage(error) ?? requestErrorMessage(boot.error);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [createdRuntime, setCreatedRuntime] = useState<CreatedRuntimePayload | null>(null);
  const queue = useRef<Promise<Progress | undefined>>(Promise.resolve(undefined));
  const getRevision = useCallback(() => {
    if (!progressRef.current) throw new Error("Setup is no longer in progress");
    return progressRef.current.revision;
  }, []);
  const refresh = useCallback(async () => {
    await utils.bootstrap.status.invalidate();
  }, [utils]);
  /**
   * Publishes a status read straight from the server unless newer progress is
   * already known: a progress row older than the one rendered or written, or
   * any progress once setup completed, is dropped. A status read of the page
   * still out is newer (the request link queues it behind this one), so it is
   * waited for rather than cancelled. Resolves to whether it was published.
   */
  const publishStatus = useCallback(
    async (status: BootStatus) => {
      const newer = () => {
        if (!status.progress) return true;
        const cached = utils.bootstrap.status.getData();
        if (cached && !cached.progress) return false;
        const known = Math.max(progressRef.current?.revision ?? 0, cached?.progress?.revision ?? 0);
        return status.progress.revision >= known;
      };
      if (!newer()) return false;
      await settleObservedReads({
        queryClient,
        queryKey: getQueryKey(trpc.bootstrap.status, undefined, "query"),
        join: () => utils.bootstrap.status.fetch(undefined, { staleTime: 0 }),
      });
      if (!newer()) return false;
      utils.bootstrap.status.setData(undefined, status);
      return true;
    },
    [utils, queryClient],
  );
  /** Settles an unconfirmed Project create from a fresh status read; rejects when the read fails. */
  const reconcile = useCallback(async () => {
    const status = await utils.client.bootstrap.status.query();
    if (!(await publishStatus(status))) return "superseded" as const;
    return status.progress ? ("unfinished" as const) : ("completed" as const);
  }, [utils, publishStatus]);
  useEffect(() => {
    const unsubscribe = browserServerReachability()?.subscribe((reachable) => {
      if (!reachable) void refresh();
    });
    const unsubscribeMutations = queryClient.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error") {
        // Even an application error can follow a committed onboarding write.
        void refresh();
      }
    });
    const unsubscribeOnline = subscribeOnline(() => {
      authClient.$store.notify("$sessionSignal");
      void refresh();
      void utils.directory.listAccountIntegrations.invalidate();
      void utils.project.repositoryCoverage.invalidate();
      void utils.projectRemotes.coverage.invalidate();
    });
    return () => {
      unsubscribe?.();
      unsubscribeMutations();
      unsubscribeOnline();
    };
  }, [refresh, utils, queryClient]);
  const save = useCallback(
    (
      values: Omit<RouterInputs["bootstrap"]["save"], "revision">,
      fence?: { composedRevision: number; step: "git" | "project" },
      exactRevision?: number,
      guard?: ActionGuard,
    ) => {
      const fenced = fence !== undefined || exactRevision !== undefined || guard !== undefined;
      const operation = queue.current
        .catch(() => undefined)
        .then(async () => {
          /** Whether the write may still be sent, from what this tab knows now. */
          const admitted = () => {
            if (!progressRef.current) throw new Error("Setup is no longer in progress");
            if (!fenced) return true;
            // A refresh can reach the query cache before the render that remounts
            // the step's form. Local queued saves may advance the revision; external
            // advances fence out all drafts composed against an earlier revision.
            const observed = utils.bootstrap.status.getData();
            if (observed && !observed.progress) return false;
            if (observed?.progress && observed.progress.revision > progressRef.current.revision) {
              externalRevisionRef.current = observed.progress.revision;
              progressRef.current = observed.progress;
              setExternalRevision(observed.progress.revision);
              const repoUrl = safeOnboardingRepositoryUrl(observed.progress.draft.repoUrl);
              setStagedToken((token) =>
                token &&
                (!repoUrl ||
                  new URL(repoUrl).origin !== token.origin ||
                  !observed.progress?.sources.pat ||
                  !observed.progress.draft.connectRepository)
                  ? null
                  : token,
              );
            }
            if (
              fence &&
              (fence.composedRevision < externalRevisionRef.current ||
                progressRef.current.step !== fence.step)
            )
              return false;
            // A transition bound to the revision its own flush saved: any write
            // since, local or external, refuses it rather than moving newer progress.
            if (exactRevision !== undefined && progressRef.current.revision !== exactRevision)
              return false;
            return true;
          };
          if (!admitted()) return undefined;
          if (guard) {
            // The action that queued this write may have ended while it waited,
            // and the served contract is read as the last await before sending.
            if (!guard.current()) return undefined;
            await guard.check?.();
            if (!guard.current() || !admitted()) return undefined;
          }
          if (!progressRef.current) throw new Error("Setup is no longer in progress");
          if (
            (!values.draft ||
              JSON.stringify({ ...progressRef.current.draft, ...values.draft }) ===
                JSON.stringify(progressRef.current.draft)) &&
            (!values.sources ||
              (values.sources.github === progressRef.current.sources.github &&
                values.sources.gitlab === progressRef.current.sources.gitlab &&
                values.sources.pat === progressRef.current.sources.pat)) &&
            !values.step &&
            !values.complete
          )
            return progressRef.current;
          const result = await saveProgress({
            ...values,
            revision: progressRef.current.revision,
          });
          const observed = fenced ? utils.bootstrap.status.getData() : undefined;
          if (observed && (!observed.progress || observed.progress.revision > result.revision))
            return undefined;
          if (progressRef.current.revision > result.revision) return undefined;
          setError(null);
          progressRef.current = result;
          utils.bootstrap.status.setData(undefined, (old) =>
            old ? { ...old, progress: result.completedAt ? null : result } : old,
          );
          return result;
        });
      queue.current = operation;
      return operation;
    },
    [saveProgress, utils],
  );
  /** Resolves to the revision the Git step's write saved, or null when it was refused. */
  const saveGit = useCallback(
    async (
      values: Omit<RouterInputs["bootstrap"]["save"], "revision">,
      composedRevision: number,
      exactRevision?: number,
      guard?: ActionGuard,
    ) =>
      (await save(values, { composedRevision, step: "git" }, exactRevision, guard))?.revision ??
      null,
    [save],
  );
  /** Resolves to the revision the Project step's draft saved, or null when it was refused. */
  const saveDraft = useCallback(
    async (draft: OnboardingDraftPatch, composedRevision: number, guard?: ActionGuard) =>
      (await save({ draft }, { composedRevision, step: "project" }, undefined, guard))?.revision ??
      null,
    [save],
  );
  /** Leaves the Project step, only from the progress the Project form's own flush saved. */
  const backFromProject = useCallback(
    (step: "git" | "connect" | "runtime", revision: number) => {
      void save({ step }, undefined, revision)
        .then((saved) => {
          if (saved === undefined) void refresh();
        })
        .catch((e: Error) => {
          setError(e);
        });
    },
    [save, refresh],
  );
  const go = useCallback(
    (step: "git" | "project" | "connect" | "runtime") => {
      void save({ step }).catch((e: Error) => {
        setError(e);
      });
    },
    [save],
  );
  const current = progress
    ? ["organization", "runtime", "connect", "git", "project"].indexOf(progress.step)
    : 0;
  // The repository steps run on the contract the server serves; a switch remounts them.
  const remoteSurfaces = useRemoteSurfaces({
    enabled: progress?.step === "git" || progress?.step === "project",
  });
  const remotePath = remoteSurfaces.surfaces?.remotes ? "remotes" : "legacy";
  // The repository steps mount once the served contract is known, so a draft
  // typed into them is never wiped by the remount that resolving it would cause.
  const surfacesUnresolved =
    remoteSurfaces.surfaces === undefined ? (
      remoteSurfaces.error ? (
        <RemoteSurfacesRetry onRetry={remoteSurfaces.retry} />
      ) : (
        <SettingsLoading data-testid="onboarding-surfaces-loading" />
      )
    ) : null;
  const [errorStep, setErrorStep] = useState(current);
  if (errorStep !== current) {
    setErrorStep(current);
    setError(null);
    setFieldErrors({});
  }
  const runtimeQuery = trpc.runtime.list.useQuery(undefined, {
    enabled: progress?.step === "connect",
    refetchInterval: progress?.step === "connect" ? 1000 : false,
  });
  const runtime = runtimeQuery.data?.find((r) => r.id === progress?.runtimeId);
  const runtimeConnected = runtime?.status === "connected" && runtime.socketConnected;
  const orgs = trpc.account.listMine.useQuery(undefined, { enabled: !!progress?.accountId });
  useEffect(() => {
    // Signup awaiting verification has a user but no session yet, so the
    // instance is no longer first-run; the inbox panel stays until the link.
    if (!mounted || boot.isLoading || session.isPending || pending || verificationSentTo) return;
    // Creating the project completes setup before its handler runs; the
    // project step navigates on its own, to the new project's manager chat.
    if (projectCreating) return;
    if (boot.data && !boot.data.isFirstRun && !boot.data.progress)
      router.replace(session.data ? "/home" : "/login");
  }, [
    mounted,
    boot.isLoading,
    boot.data,
    session.isPending,
    session.data,
    pending,
    verificationSentTo,
    projectCreating,
    router,
  ]);
  useEffect(() => {
    if (progress?.step === "connect" && !progress.runtimeId) {
      go("runtime");
      return;
    }
    if (progress?.step !== "connect" || !runtimeConnected) return;
    const t = setTimeout(() => {
      go("git");
    }, 1000);
    return () => {
      clearTimeout(t);
    };
  }, [progress?.step, progress?.runtimeId, runtimeConnected, go]);
  // A tab returned to after another one moved setup on reads where it stands.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);
  async function submitRegister() {
    const orgSlug = accountSlugFieldSchema().safeParse(normalizeAccountSlug(orgValue));
    if (collectOrganization && !orgSlug.success) {
      setFieldErrors({ slug: orgSlug.error.issues[0]?.message ?? "Invalid slug" });
      return;
    }
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      if (!progress) {
        setRegistering(true);
        const response = await reachabilityFetch("/api/account/sign-up", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ email: email.trim(), password, handle: slugifyHandle(handle) }),
        });
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
          fields?: Partial<Record<string, string>>;
          verificationRequired?: boolean;
          signInRequired?: boolean;
        };
        if (!response.ok) {
          if (body.error === "onboarding_admin_email") {
            setFieldErrors({ email: "Use the email set as instance admin for this server." });
            return;
          }
          const refused = signUpFieldErrors(body.fields);
          if (refused) {
            setFieldErrors(refused);
            return;
          }
          throw new Error(
            body.message ?? body.error ?? `Sign up failed (HTTP ${String(response.status)})`,
          );
        }
        // The emailed link signs in and returns here for the organization step.
        if (body.verificationRequired) {
          setVerificationSentTo(email.trim());
          return;
        }
        // The account committed but no session was issued; signing in at
        // /login returns the unfinished owner to the organization step.
        if (body.signInRequired) {
          router.replace("/login");
          return;
        }
        authClient.$store.notify("$sessionSignal");
      }
      if (!orgSlug.success) throw new Error(orgSlug.error.issues[0]?.message ?? "Invalid slug");
      const org = await reachabilityFetch("/api/account/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: orgSlug.data }),
      });
      if (!org.ok) {
        const failure = (await org.json().catch(() => ({}))) as {
          error?: string;
          message?: string;
        };
        throw new Error(
          `Organization creation failed (HTTP ${String(org.status)}): ${failure.message ?? failure.error ?? "no reason given"}`,
        );
      }
      authClient.$store.notify("$sessionSignal");
      await refresh();
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e : errorText(e, "Could not complete setup"));
      // Recovery reads must leave the form available for another submission.
      void refresh();
    } finally {
      setPending(false);
      setRegistering(false);
    }
  }
  const organizationOnly = !!progress && !registering;
  // With email verification the account step stops at the inbox, so the
  // organization is created after the link signs the user in.
  const collectOrganization = !!progress || !boot.data?.emailVerification;
  const loading =
    !mounted ||
    boot.isLoading ||
    session.isPending ||
    (boot.data && !boot.data.isFirstRun && !progress && !verificationSentTo);
  return (
    // Outside the (app) layout, so it carries its own zero-delay provider.
    <TooltipProvider delay={0}>
      <div className={PAGE}>
        <Toaster />
        <ConnectionEdge />
        <div className={SURFACE}>
          <div className="flex shrink-0 flex-col gap-1 border-b border-line bg-bubble/30 p-3 sm:w-56 sm:border-r sm:border-b-0">
            <div className="sect truncate px-2.5 pt-1 pb-2">Welcome to unc</div>
            <nav
              aria-label="Setup steps"
              className="flex flex-row gap-1 overflow-x-auto sm:flex-col sm:overflow-visible"
            >
              {STEPS.map((step, index) => (
                <StepRailItem key={step.label} index={index} current={current} />
              ))}
            </nav>
          </div>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4 sm:p-6">
            {loading ? (
              <SettingsLoading />
            ) : (
              <>
                {displayedError ? (
                  <p role="alert" className="mb-4 text-13 text-destructive wrap-anywhere">
                    {displayedError}
                  </p>
                ) : null}
                {current === 0 && verificationSentTo ? (
                  <SettingsSection
                    className="settings-col"
                    title="Check your email"
                    description="Verify your address to continue setup."
                  >
                    <p className="text-14 text-t2" data-testid="onboarding-verification-sent">
                      We sent a verification link to{" "}
                      <span className="break-all text-t1">{verificationSentTo}</span>. Open it to
                      continue setup.
                    </p>
                  </SettingsSection>
                ) : current === 0 ? (
                  <SettingsSection
                    className="settings-col"
                    title={organizationOnly ? "Create your organization" : "Create your account"}
                    description={
                      organizationOnly
                        ? "Your account is ready. Create the first organization to continue."
                        : "This will be the first admin user and the first organization."
                    }
                  >
                    <form
                      className="flex flex-col"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitRegister();
                      }}
                    >
                      {organizationOnly ? (
                        <SettingsRow label="Account">
                          <span className="break-all text-13 text-t3">
                            {session.data?.user.email}
                          </span>
                        </SettingsRow>
                      ) : (
                        <>
                          <SettingsRow label="Email" htmlFor="ob-email">
                            <div className="min-w-0 sm:w-80">
                              <Input
                                id="ob-email"
                                type="email"
                                autoComplete="email"
                                required
                                disabled={pending}
                                value={email}
                                data-testid="onboarding-email"
                                {...fieldErrorProps("ob-email-error", fieldErrors.email)}
                                onChange={(e) => {
                                  const next = e.target.value;
                                  setEmail(next);
                                  const base = next.split("@")[0]?.split("+")[0] ?? "";
                                  // Auto-suggested values change too, so their errors go with them.
                                  clearFieldErrors(
                                    "email",
                                    ...(handleTouched ? [] : (["handle"] as const)),
                                    ...(orgTouched ? [] : (["slug"] as const)),
                                  );
                                  if (!handleTouched) setHandle(slugifyHandle(base));
                                  if (!orgTouched) setOrgHandle(normalizeAccountSlug(base));
                                }}
                              />
                              <FieldError id="ob-email-error" message={fieldErrors.email} />
                            </div>
                          </SettingsRow>
                          <SettingsRow
                            label="Username"
                            htmlFor="ob-handle"
                            description="Used by LLMs. Lowercase, [a-z0-9-]"
                          >
                            <div className="min-w-0 sm:w-80">
                              <Input
                                id="ob-handle"
                                autoComplete="nickname"
                                required
                                disabled={pending}
                                value={handle}
                                data-testid="onboarding-handle"
                                {...fieldErrorProps("ob-handle-error", fieldErrors.handle)}
                                onChange={(e) => {
                                  setHandleTouched(true);
                                  setHandle(e.target.value);
                                  clearFieldErrors("handle");
                                }}
                              />
                              <FieldError id="ob-handle-error" message={fieldErrors.handle} />
                            </div>
                          </SettingsRow>
                          <SettingsRow label="Password" htmlFor="ob-password">
                            <div className="min-w-0 sm:w-80">
                              <Input
                                id="ob-password"
                                type="password"
                                autoComplete="new-password"
                                required
                                disabled={pending}
                                value={password}
                                data-testid="onboarding-password"
                                {...fieldErrorProps("ob-password-error", fieldErrors.password)}
                                onChange={(e) => {
                                  setPassword(e.target.value);
                                  clearFieldErrors("password");
                                }}
                              />
                              <FieldError id="ob-password-error" message={fieldErrors.password} />
                            </div>
                          </SettingsRow>
                        </>
                      )}
                      {collectOrganization ? (
                        <SettingsRow
                          label="Organization"
                          htmlFor="ob-org-handle"
                          description="Starts with a letter; lowercase letters, digits and hyphens, up to 63 characters."
                        >
                          <div className="min-w-0 sm:w-80">
                            <Input
                              id="ob-org-handle"
                              autoComplete="organization"
                              required
                              disabled={pending}
                              value={orgValue}
                              data-testid="onboarding-org-handle"
                              {...fieldErrorProps("ob-org-handle-error", fieldErrors.slug)}
                              onChange={(e) => {
                                setOrgTouched(true);
                                setOrgHandle(e.target.value);
                                clearFieldErrors("slug");
                              }}
                            />
                            <FieldError id="ob-org-handle-error" message={fieldErrors.slug} />
                          </div>
                        </SettingsRow>
                      ) : null}
                      <div className="mt-4 flex justify-end">
                        <button
                          className="btn btn-primary"
                          type="submit"
                          disabled={pending}
                          data-testid="onboarding-register-submit"
                        >
                          <PendingIcon pending={pending} icon={Plus} className="size-4" />
                          {organizationOnly ? "Create organization" : "Create account"}
                        </button>
                      </div>
                    </form>
                  </SettingsSection>
                ) : null}
                {progress?.step === "runtime" && progress.accountId ? (
                  <SettingsSection
                    className="settings-col"
                    title="Create a runtime"
                    description="A runtime is a machine that runs agents over a WebSocket. Repositories are cloned and checked on it, so if you skip, your first project starts without a repository. You can add both later from settings."
                  >
                    <RuntimeCreateForm
                      accountId={progress.accountId}
                      onboarding={() => ({ revision: getRevision() })}
                      onCreated={(created) => {
                        setError(null);
                        setCreatedRuntime(created);
                        void refresh();
                      }}
                      onCancel={() => {
                        go("git");
                      }}
                      cancelLabel="Skip"
                    />
                  </SettingsSection>
                ) : null}
                {progress?.step === "connect" ? (
                  <SettingsSection
                    className="settings-col"
                    title="Connect your runtime"
                    description="Start the runtime process with the commands below and wait for it to report in."
                  >
                    {createdRuntime?.id === progress.runtimeId ? (
                      <RuntimeCreatedConnectPanel created={createdRuntime} />
                    ) : runtime?.connectedAt ? (
                      <p className="text-13 text-t3">
                        This runtime has connected. Its key is no longer needed for setup.
                      </p>
                    ) : (
                      <div className="flex flex-col gap-3 text-13 text-t3">
                        <p>
                          The runtime key is shown only once and was lost when the page reloaded.
                        </p>
                        <AlertDialog open={replaceOpen} onOpenChange={setReplaceOpen}>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>Replace runtime?</AlertDialogTitle>
                              <AlertDialogDescription>
                                Its current key will stop working.
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel disabled={replaceMutation.isPending}>
                                Cancel
                              </AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                disabled={replaceMutation.isPending}
                                onClick={() => {
                                  void replaceMutation
                                    .mutateAsync({ revision: getRevision() })
                                    .then(
                                      async (created) => {
                                        progressRef.current = created.progress;
                                        setCreatedRuntime(created);
                                        setError(null);
                                        setReplaceOpen(false);
                                        await refresh();
                                      },
                                      (e: Error) => {
                                        setError(e);
                                        void refresh();
                                      },
                                    );
                                }}
                              >
                                <PendingIcon pending={replaceMutation.isPending} icon={RefreshCw} />
                                Replace
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    )}
                    <SettingsRow label="Status">
                      {runtimeConnected ? (
                        <span className="text-13 text-[var(--tone-active)]">Connected</span>
                      ) : (
                        <span className="flex items-center gap-2 text-13 text-t3">
                          <Spinner className="size-4" />
                          Waiting for connection…
                        </span>
                      )}
                    </SettingsRow>
                    <div className="mt-4 flex justify-end gap-2">
                      {createdRuntime?.id !== progress.runtimeId && !runtime?.connectedAt ? (
                        <button
                          type="button"
                          className="btn btn-ghost"
                          disabled={replaceMutation.isPending}
                          onClick={() => {
                            setReplaceOpen(true);
                          }}
                        >
                          <RefreshCw className="size-4" />
                          Replace runtime
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-ghost"
                        data-testid="onboarding-connect-skip"
                        onClick={() => {
                          go("git");
                        }}
                      >
                        {runtime?.connectedAt ? "Continue" : "Skip"}
                      </button>
                    </div>
                  </SettingsSection>
                ) : null}
                {progress?.step === "git" && progress.accountId ? (
                  <SettingsSection
                    className="settings-col"
                    title="Connect Git"
                    description="Pick the repository for your first project, then choose how agents reach it."
                  >
                    {surfacesUnresolved ?? (
                      <Suspense fallback={<SettingsLoading />}>
                        <OnboardingGit
                          key={`${String(externalRevision)}:${remotePath}`}
                          remotes={remoteSurfaces.surfaces?.remotes}
                          saved={{ draft: progress.draft, sources: progress.sources }}
                          accountId={progress.accountId}
                          sources={progress.sources}
                          initialDraft={progress.draft}
                          revision={progress.revision}
                          runtimeId={progress.runtimeId}
                          stagedToken={stagedToken}
                          onStageToken={setStagedToken}
                          outcome={progress.lastGithubOutcome}
                          save={saveGit}
                          refresh={refresh}
                        />
                      </Suspense>
                    )}
                  </SettingsSection>
                ) : null}
                {progress?.step === "project" && progress.accountId ? (
                  <SettingsSection
                    className="settings-col"
                    title="Create your first project"
                    description="You can skip and come back later from your organization page."
                  >
                    {surfacesUnresolved ?? (
                      <ProjectCreateForm
                        key={`${String(externalRevision)}:${remotePath}`}
                        onCreatingChange={setProjectCreating}
                        accountId={progress.accountId}
                        repository={projectRepository(progress, stagedToken)}
                        onboarding={{
                          initialDraft: progress.draft,
                          // The form reads this at mount, before the progress effect runs.
                          revision: () =>
                            Math.max(progressRef.current?.revision ?? 0, progress.revision),
                          saveDraft,
                          refresh,
                          reconcile,
                          onBack: (revision) => {
                            backFromProject("git", revision);
                          },
                          // A runtime is connected on its own step, or set up again when it was skipped.
                          onConnectRuntime: (revision) => {
                            backFromProject(progress.runtimeId ? "connect" : "runtime", revision);
                          },
                        }}
                        cancelLabel="Skip"
                        onCancel={() => {
                          // Skip completes only the setup it was pressed on: a
                          // newer draft from another tab refuses it.
                          const skippedAt = Math.max(
                            progressRef.current?.revision ?? 0,
                            progress.revision,
                          );
                          void save(
                            { complete: true },
                            { composedRevision: skippedAt, step: "project" },
                          )
                            .then((saved) => {
                              if (saved === undefined) {
                                void refresh();
                                return;
                              }
                              // No project means no manager chat: open the org's Projects settings.
                              const accountId = progressRef.current?.accountId;
                              const account = orgs.data?.find((a) => a.id === accountId);
                              if (!account)
                                throw new Error("Onboarding organization is not loaded");
                              router.push(
                                `/home?accountSlug=${encodeURIComponent(account.slug)}&settings=org-projects`,
                              );
                            })
                            .catch((e: Error) => {
                              setError(e);
                            });
                        }}
                        onCreated={(project) => {
                          setStagedToken(null);
                          // Progress is already gone by now; the last saved one names the org.
                          const accountId = progressRef.current?.accountId;
                          const account = orgs.data?.find((a) => a.id === accountId);
                          if (!account) throw new Error("Onboarding organization is not loaded");
                          router.push(projectPath(account.slug, project.slug));
                        }}
                      />
                    )}
                  </SettingsSection>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
