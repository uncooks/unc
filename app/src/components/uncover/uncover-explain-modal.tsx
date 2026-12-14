"use client";

import { ArrowUpRight, Check } from "lucide-react";
import { trpc } from "@/components/providers";
import { Spinner } from "@/components/ui/spinner";
import { UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import { retryUncoverQuery, type UncoverEntry } from "./uncover-ui";

type UnavailableReason = Extract<UncoverEntry, { kind: "explain" }>["reason"];

const EXPLANATIONS: Record<UnavailableReason, string> = {
  server_outdated: "Couldn’t verify in-app reporting. Try again later or use GitHub Issues.",
  access: "This instance blocks connections to uncover. Use GitHub Issues to report a bug.",
  public_url: "This instance needs a public HTTPS address. Ask an admin to set UNC_PUBLIC_URL.",
  registration_invalid:
    "This instance’s unc.sh registration is invalid. Ask an admin to re-register under Instance → unc cloud.",
  unreachable:
    "Couldn’t check reporting availability with unc.sh. Try again later or use GitHub Issues.",
};

function ConnectChecklist({ entry }: { entry: Extract<UncoverEntry, { kind: "connect" }> }) {
  const connecting = entry.step === "link";
  const status = trpc.uncCloud.status.useQuery(undefined, {
    enabled: connecting,
    retry: retryUncoverQuery,
  });
  return (
    <ol className="text-t1" data-testid="uncover-connect-checklist">
      <li
        aria-current={connecting ? "step" : undefined}
        className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-t border-line py-2"
      >
        <span>1. Connect unc.sh</span>
        {connecting ? (
          status.data ? (
            <UncSignInButton
              reason="uncover"
              visibility={status.data.uncoverLink}
              label="Connect unc.sh"
              returnTo={{ kind: "preferences" }}
              data-testid="uncover-connect"
            />
          ) : status.isPending ? (
            <Spinner className="size-3.5 text-t3" />
          ) : (
            <span className="text-12 text-t3">Couldn&apos;t load connection settings.</span>
          )
        ) : (
          <span className="flex items-center gap-1.5 text-13 text-t2">
            <Check aria-hidden="true" className="size-3.5" />
            Connected
          </span>
        )}
      </li>
      <li
        aria-current={connecting ? undefined : "step"}
        className="flex min-h-11 flex-wrap items-center justify-between gap-2 border-t border-line py-2"
      >
        <span className={connecting ? "text-t3" : undefined}>
          2. Link GitHub on your unc.sh account
        </span>
        {!connecting && entry.githubUrl && (
          <a
            className="btn btn-ghost shrink-0"
            href={entry.githubUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="uncover-link-github"
          >
            Link GitHub on unc.sh <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </a>
        )}
      </li>
    </ol>
  );
}

export function UncoverExplainModal({ entry }: { entry: Exclude<UncoverEntry, { kind: "post" }> }) {
  if (entry.kind === "connect") return <ConnectChecklist entry={entry} />;
  return (
    <p className="text-t2" data-testid="uncover-unavailable" data-reason={entry.reason}>
      {EXPLANATIONS[entry.reason]}
    </p>
  );
}
