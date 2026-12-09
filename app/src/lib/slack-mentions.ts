// Slack mention ids remain stable in stored transcript text. Web rendering
// substitutes names from account_integration_entities without provider I/O.
// This isomorphic extractor has no imports and is safe for client bundles.

/**
 * `<@U04ABC>` / `<@W04ABC>` / `<@U04ABC|label>`, or a bare `@U057T4M4LMU`.
 *
 * A `<#C…>` channel, a `<!subteam^S…>`, a broadcast and an angle-wrapped URL fail this
 * pattern, which is the point: only `@U`/`@W` names a user. The bare form is what
 * an agent writes when it echoes an id it read; it needs a real id's length and
 * a word boundary on both sides so `user@UTF8` or `@USA` stay prose.
 */
const USER_MENTION =
  /<@([UW][A-Z0-9]{1,20})(?:\|[^>]*)?>|(?<![\w@./:<])@([UW][A-Z0-9]{8,20})(?![\w-])/g;

/** Distinct ids read out of one message. Past this a message is not addressing people. */
const MAX_MENTIONS_PER_MESSAGE = 16;

/**
 * How many ids one lookup may carry.
 *
 * Imported by BOTH the `task.slackMentionNames` zod input and the provider that
 * accumulates ids in the transcript, so the browser cannot build a request the
 * server rejects. Split into two numbers, a transcript one id over the server's
 * cap would fail the whole query and render every cached name raw.
 */
export const SLACK_MENTION_LOOKUP_MAX = 100;

/** The distinct Slack user ids a text mentions, in document order, capped. */
export function extractSlackMentionIds(
  text: string,
  max: number = MAX_MENTIONS_PER_MESSAGE,
): string[] {
  const seen = new Set<string>();
  USER_MENTION.lastIndex = 0;
  for (const match of text.matchAll(USER_MENTION)) {
    const id = match[1] ?? match[2];
    if (!id) continue;
    seen.add(id);
    if (seen.size >= max) break;
  }
  return [...seen];
}

/**
 * Substitute known names into a text's mentions.
 *
 * A mention whose id is not in the map is left BYTE-IDENTICAL: a cache miss is
 * the ordinary case (nobody has resolved that person yet, the binding lost
 * access), and the encoded form is what this rendered before names existed.
 *
 * The `|label` form drops its label along with the id — the label is Slack's own
 * stale copy of the display name, and printing it beside a fresher one would
 * show the same person twice under two names.
 */
export function applySlackMentionNames(text: string, names: ReadonlyMap<string, string>): string {
  if (names.size === 0) return text;
  return text.replace(USER_MENTION, (whole, encoded?: string, bare?: string) => {
    const id = encoded ?? bare ?? "";
    const name = names.get(id);
    return name === undefined || name.length === 0 ? whole : `@${name}`;
  });
}

/**
 * Add newly seen ids to the set a transcript is asking about.
 *
 * Returns `prev` ITSELF when there is nothing new. That identity is what stops
 * the registering row's effect and the provider's state from waking each other
 * forever, so it is a contract rather than an optimisation.
 *
 * Growth stops at {@link SLACK_MENTION_LOOKUP_MAX}, keeping the ids registered
 * first. Deterministic, and the names already resolved stay resolved — a set
 * that grew past the request cap instead would fail the whole query and blank
 * every name in the transcript at once.
 */
export function mergeMentionIds(prev: string[], ids: readonly string[]): string[] {
  if (ids.length === 0 || prev.length >= SLACK_MENTION_LOOKUP_MAX) return prev;
  const fresh = ids.filter((id) => !prev.includes(id));
  if (fresh.length === 0) return prev;
  return [...prev, ...fresh].slice(0, SLACK_MENTION_LOOKUP_MAX);
}

/** How long a transcript waits before asking again about a mention that has no name yet. */
export const SLACK_NAME_MISS_REFETCH_MS = 15_000;

/** Re-asks one miss episode may spend before the transcript waits for a new row. */
export const SLACK_NAME_MISS_REFETCHES = 4;

/**
 * Whether a completed lookup left any requested id without a name.
 *
 * Names land in the shared cache after the message that mentions them is
 * already on screen (the fill runs once routing has committed), and another
 * task's fill or any other writer can land them at any time, so a miss is often
 * temporary.
 */
export function hasUnnamedMention(
  requested: readonly string[],
  names: Readonly<Record<string, string>> | undefined,
): boolean {
  return names !== undefined && requested.some((id) => !Object.hasOwn(names, id));
}

/**
 * Refetch cadence for a transcript's name lookup.
 *
 * `misses` counts completed lookups since the last reset that still left an id
 * unnamed. The first miss starts the episode. After
 * {@link SLACK_NAME_MISS_REFETCHES} re-asks it stops, because an id that stays
 * unnamed (a bot without a display name, a deleted user) would otherwise poll
 * forever. A row that renders an unnamed id again restarts the episode.
 */
export function slackNameMissRefetchInterval(misses: number): number | false {
  return misses > 0 && misses <= SLACK_NAME_MISS_REFETCHES ? SLACK_NAME_MISS_REFETCH_MS : false;
}

/**
 * Where the current miss episode of each name lookup starts, for one mounted
 * transcript: the completed-fetch count the episode counts misses from, keyed
 * by the requested id set.
 *
 * A lookup's count lives in the query cache, which outlives the transcript, so
 * a lookup retained from an earlier visit may already have spent its re-asks.
 * The first time a transcript sees a lookup it therefore treats the cached
 * answer, if any, as the episode's first miss, exactly as `restart` does when
 * a row shows an id that is still unnamed.
 */
export interface SlackNameEpisodes {
  /** The count the current episode of `ids` started after; first sight opens one. */
  start(ids: readonly string[], dataUpdateCount: number): number;
  /** Open a new episode of `ids` at the answer currently cached. */
  restart(ids: readonly string[], dataUpdateCount: number): void;
}

export function createSlackNameEpisodes(): SlackNameEpisodes {
  const starts = new Map<string, number>();
  const opened = (count: number) => Math.max(0, count - 1);
  return {
    start(ids, dataUpdateCount) {
      const key = ids.join(" ");
      const known = starts.get(key);
      if (known !== undefined) return known;
      const start = opened(dataUpdateCount);
      starts.set(key, start);
      return start;
    },
    restart(ids, dataUpdateCount) {
      starts.set(ids.join(" "), opened(dataUpdateCount));
    },
  };
}

/**
 * The `refetchInterval` of a transcript's name lookup.
 *
 * `query` is the lookup's own state; `episodeBase` is the completed-fetch count
 * the current miss episode started after (`SlackNameEpisodes.start`).
 */
export function slackNameRefetchInterval(
  requested: readonly string[],
  query: { data: Readonly<Record<string, string>> | undefined; dataUpdateCount: number },
  episodeBase: number,
): number | false {
  return hasUnnamedMention(requested, query.data)
    ? slackNameMissRefetchInterval(query.dataUpdateCount - episodeBase)
    : false;
}
