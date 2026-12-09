import { renderSlackOutboxText } from "@/server/integrations/slack/outbox-render";
import { buildAskUserModal } from "@/server/integrations/slack/ask-user";
import { pathToFileURL } from "node:url";
import { buildAppHomeView } from "@/server/integrations/slack/app-home-blocks";
import {
  canvasSemanticHash,
  renderCanvasDocument,
} from "@/server/integrations/slack/canvas-mirror";
import { parseCanvasObservation } from "@/server/integrations/slack/canvas-round-trip";
import {
  createSlackClient,
  isSlackResponseUrl,
  SlackApiError,
  type SlackClient,
} from "@/server/integrations/slack/client";
import { isAmbiguousSlackWriteError } from "@/server/integrations/slack/write-errors";
import { readFile as readFileFromDisk } from "node:fs/promises";
import {
  probeWorkObject,
  WORK_OBJECT_PHASES,
  type WorkObjectPhase,
  type WorkObjectProbeReport,
  slackHistoryReader,
  type WorkObjectHistoryReader,
} from "./slack-live-probe-work-object";

const OPERATIONS = [
  "auth",
  "thread",
  "thread-build",
  "dm",
  "canvas",
  "interactivity",
  "home",
  "mrkdwn",
  "work-object",
] as const;
type Operation = (typeof OPERATIONS)[number];

interface Check {
  name: string;
  passed: boolean;
}

interface Cleanup {
  attempted: boolean;
  succeeded: boolean;
}

interface ProbeSuccessBody {
  checks: Check[];
  cleanup: Cleanup;
  residue: boolean;
  counts?: ProbeCounts;
  submittedText?: string;
  postedTs?: string;
  anchorTs?: string;
  cleanupCommand?: string;
  home?: { hash: string; privateMetadata: string };
  workObject?: WorkObjectProbeReport;
}

interface ThreadProbeCounts {
  configuredPageLimit: number;
  expectedReplyCount: number;
  observedReplyCount: number;
  defaultPageCount: number;
  oldestPageCount: number;
  rootRepetitions: number;
}

interface BuiltThreadProbeCounts {
  configuredPageLimit: number;
  expectedReplyCount: number;
  observedReplyCount: number;
  defaultPageCount: number;
  rootRepetitions: number;
}

type ProbeCounts = ThreadProbeCounts | BuiltThreadProbeCounts;

export type ProbeOutput =
  | {
      ok: true;
      operation: Operation;
      checks: Check[];
      cleanup: Cleanup;
      residue: boolean;
      counts?: ProbeCounts;
      submittedText?: string;
      postedTs?: string;
      anchorTs?: string;
      cleanupCommand?: string;
      home?: { hash: string; privateMetadata: string };
      workObject?: WorkObjectProbeReport;
    }
  | {
      ok: false;
      operation: Operation | null;
      code: string;
      stage: string;
      cleanup?: Cleanup;
      residue?: boolean;
    };

type ParsedArgs =
  | { operation: "auth" }
  | {
      operation: "thread";
      channel: string;
      rootTs: string;
      pageLimit: number;
      expectedReplyCount: number;
    }
  | {
      operation: "thread-build";
      channelName: string;
      pageLimit: number;
      expectedReplyCount: number;
    }
  | { operation: "dm"; user: string }
  | { operation: "canvas"; channel: string; dumpRoundTrip: boolean }
  | { operation: "home"; user: string; cleanup: boolean; keep: boolean }
  | {
      operation: "mrkdwn";
      channel: string;
      cleanup: boolean;
      cleanupTs?: { postedTs: string; anchorTs: string };
    }
  | { operation: "interactivity"; responseUrl?: string; triggerId?: string }
  | {
      operation: "work-object";
      phase: WorkObjectPhase;
      channel: string;
      entityOrigin: string;
      messageTs?: string;
    };

export interface ProbeDependencies {
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  createClient?: (token: string, fetchImpl?: typeof fetch) => SlackClient;
  /** Overrides the `conversations.history` read the work-object probe makes. */
  readHistory?: WorkObjectHistoryReader;
  write?: (line: string) => void;
  /** Reads `--env-file`; defaults to the filesystem. */
  readFile?: (path: string) => Promise<string>;
}

class UsageError extends Error {
  constructor(
    readonly code = "invalid_usage",
    readonly operation: Operation | null = null,
  ) {
    super(code);
  }
}

class ProbeError extends Error {
  constructor(
    readonly stage: "execute" | "cleanup",
    readonly cleanup?: Cleanup,
    readonly residue?: boolean,
  ) {
    super(stage);
  }
}

function isOperation(value: string): value is Operation {
  return OPERATIONS.some((operation) => operation === value);
}

function assertOnly(present: ReadonlySet<string>, allowed: readonly string[]): void {
  for (const flag of present) {
    if (!allowed.includes(flag)) throw new UsageError();
  }
}

/** An https origin with nothing after it, or null. */
function workObjectOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.href === `${url.origin}/` ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * `--env-file <path>` is global and taken out before the per-operation grammar
 * runs. A repeated flag or a missing path is a usage error.
 */
export function splitSlackLiveProbeEnvFile(argv: readonly string[]): {
  envFile: string | null;
  rest: string[];
} {
  const rest: string[] = [];
  let envFile: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== "--env-file") {
      if (flag !== undefined) rest.push(flag);
      continue;
    }
    const value = argv[index + 1];
    if (envFile !== null || !value || value.startsWith("--")) throw new UsageError();
    envFile = value;
    index += 1;
  }
  return { envFile, rest };
}

/**
 * The bot token from a dotenv-style file: `KEY=VALUE` lines, optional
 * `export `, optional matching quotes, `#` comments. Every other key is
 * ignored, so a signing secret in the same file never enters the process.
 */
export function readSlackBotTokenFromEnvText(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?SLACK_BOT_OAUTH_TOKEN\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = (match[1] ?? "").trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    return value === "" ? null : value;
  }
  return null;
}

