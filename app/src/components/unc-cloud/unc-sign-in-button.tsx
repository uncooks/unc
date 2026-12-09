"use client";

import { useRef, useState, type ComponentProps } from "react";
import { UNC_INTERLOCK_BOX, UNC_INTERLOCK_PATHS } from "@/components/brand-mark";
import { trpc } from "@/components/providers";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTenantHost } from "@/contexts/tenant-host";
import { authClient } from "@/lib/auth-client";
import { cn } from "@/lib/utils";
import type { UncCloudVisibility } from "@/server/unc-cloud/visibility";

export const DISABLED_COPY = {
  feature_off: "uncover isn't available on unc cloud yet",
  access: "Turned off on this instance (UNC_CLOUD_ACCESS)",
  public_url: "Needs a public https UNC_PUBLIC_URL",
  registration_invalid: "This instance's unc cloud registration is no longer valid",
};

const LINK_REFUSAL = {
  ...DISABLED_COPY,
  unavailable: "unc cloud linking is unavailable",
  registration_pending: "unc cloud registration not finished, retrying",
};

type ReturnTarget =
  | { kind: "profile" | "preferences" }
  | { kind: "org-runtimes"; accountSlug: string };

const SETTINGS_RETURN = {
  profile: "account-linked-accounts",
  preferences: "account-preferences",
  "org-runtimes": "org-runtimes",
};

function cloudReturnUrl(target: ReturnTarget, failed: boolean): string {
  const params = new URLSearchParams({
    settings: SETTINGS_RETURN[target.kind],
    [failed ? "cloudLinkError" : "cloudLink"]: "1",
  });
  if (target.kind === "org-runtimes") params.set("accountSlug", target.accountSlug);
  return `/home?${params.toString()}`;
}

export function UncCloudIcon({ className }: { className?: string }) {
  const { width, height, strokeWidth } = UNC_INTERLOCK_BOX;
  return (
    <svg
      aria-hidden="true"
      className={cn("h-3.5 w-auto shrink-0", className)}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    >
      {UNC_INTERLOCK_PATHS.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

export function UncCloudAction({
  visibility,
  label,
  pending = false,
  disabled,
  className,
  ...props
}: ComponentProps<"button"> & {
  visibility: UncCloudVisibility<"feature_off">;
  label: string;
  pending?: boolean;
}) {
  if (visibility.state === "hidden") return null;
  const unavailable = visibility.state === "disabled";
  const button = (
    <button
      {...props}
      type="button"
      className={cn("btn btn-ghost shrink-0", unavailable && "pointer-events-none", className)}
      disabled={unavailable || pending || (disabled ?? false)}
      aria-busy={pending}
    >
      {pending ? <Spinner className="size-3.5" /> : <UncCloudIcon />}
      {label}
    </button>
  );
  return unavailable ? (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0" tabIndex={0} />}>
        {button}
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-64">
        {DISABLED_COPY[visibility.reason]}
      </TooltipContent>
    </Tooltip>
  ) : (
    button
  );
}

export function UncSignInButton({
  reason,
  accountId,
  visibility,
  label,
  returnTo,
  onPendingChange,
  ...props
}: {
  reason: "account" | "runtimes" | "uncover";
  accountId?: string;
  visibility: UncCloudVisibility<"feature_off">;
  label: string;
  returnTo: ReturnTarget;
  onPendingChange?: (pending: boolean) => void;
  disabled?: boolean;
  "data-testid"?: string;
}) {
  const { policy } = useTenantHost();
  const prepareLink = trpc.uncCloud.prepareLink.useMutation();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (visibility.state === "hidden") return null;

  async function startLink() {
    if (inFlight.current || visibility.state !== "enabled" || props.disabled) return;
    inFlight.current = true;
    setPending(true);
    onPendingChange?.(true);
    setError(null);
    let redirecting = false;
    try {
      const result = await prepareLink.mutateAsync({ reason, accountId });
      if (!result.ready) {
        setError(LINK_REFUSAL[result.reason]);
        return;
      }
      const link = await authClient.linkSocial({
        provider: "unc_cloud",
        additionalData: { reason, accountId },
        callbackURL: policy.canonicalOrigin + cloudReturnUrl(returnTo, false),
        errorCallbackURL: policy.canonicalOrigin + cloudReturnUrl(returnTo, true),
      });
      if (link.error) {
        switch (link.error.code) {
          case "registration_pending":
          case "registration_invalid":
            setError(LINK_REFUSAL[link.error.code]);
            break;
          case "cloud_access_denied":
            setError(DISABLED_COPY.access);
            break;
          default:
            setError("Couldn't link unc cloud");
        }
      } else {
        redirecting = true;
      }
    } catch {
      setError("Couldn't link unc cloud");
    } finally {
      if (!redirecting) {
        inFlight.current = false;
        setPending(false);
        onPendingChange?.(false);
      }
    }
  }

  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <UncCloudAction
        {...props}
        visibility={visibility}
        label={label}
        pending={pending}
        onClick={() => {
          void startLink();
        }}
      />
      {error && (
        <p role="alert" className="max-w-64 text-right text-12 text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
