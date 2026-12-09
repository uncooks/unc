import type { HardDeletionAbandonedHook } from "@/server/db/schema";
import type {
  HardDeletionBlockedReason,
  HardDeletionConsent,
  HardDeletionState,
} from "@/server/engine/hard-deletion";

/**
 * Copy for a deletion the background job could not finish on its own. Slack
 * refusals need an owner's force resubmit; a failure retries on resubmit.
 */
export function hardDeletionBlockedCopy(reason: HardDeletionBlockedReason): string {
  switch (reason) {
    case "canvas_cleanup_permanent":
      return "Slack canvas cleanup failed — remove again to force";
    case "slack_token_revoke_blocked":
      return "Slack token revocation failed — remove again to force";
    case "failed":
      return "Deletion failed — remove again to retry";
  }
}

/**
 * The force flags an owner's resubmit carries: every consent the request
 * already holds plus the one its blocked reason needs, so successive refusals
 * add up to one combined confirmation.
 */
export function hardDeletionForceFor(
  reason: HardDeletionBlockedReason | null | undefined,
  confirmed?: HardDeletionConsent | null,
): HardDeletionConsent {
  return {
    canvases: confirmed?.canvases === true || reason === "canvas_cleanup_permanent",
    tokens: confirmed?.tokens === true || reason === "slack_token_revoke_blocked",
  };
}

/** The confirm button's label for the consents a resubmit carries. */
export function hardDeletionForceLabel(force: HardDeletionConsent, plain: string): string {
  if (force.canvases && force.tokens) return "Remove anyway and abandon canvases and tokens";
  if (force.canvases) return "Remove anyway and abandon canvases";
  if (force.tokens) return "Remove anyway and abandon token";
  return plain;
}

function abandonedHookLine(hook: HardDeletionAbandonedHook): string {
  return `${hook.repoUrl || "unknown repository"} — hook ${hook.hookId}: ${hook.reason}`;
}

/**
 * Repository hooks a deletion could not remove, which may still deliver to
 * this instance until someone deletes them in the repository's settings.
 */
export function AbandonedHooksNotice({
  outcomes,
  testId,
}: {
  outcomes: readonly { id: string; name: string; abandonedHooks: HardDeletionAbandonedHook[] }[];
  testId: string;
}) {
  const withHooks = outcomes.filter((outcome) => outcome.abandonedHooks.length > 0);
  if (withHooks.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 pt-2 text-13 text-[var(--tone-error)]" data-testid={testId}>
      <p>
        Deletion could not remove these repository webhooks. Delete them in each repository&rsquo;s
        webhook settings:
      </p>
      <ul className="list-disc pl-5">
        {withHooks.flatMap((outcome) =>
          outcome.abandonedHooks.map((hook) => (
            <li key={`${outcome.id}:${hook.projectId}:${hook.hookId}`}>
              <span className="mono">{outcome.name}</span> {abandonedHookLine(hook)}
            </li>
          )),
        )}
      </ul>
    </div>
  );
}

/**
 * The status shown beside a project or organization with an accepted
 * deletion, in regular weight whatever row styling surrounds it.
 */
export function HardDeletionStatusLabel({
  deletion,
  deletingTestId,
  blockedTestId,
}: {
  deletion: HardDeletionState;
  deletingTestId: string;
  blockedTestId: string;
}) {
  const abandoned = deletion.abandonedHooks;
  return (
    <>
      {deletion.state === "deleting" ? (
        <span
          className="font-sans text-13 font-normal whitespace-nowrap text-[var(--t3)]"
          data-testid={deletingTestId}
        >
          Deleting…
        </span>
      ) : (
        <span
          className="font-sans text-13 font-normal whitespace-nowrap text-[var(--tone-error)]"
          data-testid={blockedTestId}
        >
          {hardDeletionBlockedCopy(deletion.reason)}
        </span>
      )}
      {abandoned.length > 0 ? (
        <span
          className="font-sans text-13 font-normal whitespace-nowrap text-[var(--tone-error)]"
          data-testid={`${deletingTestId}-abandoned-hooks`}
          title={abandoned.map(abandonedHookLine).join("\n")}
        >
          {abandoned.length === 1
            ? "1 webhook left behind"
            : `${abandoned.length} webhooks left behind`}
        </span>
      ) : null}
    </>
  );
}