/** Parse the deliberately small, fail-closed command grammar. */
export function parseSlackLiveProbeArgs(argv: readonly string[]): ParsedArgs {
  const valueFlags = new Set([
    "--operation",
    "--channel",
    "--channel-name",
    "--root-ts",
    "--message-ts",
    "--page-limit",
    "--expected-reply-count",
    "--user",
    "--response-url",
    "--trigger-id",
    "--phase",
    "--entity-origin",
  ]);
  const booleanFlags = new Set([
    "--allow-write",
    "--ack-residue",
    "--dump-round-trip",
    "--cleanup",
    "--keep",
  ]);
  const values = new Map<string, string>();
  const present = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === undefined) throw new UsageError();
    if (!valueFlags.has(flag) && !booleanFlags.has(flag)) throw new UsageError();
    if (present.has(flag)) throw new UsageError();
    present.add(flag);
    if (booleanFlags.has(flag)) continue;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new UsageError();
    values.set(flag, value);
    index += 1;
  }

  const operationValue = values.get("--operation");
  if (!operationValue || !isOperation(operationValue)) throw new UsageError();

  if (operationValue === "auth") {
    assertOnly(present, ["--operation"]);
    return { operation: "auth" };
  }

  if (operationValue === "thread") {
    assertOnly(present, [
      "--operation",
      "--channel",
      "--root-ts",
      "--page-limit",
      "--expected-reply-count",
    ]);
    const channel = values.get("--channel");
    const rootTs = values.get("--root-ts");
    const pageLimitValue = values.get("--page-limit");
    const expectedReplyCountValue = values.get("--expected-reply-count");
    const pageLimit = Number(pageLimitValue);
    const expectedReplyCount = Number(expectedReplyCountValue);
    if (
      !channel ||
      !rootTs ||
      !/^\d+\.\d+$/.test(rootTs) ||
      !pageLimitValue ||
      !/^\d+$/.test(pageLimitValue) ||
      !Number.isInteger(pageLimit) ||
      pageLimit < 1 ||
      pageLimit > 20 ||
      !expectedReplyCountValue ||
      !/^\d+$/.test(expectedReplyCountValue) ||
      !Number.isInteger(expectedReplyCount) ||
      expectedReplyCount <= pageLimit ||
      expectedReplyCount > pageLimit * 25
    ) {
      throw new UsageError();
    }
    return { operation: "thread", channel, rootTs, pageLimit, expectedReplyCount };
  }

  if (operationValue === "thread-build") {
    assertOnly(present, [
      "--operation",
      "--allow-write",
      "--channel-name",
      "--page-limit",
      "--expected-reply-count",
    ]);
    const channelName = values.get("--channel-name");
    const pageLimitValue = values.get("--page-limit");
    const expectedReplyCountValue = values.get("--expected-reply-count");
    const pageLimit = Number(pageLimitValue);
    const expectedReplyCount = Number(expectedReplyCountValue);
    if (
      !present.has("--allow-write") ||
      !channelName ||
      !/^[a-z0-9_-]{1,80}$/.test(channelName) ||
      !pageLimitValue ||
      !/^\d+$/.test(pageLimitValue) ||
      !Number.isInteger(pageLimit) ||
      pageLimit < 1 ||
      pageLimit > 20 ||
      !expectedReplyCountValue ||
      !/^\d+$/.test(expectedReplyCountValue) ||
      !Number.isInteger(expectedReplyCount) ||
      expectedReplyCount <= pageLimit ||
      expectedReplyCount > pageLimit * 25
    )
      throw new UsageError();
    return { operation: "thread-build", channelName, pageLimit, expectedReplyCount };
  }

  if (operationValue === "dm") {
    assertOnly(present, ["--operation", "--allow-write", "--user", "--ack-residue"]);
    const user = values.get("--user");
    if (!present.has("--allow-write") || !present.has("--ack-residue") || !user) {
      throw new UsageError();
    }
    return { operation: "dm", user };
  }

  if (operationValue === "canvas") {
    assertOnly(present, ["--operation", "--allow-write", "--channel", "--dump-round-trip"]);
    const channel = values.get("--channel");
    if (!present.has("--allow-write") || !channel) throw new UsageError();
    return { operation: "canvas", channel, dumpRoundTrip: present.has("--dump-round-trip") };
  }

  if (operationValue === "mrkdwn") {
    assertOnly(present, [
      "--operation",
      "--allow-write",
      "--channel",
      "--cleanup",
      "--message-ts",
      "--root-ts",
    ]);
    const channel = values.get("--channel");
    const postedTs = values.get("--message-ts");
    const anchorTs = values.get("--root-ts");
    if (!present.has("--allow-write") || !channel) throw new UsageError();
    if (
      (postedTs === undefined) !== (anchorTs === undefined) ||
      ((postedTs !== undefined || anchorTs !== undefined) && !present.has("--cleanup")) ||
      (postedTs !== undefined && !/^\d+\.\d+$/.test(postedTs)) ||
      (anchorTs !== undefined && !/^\d+\.\d+$/.test(anchorTs))
    ) {
      throw new UsageError();
    }
    return {
      operation: "mrkdwn",
      channel,
      cleanup: present.has("--cleanup"),
      ...(postedTs !== undefined && anchorTs !== undefined
        ? { cleanupTs: { postedTs, anchorTs } }
        : {}),
    };
  }

  if (operationValue === "work-object") {
    assertOnly(present, [
      "--operation",
      "--allow-write",
      "--channel",
      "--phase",
      "--entity-origin",
      "--message-ts",
    ]);
    const channel = values.get("--channel");
    const phaseValue = values.get("--phase") ?? "matrix";
    const phase = WORK_OBJECT_PHASES.find((candidate) => candidate === phaseValue);
    const messageTs = values.get("--message-ts");
    const entityOrigin = workObjectOrigin(values.get("--entity-origin") ?? "https://unc.sh");
    if (!present.has("--allow-write") || !channel || !phase || !entityOrigin) {
      throw new UsageError();
    }
    const needsTs = phase === "update" || phase === "delete";
    if (needsTs !== (messageTs !== undefined)) throw new UsageError();
    if (messageTs !== undefined && !/^\d+\.\d+$/.test(messageTs)) throw new UsageError();
    return {
      operation: "work-object",
      phase,
      channel,
      entityOrigin,
      ...(messageTs === undefined ? {} : { messageTs }),
    };
  }

  if (operationValue === "home") {
    assertOnly(present, ["--operation", "--allow-write", "--user", "--cleanup", "--keep"]);
    const user = values.get("--user");
    const cleanup = present.has("--cleanup");
    const keep = present.has("--keep");
    if (!present.has("--allow-write") || !user || (cleanup && keep)) throw new UsageError();
    return { operation: "home", user, cleanup, keep };
  }

  assertOnly(present, ["--operation", "--allow-write", "--response-url", "--trigger-id"]);
  const responseUrl = values.get("--response-url");
  const triggerId = values.get("--trigger-id");
  if (!present.has("--allow-write") || (responseUrl !== undefined && triggerId !== undefined)) {
    throw new UsageError();
  }
  if (responseUrl === undefined && triggerId === undefined) {
    throw new UsageError("live_human_capability_required", "interactivity");
  }
  if (responseUrl !== undefined && !isSlackResponseUrl(responseUrl)) throw new UsageError();
  return {
    operation: "interactivity",
    ...(responseUrl === undefined ? {} : { responseUrl }),
    ...(triggerId === undefined ? {} : { triggerId }),
  };
}

