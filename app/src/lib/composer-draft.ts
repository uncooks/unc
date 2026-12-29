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
