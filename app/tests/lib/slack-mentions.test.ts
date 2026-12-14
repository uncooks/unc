// Reading `<@U…>` out of Slack text, and putting a name in its place.
//
// Both halves are shared: the inbound processor extracts to decide what is
// worth a `users.info`, the transcript extracts to decide what to look up and
// substitutes what it found. Everything a miss touches is pinned here, because
// a miss is the ordinary case and it must leave the text exactly as it was.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { environmentManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  applySlackMentionNames,
  extractSlackMentionIds,
  hasUnnamedMention,
  mergeMentionIds,
  SLACK_MENTION_LOOKUP_MAX,
  SLACK_NAME_MISS_REFETCH_MS,
  SLACK_NAME_MISS_REFETCHES,
  createSlackNameEpisodes,
  slackNameMissRefetchInterval,
  slackNameRefetchInterval,
} from "@/lib/slack-mentions";

describe("extractSlackMentionIds", () => {
  it("reads plain and labelled user mentions", () => {
    expect(extractSlackMentionIds("hey <@U04ABC> and <@W05DEF|robin>, look")).toEqual([
      "U04ABC",
      "W05DEF",
    ]);
  });

  it("returns each id once, in document order", () => {
    expect(extractSlackMentionIds("<@U2> <@U1> <@U2> <@U1>")).toEqual(["U2", "U1"]);
  });

  it("ignores every entity that does not name a user", () => {
    const text = "<#C04ABC|eng> <!here> <!subteam^S04ABC> <https://example.test/@U04ABC> <@>";
    expect(extractSlackMentionIds(text)).toEqual([]);
  });

  it("stops at the cap", () => {
    const text = Array.from({ length: 40 }, (_, i) => `<@U${i}Z>`).join(" ");
    expect(extractSlackMentionIds(text)).toHaveLength(16);
    expect(extractSlackMentionIds(text, 3)).toEqual(["U0Z", "U1Z", "U2Z"]);
  });

  it("finds mentions inside a quoted shared message", () => {
    const text = [
      "did you see this?",
      "",
      "<<<slack-shared-message",
      "ping <@U04ABC>",
      "slack-shared-message>>>",
    ].join("\n");
    expect(extractSlackMentionIds(text)).toEqual(["U04ABC"]);
  });
});

describe("applySlackMentionNames", () => {
  const names = new Map([
    ["U04ABC", "robin"],
    ["W05DEF", "Robin Smith"],
  ]);

  it("substitutes a known id and drops the labelled form's stale label", () => {
    expect(applySlackMentionNames("hey <@U04ABC>, <@W05DEF|old.handle> too", names)).toBe(
      "hey @robin, @Robin Smith too",
    );
  });

  it("leaves an unknown id byte-identical", () => {
    expect(applySlackMentionNames("hey <@U99XYZ> and <@U04ABC>", names)).toBe(
      "hey <@U99XYZ> and @robin",
    );
    expect(applySlackMentionNames("hey <@U99XYZ>", new Map())).toBe("hey <@U99XYZ>");
  });

  it("substitutes every occurrence of a repeated id", () => {
    expect(applySlackMentionNames("<@U04ABC> ping <@U04ABC>", names)).toBe("@robin ping @robin");
  });

  it("does not re-read a name that itself looks like a mention", () => {
    const hostile = new Map([["U04ABC", "<@W05DEF>"]]);
    expect(applySlackMentionNames("hi <@U04ABC>", hostile)).toBe("hi @<@W05DEF>");
  });

  it("skips an empty name rather than printing a bare @", () => {
    expect(applySlackMentionNames("hi <@U04ABC>", new Map([["U04ABC", ""]]))).toBe("hi <@U04ABC>");
  });
});

describe("mergeMentionIds", () => {
  it("returns the previous array itself when nothing is new", () => {
    // Identity, not equality: a fresh array here would re-render the provider,
    // re-run the row's effect, and register again, forever.
    const prev = ["U0AAA", "U0BBB"];
    expect(mergeMentionIds(prev, ["U0BBB"])).toBe(prev);
    expect(mergeMentionIds(prev, [])).toBe(prev);
  });

  it("appends only what it has not seen", () => {
    expect(mergeMentionIds(["U0AAA"], ["U0AAA", "U0CCC"])).toEqual(["U0AAA", "U0CCC"]);
  });

  it("stops growing at the request cap, keeping what registered first", () => {
    // A transcript with more distinct mentions than one request may carry. The
    // ids already asked about keep their names; the tail renders encoded, which
    // is the same degradation a cache miss produces. The alternative — letting
    // the set grow past the server's cap — fails the whole query and blanks
    // every name at once.
    const many = Array.from({ length: SLACK_MENTION_LOOKUP_MAX + 40 }, (_, i) => `U${i}Z`);
    const merged = mergeMentionIds([], many);
    expect(merged).toHaveLength(SLACK_MENTION_LOOKUP_MAX);
    expect(merged[0]).toBe("U0Z");
    expect(mergeMentionIds(merged, ["U0LATE"])).toBe(merged);
  });
});