async function probeAuth(client: SlackClient): Promise<ProbeSuccessBody> {
  await client.authTest();
  return {
    checks: [{ name: "auth_test", passed: true }],
    cleanup: { attempted: false, succeeded: false },
    residue: false,
  };
}

interface ReplyPage {
  replies: string[];
  rootCount: number;
}

function compareSlackTs(left: string, right: string): number {
  const matchLeft = /^(\d+)\.(\d+)$/.exec(left);
  const matchRight = /^(\d+)\.(\d+)$/.exec(right);
  if (!matchLeft || !matchRight) throw new ProbeError("execute");
  const secondsLeft = BigInt(matchLeft[1] ?? "");
  const secondsRight = BigInt(matchRight[1] ?? "");
  if (secondsLeft < secondsRight) return -1;
  if (secondsLeft > secondsRight) return 1;
  const fractionalWidth = Math.max(matchLeft[2]?.length ?? 0, matchRight[2]?.length ?? 0);
  const fractionLeft = (matchLeft[2] ?? "").padEnd(fractionalWidth, "0");
  const fractionRight = (matchRight[2] ?? "").padEnd(fractionalWidth, "0");
  return fractionLeft < fractionRight ? -1 : fractionLeft > fractionRight ? 1 : 0;
}

function isStrictlyAscending(values: readonly string[]): boolean {
  return values.every(
    (value, index) => index === 0 || compareSlackTs(values[index - 1] ?? "", value) < 0,
  );
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function shapeReplyPage(
  messages: Awaited<ReturnType<SlackClient["conversationsReplies"]>>["messages"],
  rootTs: string,
): ReplyPage {
  const timestamps = messages.map((message) => message.ts);
  if (timestamps.some((timestamp) => timestamp === undefined)) throw new ProbeError("execute");
  const present = timestamps as string[];
  return {
    rootCount: present.filter((timestamp) => timestamp === rootTs).length,
    replies: present.filter((timestamp) => timestamp !== rootTs),
  };
}

async function readReplyPages(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "thread" }>,
  oldest: boolean,
): Promise<ReplyPage[]> {
  const pages: ReplyPage[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (pages.length >= 25 || (cursor !== undefined && seenCursors.has(cursor))) {
      throw new ProbeError("execute");
    }
    if (cursor !== undefined) seenCursors.add(cursor);
    const page = await client.conversationsReplies({
      channel: args.channel,
      ts: args.rootTs,
      limit: args.pageLimit,
      ...(cursor === undefined ? {} : { cursor }),
      ...(oldest ? { oldest: args.rootTs } : {}),
    });
    pages.push(shapeReplyPage(page.messages, args.rootTs));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return pages;
}

function pageBlocksMove(pages: readonly ReplyPage[], direction: "backward" | "forward"): boolean {
  if (!pages.every((page) => page.replies.length > 0 && isStrictlyAscending(page.replies))) {
    return false;
  }
  return pages.every((page, index) => {
    if (index === 0) return true;
    const previous = pages[index - 1];
    if (!previous) return false;
    const previousFirst = previous.replies[0];
    const previousLast = previous.replies.at(-1);
    const currentFirst = page.replies[0];
    const currentLast = page.replies.at(-1);
    if (!previousFirst || !previousLast || !currentFirst || !currentLast) return false;
    return direction === "backward"
      ? compareSlackTs(currentLast, previousFirst) < 0
      : compareSlackTs(previousLast, currentFirst) < 0;
  });
}

async function probeThread(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "thread" }>,
): Promise<ProbeSuccessBody> {
  const defaultPages = await readReplyPages(client, args, false);
  await client.chatGetPermalink({ channel: args.channel, message_ts: args.rootTs });
  const oldestPages = await readReplyPages(client, args, true);

  const defaultRepliesInPageOrder = defaultPages.flatMap((page) => page.replies);
  const chronologicalDefault = [...defaultRepliesInPageOrder].sort(compareSlackTs);
  const chronologicalOldest = oldestPages.flatMap((page) => page.replies);
  const uniqueDefault = new Set(defaultRepliesInPageOrder);
  const uniqueOldest = new Set(chronologicalOldest);
  const defaultFirst = defaultPages[0]?.replies ?? [];
  const oldestFirst = oldestPages[0]?.replies ?? [];
  const newestExpected = chronologicalDefault.slice(-args.pageLimit);
  const oldestExpected = chronologicalDefault.slice(0, args.pageLimit);
  const rootRepetitions = [...defaultPages, ...oldestPages].reduce(
    (total, page) => total + page.rootCount,
    0,
  );
  const everyPageHasUncountedRoot = [...defaultPages, ...oldestPages].every(
    (page) => page.rootCount === 1 && page.replies.length <= args.pageLimit,
  );
  const checks: Check[] = [
    {
      name: "qualifying_thread_exceeds_limit",
      passed:
        args.expectedReplyCount > args.pageLimit &&
        chronologicalDefault.length === args.expectedReplyCount &&
        uniqueDefault.size === args.expectedReplyCount,
    },
    {
      name: "default_returns_newest_window",
      passed:
        defaultFirst.length === args.pageLimit &&
        isStrictlyAscending(defaultFirst) &&
        sameValues(defaultFirst, newestExpected),
    },
    {
      name: "default_cursors_walk_backward",
      passed: defaultPages.length > 1 && pageBlocksMove(defaultPages, "backward"),
    },
    {
      name: "oldest_bound_returns_oldest_window",
      passed:
        oldestFirst.length === args.pageLimit &&
        isStrictlyAscending(oldestFirst) &&
        sameValues(oldestFirst, oldestExpected),
    },
    {
      name: "oldest_cursors_walk_forward",
      passed:
        oldestPages.length > 1 &&
        pageBlocksMove(oldestPages, "forward") &&
        isStrictlyAscending(chronologicalOldest),
    },
    {
      name: "walks_cover_same_replies",
      passed:
        chronologicalOldest.length === args.expectedReplyCount &&
        uniqueOldest.size === args.expectedReplyCount &&
        sameValues(chronologicalOldest, chronologicalDefault),
    },
    {
      name: "root_repeats_unaccounted",
      passed:
        everyPageHasUncountedRoot &&
        defaultFirst.length + 1 === args.pageLimit + 1 &&
        oldestFirst.length + 1 === args.pageLimit + 1,
    },
  ];
  if (checks.some((check) => !check.passed)) throw new ProbeError("execute");
  return {
    checks: [...checks, { name: "permalink_read", passed: true }],
    counts: {
      configuredPageLimit: args.pageLimit,
      expectedReplyCount: args.expectedReplyCount,
      observedReplyCount: chronologicalDefault.length,
      defaultPageCount: defaultPages.length,
      oldestPageCount: oldestPages.length,
      rootRepetitions,
    },
    cleanup: { attempted: false, succeeded: false },
    residue: false,
  };
}

