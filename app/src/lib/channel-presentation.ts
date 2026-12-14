import type { IntegrationInputPresentationJson } from "@/server/db/json-types";

/**
 * Words for the transcript rows that show traffic with a task's channels: who
 * wrote in, what kind of event fired, and what an agent did when it posted.
 * Pure, so the rows, the minimap and the tests read one source.
 */

type IntegrationAuthor = IntegrationInputPresentationJson["author"];

export function providerDisplayName(provider: string): string {
  switch (provider) {
    case "slack":
      return "Slack";
    case "github":
      return "GitHub";
    case "gitlab":
      return "GitLab";
    case "webhook":
    case "outgoing_webhook":
      return "Webhook";
    case "schedule":
      return "Schedule";
    default:
      return provider.replaceAll("_", " ");
  }
}

function isForgeProvider(provider: string): boolean {
  return provider === "github" || provider === "gitlab";
}

/**
 * The author as a label, from the event alone plus whatever names the caller
 * resolved. `id` is a provider id the label shows beside the name, because a
 * person who is not a member is only who their id says: a Slack display name
 * is theirs to set, so it never stands alone.
 */
export function integrationAuthorLabel(
  author: IntegrationAuthor,
  provider: string,
  resolved: { memberName?: string; providerName?: string } = {},
): { name: string; id?: string } {
  switch (author.kind) {
    case "member":
      return {
        name:
          resolved.memberName ??
          (author.login ? `@${author.login}` : `${providerDisplayName(provider)} member`),
      };
    case "external":
      if (author.login) return { name: `@${author.login}` };
      return resolved.providerName
        ? { name: resolved.providerName, id: author.providerUserId }
        : { name: author.providerUserId };
    case "bot":
      return { name: `${providerDisplayName(provider)} bot` };
    case "machine":
      return { name: providerDisplayName(provider) };
  }
}

/** The rail label of a machine event: what fired it, in a word. */
export function channelEventLabel(provider: string): string {
  if (isForgeProvider(provider)) return "CI";
  return providerDisplayName(provider);
}

/** The verb of an agent's post, by where it went. */
export function channelPostVerb(provider: string): string {
  if (isForgeProvider(provider)) return "commented on";
  if (provider === "outgoing_webhook" || provider === "webhook") return "sent to";
  return "posted to";
}

/** The first line with any text on it, for a one-line preview. */
export function firstTextLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}
