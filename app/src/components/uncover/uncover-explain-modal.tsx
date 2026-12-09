"use client";

import type { ReactNode } from "react";
import { ArrowUpRight, Check } from "lucide-react";
import { trpc } from "@/components/providers";
import { Spinner } from "@/components/ui/spinner";
import { UncSignInButton } from "@/components/unc-cloud/unc-sign-in-button";
import { retryUncoverQuery, type UncoverEntry } from "./uncover-ui";

type UnavailableReason = Extract<UncoverEntry, { kind: "explain" }>["reason"];

/** Why reporting is off here. `blocked` reasons need an admin, so they lead with the outcome. */
const EXPLANATIONS: Record<UnavailableReason, { blocked: boolean; text: ReactNode }> = {
  server_outdated: {
    blocked: false,
    text: "unc.sh doesn't accept bug reports from this instance yet.",
  },
  access: {
    blocked: true,
    text: (
      <>
        Both reach unc.sh from this instance, and this instance blocks that connection. Ask an
        instance admin to add <code>uncover</code> to <code>UNC_CLOUD_ACCESS</code> (or set it to{" "}
        <code>all</code>).
      </>
    ),
  },
  public_url: {
    blocked: true,
    text: (
      <>
        Both go through your unc.sh account, which you connect to this instance. unc.sh can connect
        only to an instance it can reach at a public HTTPS address, and this instance has none set.
        Ask an instance admin to set <code>UNC_PUBLIC_URL</code> to this instance&apos;s public
        HTTPS URL.
      </>
    ),
  },
  registration_invalid: {
    blocked: true,
    text: "Both go through this instance's unc.sh registration, and it is invalid. Ask an instance admin to re-register it in Profile settings → Instance → Telemetry → unc cloud.",
  },
  unreachable: {
    blocked: false,
    text: "Can't reach unc.sh right now, so you can't file a report. Try again later.",
  },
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
  return (
    <>
      {entry.kind === "connect" ? (
        <ConnectChecklist entry={entry} />
      ) : (
        <>
          {EXPLANATIONS[entry.reason].blocked && (
            <p className="font-medium text-t1" data-testid="uncover-unavailable-lead">
              Bug reports and uncover don&apos;t work on this instance yet.
            </p>
          )}
          <p className="text-t2" data-testid="uncover-unavailable" data-reason={entry.reason}>
            {EXPLANATIONS[entry.reason].text}
          </p>
        </>
      )}
    </>
  );
}
