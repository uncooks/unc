import { StatusMarkDot } from "@/components/status-mark-dot";
import type { PrStatus } from "@/lib/pr-status";
import { cn } from "@/lib/utils";

const PUBLISH_STATUS_LABEL = {
  publishing: "Publishing to Canvas",
  published: "Published to Canvas",
  failed: "Canvas publish failed",
} as const;

export interface ResultItemLineCode {
  branch: string;
  headSha: string;
  pullRequest: { provider: string | null; number: number } | null;
}

/**
 * What one Result item line says: title, type, the code it carries, and its
 * source and Canvas state. Presentation only, so the web Result card and the
 * Slack details panel embed, which has no app providers, draw the same line.
 */
export function ResultItemLineBody({
  title,
  typeLabel,
  code,
  prStatus,
  sourceUnavailable,
  publishStatus,
}: {
  title: string;
  typeLabel: string;
  code: ResultItemLineCode | null;
  /** The pull request's live CI or merge state, when the host has it. */
  prStatus?: PrStatus;
  sourceUnavailable: boolean;
  publishStatus: keyof typeof PUBLISH_STATUS_LABEL | null;
}) {
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-t1">{title}</span>
        <span className="ml-auto shrink-0 text-11 uppercase text-t3">{typeLabel}</span>
      </div>
      {/* The title is usually the branch already; the line says only what
          it does not — the commit, short as the summary writes it, and the
          pull request the code is reviewed through. */}
      {code ? (
        <div className="min-w-0 break-all font-mono text-11 text-t3">
          {code.branch === title ? "" : `${code.branch} at `}
          <span title={code.headSha}>{code.headSha.slice(0, 9)}</span>
          {code.pullRequest
            ? ` · ${code.pullRequest.provider === "gitlab" ? "MR" : "PR"} #${String(code.pullRequest.number)}`
            : ""}
          {code.pullRequest && prStatus ? (
            <span
              className="ml-2 inline-flex items-center gap-1 font-sans"
              title={prStatus.errorLines.length > 0 ? prStatus.errorLines.join("\n") : undefined}
              data-testid="result-item-pr-status"
              data-mark={prStatus.mark}
            >
              <StatusMarkDot mark={prStatus.mark} className="inline-block" />
              {prStatus.label}
            </span>
          ) : null}
        </div>
      ) : null}
      {sourceUnavailable ? <div className="text-12 text-t3">source unavailable</div> : null}
      {publishStatus ? (
        <div
          className={cn("text-12", publishStatus === "failed" ? "text-destructive" : "text-t3")}
          data-testid="result-item-publish-status"
          data-publish-status={publishStatus}
        >
          {PUBLISH_STATUS_LABEL[publishStatus]}
        </div>
      ) : null}
    </>
  );
}