async function probeBuiltThread(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "thread-build" }>,
): Promise<ProbeSuccessBody> {
  let cursor: string | undefined;
  let channel: { id: string; name: string; isMember: boolean } | undefined;
  for (let page = 0; page < 25 && !channel; page += 1) {
    const listed = await client.conversationsList({ ...(cursor ? { cursor } : {}), limit: 200 });
    channel = listed.channels.find((candidate) => candidate.name === args.channelName);
    cursor = listed.nextCursor ?? undefined;
    if (!cursor) break;
  }
  // Membership is an explicit human invitation. The shipped app intentionally
  // has no channels:join scope, and a verification helper must not widen it.
  if (!channel?.isMember) throw new ProbeError("execute");

  const created: string[] = [];
  let result: ProbeSuccessBody | null = null;
  let primaryFailed = false;
  let cleanupFailed = false;
  let possibleUnknownPost = false;
  try {
    const root = await client.chatPostMessage({
      channel: channel.id,
      text: "unc paging probe root",
    });
    created.push(root.ts);
    for (let index = 1; index <= args.expectedReplyCount; index += 1) {
      const reply = await client.chatPostMessage({
        channel: channel.id,
        thread_ts: root.ts,
        text: `unc paging probe ${String(index).padStart(2, "0")}`,
      });
      created.push(reply.ts);
    }
    const threadArgs = {
      operation: "thread",
      channel: channel.id,
      rootTs: root.ts,
      pageLimit: args.pageLimit,
      expectedReplyCount: args.expectedReplyCount,
    } as const;
    const pages = await readReplyPages(client, threadArgs, false);
    await client.chatGetPermalink({ channel: channel.id, message_ts: root.ts });
    const inPageOrder = pages.flatMap((page) => page.replies);
    const chronological = [...inPageOrder].sort(compareSlackTs);
    const first = pages[0]?.replies ?? [];
    const unique = new Set(inPageOrder);
    const rootRepetitions = pages.reduce((total, page) => total + page.rootCount, 0);
    const checks: Check[] = [
      {
        name: "qualifying_thread_exceeds_limit",
        passed:
          args.expectedReplyCount > args.pageLimit &&
          chronological.length === args.expectedReplyCount &&
          unique.size === args.expectedReplyCount,
      },
      {
        name: "default_returns_newest_window",
        passed:
          first.length === args.pageLimit &&
          isStrictlyAscending(first) &&
          sameValues(first, chronological.slice(-args.pageLimit)),
      },
      {
        name: "default_cursors_walk_backward",
        passed: pages.length > 1 && pageBlocksMove(pages, "backward"),
      },
      {
        name: "root_repeats_unaccounted",
        passed: pages.every(
          (page) => page.rootCount === 1 && page.replies.length <= args.pageLimit,
        ),
      },
      { name: "permalink_read", passed: true },
    ];
    if (checks.some((check) => !check.passed)) throw new ProbeError("execute");
    result = {
      checks,
      counts: {
        configuredPageLimit: args.pageLimit,
        expectedReplyCount: args.expectedReplyCount,
        observedReplyCount: chronological.length,
        defaultPageCount: pages.length,
        rootRepetitions,
      },
      cleanup: { attempted: false, succeeded: false },
      residue: true,
    };
  } catch (error) {
    primaryFailed = true;
    possibleUnknownPost = error instanceof Error && isAmbiguousSlackWriteError(error);
  } finally {
    for (const ts of [...created].reverse()) {
      try {
        await client.chatDelete({ channel: channel.id, ts });
      } catch {
        cleanupFailed = true;
      }
    }
  }
  const cleanup = {
    attempted: created.length > 0,
    succeeded: created.length > 0 && !cleanupFailed,
  };
  if (cleanupFailed) throw new ProbeError("cleanup", cleanup, true);
  if (primaryFailed || !result) throw new ProbeError("execute", cleanup, possibleUnknownPost);
  return {
    checks: [
      { name: "preinvited_channel", passed: true },
      { name: "numbered_replies_created", passed: true },
      ...result.checks,
      { name: "all_probe_messages_deleted", passed: true },
    ],
    counts: result.counts,
    cleanup,
    residue: false,
  };
}

