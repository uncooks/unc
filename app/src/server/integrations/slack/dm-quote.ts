/** Pure rendering for quoted DM decision inputs. */
import { escapeSlackEntities } from "./entities";

/**
 * The escaped-character budget for the whole body.
 *
 * Comfortably under the sanitiser's 2,000 so that the entity escaping we
 * approximate here (links are re-escaped conservatively; see `escapedLength`)
 * can be wrong in the expensive direction without ever reaching the slice.
 */
const QUOTE_BODY_BUDGET = 1_600;

/** Between two collected messages. Not an entity, so escaping leaves it alone. */
const MESSAGE_SEPARATOR = " · ";

/**
 * Said when the quoted text is shorter than what the agent got.
 *
 * At the front, before any of the person's words, for the reason in the header.
 */
const SHORTENED_NOTICE = "(shortened here — the agent has the full text)";

/**
 * What a quote already standing in Slack is rewritten to when the words it
 * showed have been deleted.
 *
 * `chat.update` is the only repair the outbox has — there is no delete
 * operation and adding one for this would be a second way to make a message
 * disappear — so a withdrawal is an edit that replaces the person's prose with
 * a line saying it is gone. The prose itself must not survive in the thread,
 * which is the whole point: a delete is somebody taking words back, and a quote
 * that keeps a copy of them is the leak.
 *
 * Two of them, because the two situations end differently. `_ALL` is every held
 * message deleted, so nothing is ever handed to an agent. `_QUOTED` is the
 * *Start a new conversation* shape where the thread root survives and the
 * conversation goes on without the extra messages the quote covered.
 */
export const SLACK_DM_QUOTE_WITHDRAWN_ALL =
  "You deleted those messages in Slack, so nothing was carried into this conversation.";
export const SLACK_DM_QUOTE_WITHDRAWN_QUOTED =
  "You deleted the other messages this quoted, so only the one above was carried over.";

export interface SlackDmQuoteMessage {
  text: string;
  /** The message was already cut at `MESSAGE_TEXT_MAX` when it was staged. */
  textTruncated: boolean;
}

export interface SlackDmQuoteArgs {
  /**
   * `new` roots a fresh conversation at the first collected message, so that
   * one message is already visible in the thread and the others are not.
   * `continue` posts into a thread where none of them are.
   */
  mode: "new" | "continue";
  messages: readonly SlackDmQuoteMessage[];
}

/** The sanitiser's whitespace rule, applied here so the budget measures what it will. */
function collapse(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What this text will cost after the outbox escapes it.
 *
 * Deliberately unconditional, where the sanitiser leaves recognised links
 * un-escaped: over-counting a link costs a few characters of quoted prose,
 * under-counting one costs a silent slice.
 */
function escapedLength(value: string): number {
  return escapeSlackEntities(value).length;
}

/**
 * The longest prefix of `value` whose escaped form fits `budget`.
 *
 * Character by character rather than a binary search over
 * `escapeSlackEntities`: the inputs are bounded at 40,000 and the per-character
 * cost is a comparison, so the simple loop is not worth optimising and cannot
 * be off by one.
 */
function trimToEscapedBudget(value: string, budget: number): string {
  if (budget <= 0) return "";
  let cost = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    const charCost = char === "&" ? 5 : char === "<" || char === ">" ? 4 : 1;
    if (cost + charCost > budget) return value.slice(0, index);
    cost += charCost;
  }
  return value;
}

function lead(mode: "new" | "continue", count: number): string {
  if (mode === "new") {
    return count > 1
      ? `Starting a new conversation from your ${String(count)} messages.`
      : "Starting a new conversation from this.";
  }
  return count > 1
    ? `Adding your ${String(count)} messages to this conversation.`
    : "Adding this to our conversation.";
}

/**
 * The quote body, or null when there is nothing to say.
 *
 * Null only when there were no messages at all — `enqueueSlackEventNotice`
 * refuses an empty body anyway, and a decision with nothing staged has no
 * prompt to show. A file-only share, whose text is empty but which very much
 * happened, gets the heading alone: the alternative is a person watching an
 * attachment disappear into a thread that says nothing about it.
 */
export function buildSlackDmQuoteBody(args: SlackDmQuoteArgs): string | null {
  if (args.messages.length === 0) return null;
  const quoted = args.messages.map((message) => collapse(message.text)).filter(Boolean);

  const heading = lead(args.mode, args.messages.length);
  if (quoted.length === 0) return heading;
  const alreadyShort = args.messages.some((message) => message.textTruncated);

  const render = (notice: boolean): { body: string; complete: boolean } => {
    // The notice is part of the PREFIX, so the budget the excerpts are trimmed
    // against already excludes it and a slice can never be what removes it.
    const prefix = notice ? `${heading} ${SHORTENED_NOTICE} ` : `${heading} `;
    const budget = QUOTE_BODY_BUDGET - escapedLength(prefix);
    const parts: string[] = [];
    let complete = true;
    let spent = 0;
    for (const [index, text] of quoted.entries()) {
      const separator = index === 0 ? "" : MESSAGE_SEPARATOR;
      // Two straight quotes, which the escaper leaves alone. Curly quotes read
      // no better here and a Slack `>` prefix does not survive the sanitiser at
      // all.
      const overhead = escapedLength(`${separator}""`);
      const room = budget - spent - overhead;
      if (room <= 0) {
        complete = false;
        break;
      }
      const fitted = trimToEscapedBudget(text, room);
      if (fitted.length === 0) {
        complete = false;
        break;
      }
      if (fitted.length < text.length) complete = false;
      parts.push(`${separator}"${fitted}"`);
      spent += overhead + escapedLength(fitted);
      if (!complete) break;
    }
    if (parts.length === 0) return { body: prefix.trim(), complete: false };
    return { body: `${prefix}${parts.join("")}`, complete };
  };

  // Rendered with the notice first so the excerpts are trimmed against the
  // smaller budget. Dropping the notice afterwards only ever shortens the
  // result, so the no-notice render is guaranteed to fit as well.
  const withNotice = render(true);
  if (!withNotice.complete || alreadyShort) return withNotice.body;
  return render(false).body;
}
