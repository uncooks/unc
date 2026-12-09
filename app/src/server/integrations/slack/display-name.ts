// What to call a Slack user, and how to make that string safe to print.
//
// Its own module because it sits between two that already point at each other:
// `directory-cache.ts` resolves the profile and `participants.ts` renders it, so
// either one owning this would close a cycle. Nothing here imports anything but
// a type.
import type { SlackUser } from "./client";

/** Long enough for a real name, short enough that a roster line stays a line. */
const DISPLAY_NAME_MAX = 80;

/**
 * Flatten, de-fence and cap a Slack display name.
 *
 * A Slack display name is attacker-controllable free text, and it reaches two
 * places that care: an agent's participant roster, where untrusted values are
 * printed inside `«»` fences, and the transcript's author snapshot. Doing it
 * ONCE here rather than at each render is what keeps the two from drifting.
 */
export function sanitizeDisplayName(value: string): string {
  // Strip the guillemets the renderer fences untrusted values with — a display
  // name containing one could otherwise close the fence early and have the rest
  // of itself read as system-rendered prose.
  const flat = value
    .replace(/[«»]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > DISPLAY_NAME_MAX ? `${flat.slice(0, DISPLAY_NAME_MAX - 1)}…` : flat;
}

/**
 * The name to show for a Slack user, in Slack's own order of preference.
 *
 * `display_name` is what the person chose to be called and is usually what the
 * workspace sees; `real_name` is the fallback Slack itself falls back to; `name`
 * is the handle, which is always present but is often an email local-part.
 *
 * Undefined when the profile carries none of them — a caller then has only the
 * id, and printing that is a decision this function does not get to make.
 */
export function slackUserDisplayName(user: SlackUser): string | undefined {
  // Slack sends `display_name: ""` for everyone who never set one, so a blank
  // value falls through like a missing one.
  return [user.profile?.display_name, user.profile?.real_name, user.name].find(
    (value) => value !== undefined && value.trim() !== "",
  );
}