async function probeDm(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "dm" }>,
): Promise<ProbeSuccessBody> {
  let channelId: string | null = null;
  let rootTs: string | null = null;
  let statusMayExist = false;
  let primaryFailed = false;
  let cleanupFailed = false;
  const cleanup: Cleanup = { attempted: false, succeeded: false };
  try {
    channelId = (await client.conversationsOpen({ users: args.user })).channelId;
    const text = "unc live probe: adapter DM and Block Kit delivery";
    const root = await client.chatPostMessage({
      channel: channelId,
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: renderSlackOutboxText(text) } }],
    });
    rootTs = root.ts;
    statusMayExist = true;
    await client.assistantThreadsSetStatus({
      channel_id: channelId,
      thread_ts: rootTs,
      status: "Checking the shipped Slack adapter",
    });
    const reply = await client.chatPostMessage({
      channel: channelId,
      thread_ts: rootTs,
      text: "unc live probe: threaded reply delivery",
    });
    const replies = await client.conversationsReplies({
      channel: channelId,
      ts: rootTs,
      limit: 20,
    });
    if (!replies.messages.some((message) => message.ts === reply.ts))
      throw new ProbeError("execute");
    await client.chatGetPermalink({ channel: channelId, message_ts: rootTs });
  } catch {
    primaryFailed = true;
  } finally {
    if (statusMayExist && channelId && rootTs) {
      cleanup.attempted = true;
      try {
        await client.assistantThreadsSetStatus({
          channel_id: channelId,
          thread_ts: rootTs,
          status: "",
        });
        cleanup.succeeded = true;
      } catch {
        cleanupFailed = true;
      }
    }
  }
  if (primaryFailed) throw new ProbeError("execute");
  if (cleanupFailed) throw new ProbeError("cleanup");
  return {
    checks: [
      { name: "dm_opened", passed: true },
      { name: "block_kit_posted", passed: true },
      { name: "thread_reply_posted", passed: true },
      { name: "thread_status_set_and_cleared", passed: true },
      { name: "replies_and_permalink_read", passed: true },
    ],
    cleanup,
    residue: true,
  };
}

/**
 * Write unc's REAL projection, read it back, and report what the parser saw.
 *
 * The canvas surface is the one part of the Slack integration with no live
 * evidence behind it, and its fake asserts the
 * round trip it is supposed to test — it renders each markdown chunk to exactly
 * the `<p id>` the parser expects and strips backslash escapes on the way. So
 * every mirrored document quarantined in production while the tests stayed
 * green.
 *
 * This answers, from Slack rather than from a fixture: what id shape do body
 * blocks carry, is a title element injected and what id does IT carry, how does
 * an empty paragraph come back, and can each construct still be recognised in
 * the read-back when nothing in the canvas names it. It writes the HTML verbatim
 * so the fixture can be built from reality.
 */
/**
 * One chunk per Markdown construct unc can project, so a failure names the
 * construct that broke rather than "the document". The chunks are joined into
 * the one body the mirror writes; each is also hashed on its own so the
 * read-back can be searched for it.
 *
 * The first version of this fixture was a paragraph and a bullet list, and it
 * reported the round trip as healthy while mirrored documents holding a link
 * looped forever: no probe fixture contained a link. Adding a construct here is
 * cheap; leaving one out is how the last outage stayed invisible.
 */
// `level` spans 1-3 deliberately: a canvas accepts only those depths and
// REFUSES anything deeper with `canvas_creation_failed` / "Unsupported heading
// depth (4)", so the corpus must prove all three round-trip. A level-4 heading
// is not in the corpus because it would fail the whole write rather than the one
// chunk, which tells us nothing this probe is shaped to report.
const CANVAS_ROUND_TRIP_CHUNKS = [
  {
    name: "inline-marks",
    heading: "Inline marks",
    level: 1,
    body: "A [labelled link](https://example.com/docs) plus **bold**, *italic*, `code`, ~~strike~~.",
  },
  {
    name: "paragraph-then-list",
    heading: "Paragraph then list",
    level: 2,
    body: "**Lead in:**\n- first\n- second",
  },
  {
    name: "list-then-paragraph",
    heading: "List then paragraph",
    level: 3,
    body: "- first\n- second\nTrailing.",
  },
  {
    name: "heading-adjacency",
    heading: "Heading adjacency",
    level: 1,
    body: "Before.\n## Inner\nAfter.",
  },
  // A numbered list that NESTS. Slack accepts the write and then flattens the
  // nested item into its parent's text, so the projection has to demote the
  // whole block to bullets; this is the chunk that proves it still converges.
  {
    name: "numbered-nested",
    heading: "Numbered and nested",
    level: 2,
    body: "1. one\n2. two\n   3. deep",
  },
  // A FLAT numbered list keeps its numbers — the two cases must not be confused.
  { name: "numbered-flat", heading: "Numbered flat", level: 2, body: "1. one\n2. two" },
  // A checklist that nests only checklists is uniform, which the mixed-nesting
  // refusals say should be legal. Nothing has measured whether Slack RENDERS it.
  {
    name: "nested-checklist",
    heading: "Nested checklist",
    level: 2,
    body: "- [ ] outer\n  - [x] inner",
  },
  { name: "checklist", heading: "Checklist", level: 2, body: "- [ ] open\n- [x] done" },
  {
    name: "fenced-code",
    heading: "Fenced code",
    level: 2,
    body: "Before.\n```ts\nconst x = 1;\n```\nAfter.",
  },
  { name: "block-quote", heading: "Block quote", level: 2, body: "Before.\n> quoted\nAfter." },
  { name: "table", heading: "Table", level: 2, body: "| a | b |\n| --- | --- |\n| c | d |" },
  {
    name: "rule-and-emoji",
    heading: "Rule and emoji",
    level: 2,
    body: "Above.\n\n---\n\nBelow :tada:.",
  },
  { name: "empty-body", heading: "Empty body", level: 3, body: "" },
  { name: "hyperlink", heading: "", level: 0, body: "[task_1](https://example.com/acct/proj/1)" },
];

