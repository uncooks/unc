/**
 * Composer draft recovery — what happens to a typed message when its send fails.
 *
 * Both chat composers clear the draft the moment the user hits send, so the
 * editor is empty while the request is in flight. That is the right optimistic
 * feel, but it means a rejected send (offline blip, 502, server error) would
 * otherwise destroy the message: the mutation only ever toasted, and the text
 * was gone. These helpers are the recovery half of that trade — the send paths
 * in `task-chat-view` / `manager-chat-view` put the text back and say why.
 *
 * Lives here rather than in either view because the two views own separate send
 * paths (different mutations, different spawn semantics) and would otherwise
 * grow two different recovery behaviours — which is exactly how the composer
 * shell itself drifted before it was shared.
 */

/**
 * Merge a failed send's text back into whatever is in the composer now.
 *
 * The user can keep typing while a send is in flight, so a plain `setDraft` on
 * failure would clobber the newer text — trading one lost message for another.
 * Rules:
 *  - empty composer (the common case): the failed text, verbatim;
 *  - composer already contains the failed text (double restore, or the user
 *    retyped it): leave it alone rather than duplicating it;
 *  - otherwise: failed text first, then a blank line, then what was typed —
 *    the failed message is the one the user is about to re-send, so it leads.
 *
 * Never inserts error copy: only the user's own text ever enters the composer.
 */
export function mergeRestoredDraft(failed: string, current: string): string {
  if (!failed) return current;
  if (!current.trim()) return failed;
  if (current.includes(failed)) return current;
  return `${failed}\n\n${current}`;
}

/**
 * Fetch-level failures surface as a `TypeError` whose message is whatever the
 * engine chose — Chromium `Failed to fetch`, Firefox `NetworkError when
 * attempting to fetch resource.`, Safari `Load failed`. tRPC wraps them but
 * keeps the message, so matching the text is the only portable signal; there is
 * no error code to switch on.
 */
function isNetworkFailure(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes("failed to fetch") ||
    m.includes("networkerror") ||
    m.includes("network error") ||
    m.includes("network request failed") ||
    m.includes("load failed")
  );
}

/**
 * What a failed send hands the copy helper: a tRPC/`Error` rejection, a bare
 * message, or nothing. Spelled out rather than `unknown` so callers narrow at
 * the boundary (a `catch` binding) instead of here.
 */
export type ComposerSendError = Error | { message?: string | null } | string | null;

/**
 * Toast copy for a failed composer send. Goes to `toast.error`, never into the
 * composer.
 *
 * A raw `Failed to fetch` tells the user nothing about what happened to the
 * thing they cared about — their message. Every branch therefore says where the
 * message went, so "was it sent?" is never a question. Non-network errors keep
 * the server's own message (it is the specific, actionable part) and only gain
 * the reassurance as a suffix.
 */
export function composerSendErrorMessage(error: ComposerSendError): string {
  const message = (typeof error === "string" ? error : (error?.message ?? "")).trim();
  if (!message || isNetworkFailure(message)) {
    return "Network error — message not sent. It's back in the composer, try again.";
  }
  return `${message} — your message is back in the composer.`;
}