describe("bare ids", () => {
  it("reads a bare id an agent echoed, next to encoded ones", () => {
    expect(
      extractSlackMentionIds("ask @U057T4M4LMU and <@U07HD3GDZ45>, then @U057T4M4LMU."),
    ).toEqual(["U057T4M4LMU", "U07HD3GDZ45"]);
  });

  it("ignores short tokens, addresses, paths and ids glued to words", () => {
    const text = "@USA mail a@U057T4M4LMU x/@U057T4M4LMU @U057T4M4LMUx @U057T4M4LMU-2 @u057t4m4lmu";
    expect(extractSlackMentionIds(text)).toEqual([]);
  });

  it("substitutes a bare id and leaves an unknown one byte-identical", () => {
    const names = new Map([["U057T4M4LMU", "xuravleva"]]);
    expect(applySlackMentionNames("ask @U057T4M4LMU and @U0UNKNOWN1.", names)).toBe(
      "ask @xuravleva and @U0UNKNOWN1.",
    );
  });
});

describe("name miss revalidation", () => {
  it("sees a miss only after a lookup answered", () => {
    expect(hasUnnamedMention(["U1"], undefined)).toBe(false);
    expect(hasUnnamedMention(["U1"], {})).toBe(true);
    expect(hasUnnamedMention(["U1"], { U1: "robin" })).toBe(false);
    expect(hasUnnamedMention([], {})).toBe(false);
  });

  it("re-asks a bounded number of times, then stops", () => {
    expect(slackNameMissRefetchInterval(0)).toBe(false);
    for (let misses = 1; misses <= SLACK_NAME_MISS_REFETCHES; misses += 1)
      expect(slackNameMissRefetchInterval(misses)).toBe(SLACK_NAME_MISS_REFETCH_MS);
    expect(slackNameMissRefetchInterval(SLACK_NAME_MISS_REFETCHES + 1)).toBe(false);
  });
});

describe("name lookup refetch schedule", () => {
  // The transcript's lookup as react-query runs it: the same interval option the
  // provider passes, a real observer, and a clock that only moves when told.
  // Without a `window` react-query assumes a server and arms no refetch timer.
  beforeEach(() => {
    environmentManager.setIsServer(() => false);
    vi.useFakeTimers();
  });
  afterEach(() => {
    environmentManager.setIsServer(() => typeof window === "undefined");
    vi.useRealTimers();
  });

  const IDS = ["U1"];
  const KEY = ["slackMentionNames", IDS];

  /** One mounted transcript over `client`: its own episodes, a fresh observer. */
  function mount(client: QueryClient, answer: () => Record<string, string>, count: () => void) {
    const episodes = createSlackNameEpisodes();
    const options = () => ({
      queryKey: KEY,
      queryFn: () => {
        count();
        return Promise.resolve(answer());
      },
      refetchInterval: (query: {
        state: { data: Record<string, string> | undefined; dataUpdateCount: number };
      }) =>
        slackNameRefetchInterval(
          IDS,
          query.state,
          episodes.start(IDS, query.state.dataUpdateCount),
        ),
    });
    const observer = new QueryObserver(client, options());
    const stop = observer.subscribe(() => undefined);
    return {
      /** What `register` does when a new row shows an id that is still unnamed. */
      restart() {
        episodes.restart(IDS, client.getQueryState(KEY)?.dataUpdateCount ?? 0);
        observer.setOptions(options());
      },
      unmount: stop,
    };
  }

  function lookup(answer: () => Record<string, string>) {
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
    let fetches = 0;
    const count = () => {
      fetches += 1;
    };
    return {
      client,
      fetches: () => fetches,
      mount: () => mount(client, answer, count),
    };
  }

  it("re-asks a permanently unnamed id four times, then again after a new row shows it", async () => {
    const names = lookup(() => ({}));
    const view = names.mount();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(names.fetches()).toBe(1);
      await vi.advanceTimersByTimeAsync(SLACK_NAME_MISS_REFETCH_MS * 10);
      expect(names.fetches()).toBe(1 + SLACK_NAME_MISS_REFETCHES);
      view.restart();
      await vi.advanceTimersByTimeAsync(SLACK_NAME_MISS_REFETCH_MS * 10);
      expect(names.fetches()).toBe(1 + 2 * SLACK_NAME_MISS_REFETCHES);
    } finally {
      view.unmount();
      names.client.clear();
    }
  });

  it("opens a new episode when a transcript remounts over a lookup that spent its re-asks", async () => {
    // The query cache keeps the exhausted lookup, fetch count and all, after the
    // first transcript unmounts. The next visit must not inherit that budget.
    const names = lookup(() => ({}));
    const first = names.mount();
    await vi.advanceTimersByTimeAsync(SLACK_NAME_MISS_REFETCH_MS * 10);
    first.unmount();
    const spent = names.fetches();
    expect(spent).toBe(1 + SLACK_NAME_MISS_REFETCHES);
    const second = names.mount();
    try {
      await vi.advanceTimersByTimeAsync(SLACK_NAME_MISS_REFETCH_MS * 10);
      // The remount's own fetch opens the episode's count; four re-asks in all.
      expect(names.fetches()).toBe(spent + SLACK_NAME_MISS_REFETCHES);
    } finally {
      second.unmount();
      names.client.clear();
    }
  });

  it("stops as soon as the name lands", async () => {
    let known: Record<string, string> = {};
    const names = lookup(() => known);
    const view = names.mount();
    try {
      await vi.advanceTimersByTimeAsync(0);
      known = { U1: "robin" };
      await vi.advanceTimersByTimeAsync(SLACK_NAME_MISS_REFETCH_MS * 10);
      expect(names.fetches()).toBe(2);
    } finally {
      view.unmount();
      names.client.clear();
    }
  });
});