type CanvasRoundTripChunk = (typeof CANVAS_ROUND_TRIP_CHUNKS)[number];

/** The Markdown one chunk contributes to the probe body: its heading, then its body. */
function chunkMarkdown(chunk: CanvasRoundTripChunk): string {
  const heading = chunk.level > 0 ? `${"#".repeat(chunk.level)} ${chunk.heading}` : "";
  return [heading, chunk.body].filter(Boolean).join("\n");
}

/**
 * What the canvas actually holds where a non-converging chunk should be.
 *
 * A bare `converged: false` says a construct broke but not how, and the HTML
 * dump is 4KB of ids. Anchoring on the chunk's own heading and showing the
 * blocks after it is what turns "the nested list failed" into "Slack folded the
 * nested item into the one above it".
 */
function readBackNear(
  blocks: readonly { markdown: string }[],
  chunk: { heading: string },
): string[] {
  const at = blocks.findIndex((block) =>
    chunk.heading === ""
      ? false
      : block.markdown.replace(/^#+\s*/, "").trim() === chunk.heading.trim(),
  );
  if (at < 0) return [];
  const end = blocks.findIndex((block, index) => index > at && /^#+\s/.test(block.markdown));
  return blocks.slice(at, end < 0 ? blocks.length : end).map((block) => block.markdown);
}

/** The read-back Markdown of one run of blocks, spelled the way the observation joins them. */
function runMarkdown(blocks: readonly { markdown: string }[]): string {
  return blocks
    .map((block) => block.markdown.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Write unc's REAL projection, read it back, and report whether the body hashes
 * to what the projection intended.
 *
 * The parsed dump alone is not enough: it says what the reader saw, not whether
 * the mirror can ever settle. `converged` is the only field that answers the
 * question the mirror actually asks every pass — one semantic hash over the
 * whole read-back against one over the rendered source — and a `false` here is
 * a document that would be re-written until its budget runs out and quarantined,
 * never published.
 *
 * Convergence is ALSO measured per chunk, so a failure names the construct.
 * Searching every block range for each chunk's hash costs nothing at this size
 * and says which constructs actually survive the round trip.
 */
async function dumpCanvasRoundTrip(
  client: SlackClient,
  canvasId: string,
  write: (line: string) => void,
): Promise<void> {
  const chunks = CANVAS_ROUND_TRIP_CHUNKS;
  const source = chunks.map(chunkMarkdown).join("\n\n");
  const markdownSent = renderCanvasDocument(source);
  await client.canvasesEdit({
    canvas_id: canvasId,
    changes: [
      {
        operation: "replace",
        document_content: { type: "markdown", markdown: markdownSent },
      },
    ],
  });
  const download = await client.canvasesDownloadHtml({ canvas_id: canvasId });
  const observation = parseCanvasObservation(download.html, download.title);
  const body = observation.blocks;
  const convergence = chunks.map((chunk) => {
    const wanted = canvasSemanticHash(renderCanvasDocument(chunkMarkdown(chunk)));
    let matched: { at: number; ids: string[] } | null = null;
    for (let at = 0; at < body.length && !matched; at += 1) {
      for (let length = 1; at + length <= body.length; length += 1) {
        const run = body.slice(at, at + length);
        if (canvasSemanticHash(runMarkdown(run)) !== wanted) continue;
        matched = { at, ids: run.map((block) => block.id) };
        break;
      }
    }
    return {
      name: chunk.name,
      heading: chunk.heading,
      // Whether ANY run of blocks reads back as this chunk's projection, which
      // is what says the construct itself round-trips.
      converged: matched !== null,
      ...(matched ? { blockIds: matched.ids } : { readBack: readBackNear(body, chunk) }),
    };
  });
  write(
    JSON.stringify({
      roundTrip: {
        title: download.title,
        markdownSent,
        html: download.html,
        // The comparison the mirror's reconcile pass makes.
        converged: canvasSemanticHash(observation.markdown) === canvasSemanticHash(markdownSent),
        convergence,
        nonConverging: convergence.filter((entry) => !entry.converged).map((entry) => entry.name),
        parsed: {
          markdown: observation.markdown,
          blocks: observation.blocks,
          losses: observation.losses,
          unresolvedContainers: observation.unresolvedContainers,
        },
      },
    }),
  );
}

async function probeCanvas(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "canvas" }>,
  write: (line: string) => void,
): Promise<ProbeSuccessBody> {
  let canvasId: string | null = null;
  let accessMayExist = false;
  let primaryFailed = false;
  let cleanupFailed = false;
  const cleanup: Cleanup = { attempted: false, succeeded: false };
  const marker = "unc-live-probe-section";
  try {
    canvasId = (
      await client.canvasesCreate({
        title: "unc live probe",
        document_content: { type: "markdown", markdown: `# unc live probe\n${marker}` },
      })
    ).canvasId;
    const sections = await client.canvasesSectionsLookup({
      canvas_id: canvasId,
      criteria: { contains_text: marker },
    });
    const sectionId = sections.sections[0]?.id;
    if (!sectionId) throw new ProbeError("execute");
    await client.canvasesEdit({
      canvas_id: canvasId,
      changes: [
        {
          operation: "replace",
          section_id: sectionId,
          document_content: { type: "markdown", markdown: "unc live probe: edited" },
        },
      ],
    });
    accessMayExist = true;
    await client.canvasesAccessSet({
      canvas_id: canvasId,
      access_level: "read",
      channel_ids: [args.channel],
    });
    if (args.dumpRoundTrip) await dumpCanvasRoundTrip(client, canvasId, write);
  } catch {
    primaryFailed = true;
  } finally {
    if (canvasId) {
      cleanup.attempted = true;
      let allSucceeded = true;
      if (accessMayExist) {
        try {
          await client.canvasesAccessDelete({ canvas_id: canvasId, channel_ids: [args.channel] });
        } catch {
          allSucceeded = false;
          cleanupFailed = true;
        }
      }
      try {
        await client.canvasesDelete({ canvas_id: canvasId });
      } catch {
        allSucceeded = false;
        cleanupFailed = true;
      }
      cleanup.succeeded = allSucceeded;
    }
  }
  if (primaryFailed) throw new ProbeError("execute");
  if (cleanupFailed) throw new ProbeError("cleanup");
  return {
    checks: [
      { name: "canvas_created", passed: true },
      { name: "canvas_section_looked_up", passed: true },
      { name: "canvas_edited", passed: true },
      { name: "channel_access_set", passed: true },
      { name: "canvas_cleaned_up", passed: true },
    ],
    cleanup,
    residue: false,
  };
}

const MRKDWN_CORPUS = `**bold**

*asterisk italic* and _underscore italic_

~~strike~~

# h1 heading

## h2 heading

- outer bullet
  - nested bullet with **bold**

1. ordered one
2. ordered two

[labelled link](https://example.com/labelled) and bare https://example.com/bare

Inline \`code\`.

\`\`\`text
**not bold**
<@U07HD3GDZ45>
<!here>
\`\`\`

> quoted first line
> quoted second line

single newline one
single newline two

new paragraph after a blank line

[protected id href](https://wiki.internal/people/@U0123ABCDE)

entities: rock & roll, 2 < 3, 4 > 1`;

async function probeMrkdwn(
  client: SlackClient,
  _token: string,
  args: Extract<ParsedArgs, { operation: "mrkdwn" }>,
): Promise<ProbeSuccessBody> {
  if (args.cleanupTs) {
    const cleanup: Cleanup = { attempted: true, succeeded: false };
    try {
      await client.chatDelete({ channel: args.channel, ts: args.cleanupTs.postedTs });
      await client.chatDelete({ channel: args.channel, ts: args.cleanupTs.anchorTs });
      cleanup.succeeded = true;
    } catch {
      throw new ProbeError("cleanup", cleanup, true);
    }
    return {
      checks: [{ name: "retained_mrkdwn_messages_deleted", passed: true }],
      cleanup,
      residue: false,
    };
  }

  const auth = await client.authTest();
  if (!auth.team_id || !auth.user_id) throw new ProbeError("execute");
  let anchorTs: string | null = null;
  let postedTs: string | null = null;
  let failed = false;
  let possibleResidue = false;
  let cleanupAttempted = false;
  try {
    anchorTs = (
      await client.chatPostMessage({ channel: args.channel, text: "unc mrkdwn live probe" })
    ).ts;
    const result = await client.chatPostMessage({
      channel: args.channel,
      thread_ts: anchorTs,
      text: renderSlackOutboxText(MRKDWN_CORPUS),
    });
    postedTs = result.ts;
  } catch (error) {
    if (error instanceof Error && isAmbiguousSlackWriteError(error)) possibleResidue = true;
    failed = true;
  } finally {
    if ((args.cleanup || failed) && postedTs) {
      cleanupAttempted = true;
      try {
        await client.chatDelete({ channel: args.channel, ts: postedTs });
      } catch {
        throw new ProbeError("cleanup", { attempted: true, succeeded: false }, true);
      }
    }
    if ((args.cleanup || failed) && anchorTs) {
      cleanupAttempted = true;
      try {
        await client.chatDelete({ channel: args.channel, ts: anchorTs });
      } catch {
        throw new ProbeError("cleanup", { attempted: true, succeeded: false }, true);
      }
    }
  }
  if (failed || !postedTs || !anchorTs) {
    throw new ProbeError(
      "execute",
      { attempted: cleanupAttempted, succeeded: cleanupAttempted && !possibleResidue },
      possibleResidue,
    );
  }
  return {
    checks: [
      { name: "production_post_conversation_path", passed: true },
      { name: "mrkdwn_corpus_posted", passed: true },
    ],
    cleanup: { attempted: args.cleanup, succeeded: args.cleanup },
    residue: !args.cleanup,
    submittedText: MRKDWN_CORPUS,
    postedTs,
    anchorTs,
  };
}

async function probeHome(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "home" }>,
): Promise<ProbeSuccessBody> {
  const privateMetadata = "unc-home-live-probe:v1";
  const activityAt = new Date("2026-08-21T12:34:56.000Z");
  const view = {
    ...buildAppHomeView({
      kind: "index",
      openOverflowed: true,
      open: [
        {
          refId: "probe-dm",
          kind: "dm",
          taskNumber: 101,
          title: "DM title with <angle> & ampersand",
          status: "running",
          activityAt,
          permalink: "https://slack.com/",
          taskUrl: "https://example.com/live/probe/101",
        },
        {
          refId: "probe-breakout",
          kind: "breakout",
          taskNumber: 102,
          title: "Breakout without a permalink",
          status: "pending",
          activityAt,
          taskUrl: "https://example.com/live/probe/102",
        },
      ],
      closed: [
        {
          refId: "probe-closed",
          kind: "dm",
          taskNumber: 103,
          title: "Closed conversation",
          status: "completed",
          activityAt,
          closedAt: new Date("2026-08-21T13:00:00.000Z"),
          permalink: "https://slack.com/",
        },
      ],
    }),
    private_metadata: privateMetadata,
  };
  const cleanup: Cleanup = { attempted: false, succeeded: false };
  let final: Awaited<ReturnType<SlackClient["viewsPublish"]>> | null = null;
  let staleConflicted = false;
  try {
    const initial = await client.viewsPublish({ user_id: args.user, view });
    const current = await client.viewsPublish({ user_id: args.user, view, hash: initial.hash });
    try {
      await client.viewsPublish({ user_id: args.user, view, hash: initial.hash });
    } catch (error) {
      if (!(error instanceof SlackApiError && error.code === "hash_conflict")) throw error;
      staleConflicted = true;
    }
    if (!staleConflicted || current.hash === initial.hash) throw new ProbeError("execute");
    final = await client.viewsPublish({ user_id: args.user, view });
    if (final.privateMetadata !== privateMetadata) throw new ProbeError("execute");
  } finally {
    if (args.cleanup) {
      cleanup.attempted = true;
      try {
        await client.viewsPublish({
          user_id: args.user,
          view: {
            ...buildAppHomeView({
              kind: "connect",
              slackUserId: args.user,
              claimButton: false,
              notice: "The unc App Home live probe was cleaned up.",
            }),
            private_metadata: "unc-home-live-probe:cleaned",
          },
        });
        cleanup.succeeded = true;
      } catch {
        throw new ProbeError("cleanup", cleanup, true);
      }
    }
  }
  return {
    checks: [
      { name: "production_home_view_published", passed: true },
      { name: "current_hash_succeeded", passed: true },
      { name: "stale_hash_conflicted", passed: true },
      { name: "hashless_publish_succeeded", passed: true },
      { name: "private_metadata_echoed", passed: true },
      args.keep
        ? { name: "production_home_view_retained", passed: true }
        : { name: "cleanup_placeholder_published", passed: !args.cleanup || cleanup.succeeded },
    ],
    cleanup,
    residue: !args.cleanup,
    ...(args.keep
      ? {
          cleanupCommand: `pnpm probe:slack --operation home --allow-write --user ${args.user} --cleanup`,
        }
      : {}),
    home: { hash: final.hash, privateMetadata: final.privateMetadata ?? "" },
  };
}

async function probeInteractivity(
  client: SlackClient,
  args: Extract<ParsedArgs, { operation: "interactivity" }>,
): Promise<ProbeSuccessBody> {
  const checks: Check[] = [{ name: "live_human_capability_supplied", passed: true }];
  if (args.responseUrl) {
    await client.postInteractionResponse({
      responseUrl: args.responseUrl,
      text: "unc live probe: response URL delivery",
    });
    checks.push({ name: "interaction_response_sent", passed: true });
  } else if (args.triggerId) {
    await client.viewsOpen({
      trigger_id: args.triggerId,
      view: buildAskUserModal({
        questions: [{ content: "unc live probe: modal delivery" }],
        todoSeq: 1,
        metadata: { v: 1, tok: "live-probe" },
      }),
    });
    checks.push({ name: "interactive_modal_opened", passed: true });
  } else {
    throw new ProbeError("execute");
  }
  return { checks, cleanup: { attempted: false, succeeded: false }, residue: false };
}

async function execute(
  client: SlackClient,
  token: string,
  args: ParsedArgs,
  write: (line: string) => void,
  envFile: string | null,
  fetchImpl: typeof fetch | undefined,
  readHistory: WorkObjectHistoryReader | undefined,
): Promise<Extract<ProbeOutput, { ok: true }>> {
  let result: ProbeSuccessBody;
  switch (args.operation) {
    case "auth":
      result = await probeAuth(client);
      break;
    case "thread":
      result = await probeThread(client, args);
      break;
    case "thread-build":
      result = await probeBuiltThread(client, args);
      break;
    case "dm":
      result = await probeDm(client, args);
      break;
    case "canvas":
      result = await probeCanvas(client, args, write);
      break;
    case "mrkdwn":
      result = await probeMrkdwn(client, token, args);
      break;
    case "home":
      result = await probeHome(client, args);
      break;
    case "interactivity":
      result = await probeInteractivity(client, args);
      break;
    case "work-object":
      result = await probeWorkObject(client, {
        phase: args.phase,
        channel: args.channel,
        entityOrigin: args.entityOrigin,
        ...(args.messageTs === undefined ? {} : { messageTs: args.messageTs }),
        ...(envFile === null ? {} : { envFile }),
        readHistory: readHistory ?? slackHistoryReader(token, fetchImpl),
      });
      break;
  }
  return { ok: true, operation: args.operation, ...result };
}

function defaultWrite(line: string): void {
  process.stdout.write(line);
}

/** Run one probe and return the process exit code. Exactly one JSON line is emitted. */
export async function runSlackLiveProbe(
  argv: readonly string[],
  dependencies: ProbeDependencies = {},
): Promise<number> {
  const write = dependencies.write ?? defaultWrite;
  let args: ParsedArgs;
  let envFile: string | null;
  try {
    const split = splitSlackLiveProbeEnvFile(argv);
    envFile = split.envFile;
    args = parseSlackLiveProbeArgs(split.rest);
  } catch (error) {
    const usage = error instanceof UsageError ? error : new UsageError();
    const failure: ProbeOutput = {
      ok: false,
      operation: usage.operation,
      code: usage.code,
      stage: "parse",
    };
    write(`${JSON.stringify(failure)}\n`);
    return 2;
  }

  let token = (dependencies.env ?? process.env).SLACK_BOT_OAUTH_TOKEN;
  if (envFile !== null) {
    try {
      token =
        readSlackBotTokenFromEnvText(
          await (dependencies.readFile ?? ((path) => readFileFromDisk(path, "utf8")))(envFile),
        ) ?? undefined;
    } catch {
      token = undefined;
    }
  }
  if (!token) {
    const failure: ProbeOutput = {
      ok: false,
      operation: args.operation,
      code: "missing_credentials",
      stage: "config",
    };
    write(`${JSON.stringify(failure)}\n`);
    return 2;
  }

  const createClient =
    dependencies.createClient ??
    ((clientToken: string, fetchImpl?: typeof fetch) =>
      createSlackClient({ token: clientToken, fetchImpl }));
  try {
    const client = createClient(token, dependencies.fetchImpl);
    const success = await execute(
      client,
      token,
      args,
      write,
      envFile,
      dependencies.fetchImpl,
      dependencies.readHistory,
    );
    write(`${JSON.stringify(success)}\n`);
    return 0;
  } catch (error) {
    const failure: ProbeOutput = {
      ok: false,
      operation: args.operation,
      code: "probe_failed",
      stage: error instanceof ProbeError ? error.stage : "execute",
      ...(error instanceof ProbeError && error.cleanup
        ? { cleanup: error.cleanup, residue: error.residue === true }
        : {}),
    };
    write(`${JSON.stringify(failure)}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runSlackLiveProbe(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
