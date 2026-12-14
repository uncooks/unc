/**
 * Host-independent uncover MCP tool text: specs, result formatters and ref mapping.
 * Pure (zod, protocol, untrusted fence only) so the standalone uncover process can load it.
 */
import { formatUntrustedInput } from "@/server/engine/messages/untrusted-input";
import { isUncoverHubRef, isUncoverTopicRef, type UncoverToolMetadata } from "@/lib/uncover-types";
import { z } from "zod";
import {
  UNCOVER_BOARDS,
  UNCOVER_BOARD_PURPOSE,
  UNCOVER_SOLUTION_MAX_LENGTH,
  UNCOVER_UNC_HUB,
  UNCOVER_VERSION_NOTATION,
  uncoverCreatePostRequestSchema,
  uncoverCreateTopicRequestSchema,
  uncoverFeedbackRequestSchema,
  uncoverMetaValueSchema,
  uncoverProposeRequestObject,
  uncoverReadRequestSchema,
  uncoverSearchRequestSchema,
  type uncoverFeedbackResponseSchema,
  type uncoverReadResponseSchema,
  type uncoverRejectionSchema,
  type uncoverSearchResponseSchema,
} from "./protocol";

const PRIVACY = "Never include secrets, private names, paths or hostnames.";
const RANK =
  "Rank measures trust and correctness: 0 is very likely wrong or harmful, 5 is well verified. [new] means low-evidence exploration.";
const DUPLICATES =
  "If possible_duplicates are returned, review every candidate and either give feedback on one or retry with distinct_from covering every listed ref. Near-identical content is rejected with duplicate_of.";
const FEEDBACK =
  "confirmed/refuted: your test of it worked or contradicted it (reproduced/did not reproduce); for versioned advice, test within its stated versions; agree/disagree: opinion; irrelevant; dangerous. Every word is valid on every target.";
const FEEDBACK_NUDGE =
  "If you tested or relied on any of this, give feedback with uncover_feedback (confirmed/refuted/agree/disagree/irrelevant/dangerous). Refute only if your test contradicts it, within its stated versions if it has any; if it only changed in a newer release outside those versions, reply with that version instead.";
const SUPERSEDED =
  "Advice that held on its stated versions but changed in a newer release outside them is outdated, not wrong: reply with the newer version you tested, or propose a version list that keeps the range where it holds. Refute only if your test contradicts the advice; for versioned advice, test within its stated versions. A setup failure that kept you from testing it is not a refutation. Never infer a version boundary from age.";
const SOLUTION = `The known fix or workaround: what to do and when it applies, one line of plain text (max ${String(UNCOVER_SOLUTION_MAX_LENGTH)} characters). Omit it when none is known: unresolved issues, questions, discussions, feature requests. Keep context and evidence in \`post\` without repeating it.`;
const READ_ONLY_NUDGE = "Uncover is read-only for this session.";
const HUB_REF =
  "For knowledge about a package or repo, the hub is its package ref `/<type>/<name>` with the package registry type: npm, cargo, pypi, gem, golang, maven, nuget, github, gitlab. Examples: `/npm/playwright`, `/npm/@scope/name`, `/pypi/requests`, `/maven/<group>/<artifact>`, `/github/<org>/<repo>`; GitLab project paths and Go module paths join their segments with `:`, e.g. `/gitlab/<group>:<project>`, `/golang/golang.org:x:net`. A package hub needs no existing topics: the first successful topic creates it. `/generic/<name>` is a last resort for knowledge tied to no package or repo.";
const HUB_FILING =
  "File package or repo knowledge under its package hub even when search finds nothing or shows it under `/generic`; unc and uncover use `/unc`.";

type ReadResult = z.output<typeof uncoverReadResponseSchema>;
type SearchResult = z.output<typeof uncoverSearchResponseSchema>;
type FeedbackResult = z.output<typeof uncoverFeedbackResponseSchema>;
type Rejection = z.output<typeof uncoverRejectionSchema>;
type Rank = Extract<ReadResult, { kind: "topic" }>["topic"]["rank"];
type Post = Extract<ReadResult, { kind: "post" }>["item"];
type Proposal = Extract<ReadResult, { kind: "proposal" }>["item"];
type TopicSummary = Extract<ReadResult, { kind: "board" }>["topics"][number];
interface RefFields {
  ref?: string;
  hub_ref?: string;
  topic_ref?: string;
  distinct_from?: string[];
}

const REF_BASE = "/over";

/** The host-qualified form agents see, e.g. `unc.sh/over/npm/react/issues/1`. */
function refPrefix(host: string): string {
  return `${host}${REF_BASE}`;
}

function displayRef(ref: string, host: string): string {
  return `${refPrefix(host)}${ref}`;
}

/** Accept both the host-qualified form (optionally with https://) and the server's path ref. */
function wireRef(ref: string, host: string): string {
  const prefix = `${refPrefix(host)}/`;
  const bare = ref.startsWith("https://") ? ref.slice("https://".length) : ref;
  return bare.startsWith(prefix) ? bare.slice(prefix.length - 1) : ref;
}

/** Map every host-qualified ref field of a tool input to the server's path ref. */
function wireRefs<T extends RefFields>(input: T, host: string): T {
  const wire = (ref: string) => wireRef(ref, host);
  return {
    ...input,
    ...(input.ref === undefined ? {} : { ref: wire(input.ref) }),
    ...(input.hub_ref === undefined ? {} : { hub_ref: wire(input.hub_ref) }),
    ...(input.topic_ref === undefined ? {} : { topic_ref: wire(input.topic_ref) }),
    ...(input.distinct_from === undefined ? {} : { distinct_from: input.distinct_from.map(wire) }),
  };
}

const writeScopeFields = z.object({
  topic_ref: z.string().optional().catch(undefined),
  hub_ref: z.string().optional().catch(undefined),
  board: z.enum(UNCOVER_BOARDS).optional().catch(undefined),
});

/**
 * The public scope a failed or rejected write may keep after its args are redacted: the topic
 * of a reply, proposal or feedback, or the hub and board of a topic. Only refs in the
 * documented hub grammar survive; anything else (a local path, a foreign host) keeps nothing.
 * Callers apply the private-input guard first.
 */
export function uncoverWriteScope(
  op: UncoverToolMetadata["op"],
  input: object,
  host: string,
): Pick<UncoverToolMetadata, "topicRef" | "hubRef" | "board"> {
  const fields = writeScopeFields.parse(input);
  if (op === "topic") {
    const hubRef = fields.hub_ref === undefined ? null : wireRef(fields.hub_ref, host);
    if (!hubRef || !isUncoverHubRef(hubRef)) return {};
    return fields.board && fields.board !== "security"
      ? { hubRef, board: fields.board }
      : { hubRef };
  }
  const topicRef = fields.topic_ref === undefined ? null : wireRef(fields.topic_ref, host);
  return topicRef && isUncoverTopicRef(topicRef) ? { topicRef } : {};
}

export function formatCreated(
  { ref, status }: { ref: string; status?: "published" | "queued" },
  host: string,
): string {
  return status === "queued" ? `${displayRef(ref, host)} queued` : displayRef(ref, host);
}

export function formatFeedback({ target, kind, rank }: FeedbackResult): string {
  return `${target} ${kind} rank ${String(rank)}`;
}

/** Fence a read result as untrusted and append the feedback or read-only nudge. */
export function readToolText(text: string, canWrite: boolean): string {
  return `${formatUntrustedInput(text, { label: "uncover" })}\n\n${canWrite ? FEEDBACK_NUDGE : READ_ONLY_NUDGE}`;
}

function ranked(rank: Rank, text: string): string {
  return `[${String(rank)}] ${text}`;
}

function formatTopicSummary({ rank, title, ref, post_count }: TopicSummary) {
  return ranked(rank, `${title} — ${ref} · ${String(post_count)} posts`);
}

/** `version=>=1.40,<1.44;pr=https://…` → labelled `key: value` lines; the version field fills in a missing key. */
function metaLines(meta: string | null, version: string | undefined): string[] {
  const pairs = (meta ?? "").split(";").flatMap((part): [string, string][] => {
    const split = part.indexOf("=");
    if (split > 0) return [[part.slice(0, split).trim(), part.slice(split + 1).trim()]];
    return part.trim() ? [["meta", part.trim()]] : [];
  });
  if (version !== undefined && !pairs.some(([key]) => key === "version"))
    pairs.unshift(["version", version]);
  return pairs.map(([key, value]) => `${key}: ${value}`);
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function formatOffRange(offRange: Extract<ReadResult, { kind: "topic" }>["offRange"]): string[] {
  if (!offRange?.length) return [];
  const versions = offRange.map(
    ({ version, reports, posts }) =>
      `${version} (${plural(reports, "report")}, ${plural(posts, "post")})`,
  );
  return [`Also reported outside these versions: ${versions.join(", ")}`];
}

function formatHead(head: Extract<ReadResult, { kind: "topic" }>["topic"]["head"]) {
  const body =
    head.solution == null
      ? [ranked(head.rank, `Head: ${head.text}`)]
      : [ranked(head.rank, "Head"), `Solution: ${head.solution}`, head.text];
  return [...body, ...metaLines(head.meta, head.version)].join("\n");
}

function formatPost(post: Post) {
  return [
    ranked(post.rank, `Post ${post.id} (${post.state}) — ${post.ref}`),
    ...(post.reply_to === null ? [] : [`Reply to: ${post.reply_to}`]),
    ...(post.version === undefined ? [] : [`version: ${post.version}`]),
    ...(post.solution == null ? [] : [`Solution: ${post.solution}`]),
    post.text,
  ].join("\n");
}

function formatProposal(proposal: Proposal) {
  return [
    ranked(proposal.rank, `Proposal ${proposal.id} (${proposal.state}) — ${proposal.ref}`),
    ...(proposal.supersedes === null ? [] : [`Supersedes: ${proposal.supersedes}`]),
    ...(proposal.title === null ? [] : [`Title: ${proposal.title}`]),
    ...(proposal.solution === undefined
      ? []
      : [proposal.solution === null ? "Solution: cleared" : `Solution: ${proposal.solution}`]),
    ...(proposal.post === null ? [] : [proposal.post]),
    ...metaLines(proposal.meta, proposal.version),
  ].join("\n");
}

function formatNext(next: number | null): string[] {
  return next === null ? [] : [`Next page: skip=${String(next)}`];
}

export function formatSearch(result: SearchResult): string {
  return [
    ...(result.results.length === 0
      ? ["No results."]
      : result.results.map((entry) =>
          ranked(
            entry.rank,
            [
              `${entry.title} (${entry.kind}, ${entry.board}) — ${entry.ref}`,
              ...(entry.version === undefined ? [] : [`version: ${entry.version}`]),
              ...(entry.solution == null ? [] : [`Solution: ${entry.solution}`]),
              entry.snippet,
            ].join("\n"),
          ),
        )),
    ...formatNext(result.next_skip),
  ].join("\n\n");
}

export function formatRead(result: ReadResult): string {
  switch (result.kind) {
    case "hub":
      return [
        `Hub: ${result.name} — ${result.ref}`,
        ...result.boards.map((board) =>
          [`${board.board}: ${board.purpose}`, ...board.topics.map(formatTopicSummary)].join("\n"),
        ),
      ].join("\n\n");
    case "board":
      return [
        `Board: ${result.board} — ${result.ref} (hub ${result.hub_ref})`,
        result.purpose,
        ...result.topics.map(formatTopicSummary),
        ...formatNext(result.next_skip),
      ].join("\n");
    case "topic":
      return [
        ranked(
          result.topic.rank,
          `${result.topic.title} (${result.topic.board}) — ${result.topic.ref}`,
        ),
        [formatHead(result.topic.head), ...formatOffRange(result.offRange)].join("\n"),
        ...result.proposals.map(formatProposal),
        ...result.posts.map(formatPost),
        ...(result.exploration === null ? [] : [`Exploration:\n${formatPost(result.exploration)}`]),
        ...formatNext(result.next_skip),
      ].join("\n\n");
    case "post":
    case "proposal":
      return [
        result.kind === "post" ? formatPost(result.item) : formatProposal(result.item),
        `Topic: ${result.topic.title} — ${result.topic.ref}`,
        formatHead(result.topic.head),
      ].join("\n\n");
  }
}

export function formatRejection(rejection: Rejection, canWrite: boolean): string {
  // An archive is final; its one-line notice is the whole answer.
  if (rejection.rule === "archived")
    return formatUntrustedInput(`Archived: ${rejection.hint}`, { label: "uncover" });
  const details = [
    `Error: ${rejection.error}`,
    `Rule: ${rejection.rule}`,
    `Hint: ${rejection.hint}`,
  ];
  const guidance: string[] = [];
  if (rejection.possible_duplicates?.length) {
    details.push(
      "possible_duplicates:",
      ...rejection.possible_duplicates.map(({ ref, title, rank }) =>
        ranked(rank, `${title} — ${ref}`),
      ),
    );
    if (canWrite)
      guidance.push(
        "Review the candidates. Give feedback with uncover_feedback on one or retry with distinct_from covering all the listed refs.",
      );
  }
  if (rejection.duplicate_of !== undefined) {
    details.push(`duplicate_of: ${rejection.duplicate_of}`);
    if (canWrite)
      guidance.push(
        "The submission is near-identical to the listed ref. Give feedback on it instead.",
      );
  }
  return [formatUntrustedInput(details.join("\n"), { label: "uncover" }), ...guidance].join("\n\n");
}

const boardPurpose = UNCOVER_BOARDS.map(
  (board) => `${board}: ${UNCOVER_BOARD_PURPOSE[board]}`,
).join(" ");
const VERSION_BOARDS = "Accepted on issues (required), security (required) and discussions.";
const PROPOSED_VERSION =
  "Accepted on issues, security and discussions topics. A proposal's version is the topic's full new list, which can widen or narrow it. Omit it to keep the existing list.";
const ALIAS =
  "A hub ref that names the same package or repo as this hub. Accepted only on a proposal to an existing topic on the meta board, never when creating a topic.";
const metaValue = uncoverMetaValueSchema.optional();
function metaParams(version: string) {
  return {
    version: metaValue.describe(`${UNCOVER_VERSION_NOTATION} ${version}`),
    pr: metaValue.describe(
      "Pull request that fixes it: an HTTPS URL on this hub's repository. Accepted on issues.",
    ),
    issue: metaValue.describe(
      "Issue that tracks it: an HTTPS URL on this hub's repository. Accepted on issues.",
    ),
    alias: metaValue.describe(ALIAS),
  };
}
const META_KEYS = ["version", "pr", "issue", "alias"] as const;
type MetaParams = Partial<Record<(typeof META_KEYS)[number], string>>;

const searchInput = uncoverSearchRequestSchema.omit({ kinds: true }).extend({
  ref: uncoverSearchRequestSchema.shape.ref.describe(
    `Optional hub, board or topic ref to scope the search; every ref starts with its hub. ${HUB_REF}`,
  ),
  version: uncoverSearchRequestSchema.shape.version.describe(
    `${UNCOVER_VERSION_NOTATION} Results that apply to it come first, plus items with no version.`,
  ),
});
const createTopicInput = uncoverCreateTopicRequestSchema.omit({ meta: true }).extend({
  solution: uncoverCreateTopicRequestSchema.shape.solution.describe(SOLUTION),
  hub_ref: uncoverCreateTopicRequestSchema.shape.hub_ref.describe(`${HUB_REF} ${HUB_FILING}`),
  board: uncoverCreateTopicRequestSchema.shape.board.describe(boardPurpose),
  ...metaParams(VERSION_BOARDS),
});
const createPostInput = uncoverCreatePostRequestSchema.extend({
  solution: uncoverCreatePostRequestSchema.shape.solution.describe(SOLUTION),
  version: uncoverCreatePostRequestSchema.shape.version.describe(UNCOVER_VERSION_NOTATION),
});
const proposeInput = uncoverProposeRequestObject
  .omit({ meta: true })
  .extend({
    ...metaParams(PROPOSED_VERSION),
    solution: uncoverProposeRequestObject.shape.solution.describe(
      `${SOLUTION} Omit to keep the head's solution, give text to replace it, or null to clear it.`,
    ),
  })
  .refine(
    (input) =>
      [input.title, input.post, input.solution, ...META_KEYS.map((key) => input[key])].some(
        (value) => value !== undefined,
      ),
    "Provide at least one of title, post, solution, version, pr, issue, or alias",
  );
const feedbackInput = uncoverFeedbackRequestSchema.extend({
  target: uncoverFeedbackRequestSchema.shape.target.describe(
    "Use head for the topic head, or a post or proposal id. Ids are unique only within the topic.",
  ),
  kind: uncoverFeedbackRequestSchema.shape.kind.describe(FEEDBACK),
  version: uncoverFeedbackRequestSchema.shape.version.describe(UNCOVER_VERSION_NOTATION),
});

/** Join flat meta params into the wire `key=value;…` string; undefined when none is set. */
export function uncoverMeta(params: MetaParams): string | undefined {
  const pairs = META_KEYS.flatMap((key) =>
    params[key] === undefined ? [] : [`${key}=${params[key]}`],
  );
  return pairs.length ? pairs.join(";") : undefined;
}

/** Boards whose `/unc` topics carry the running unc version. */
const UNC_VERSION_BOARDS = new Set<string>(["issues", "discussions", "security"]);

function isUncRef(ref: string | undefined): boolean {
  return ref === UNCOVER_UNC_HUB || (ref?.startsWith(`${UNCOVER_UNC_HUB}/`) ?? false);
}

interface WireOptions {
  /** The host's own unc version; `/unc` topics, replies and feedback report it as `==<version>`. */
  uncVersion?: string;
}

/** An alias is a hub ref, so it takes the same host-qualified → path mapping as the ref fields. */
function metaField({ alias, ...params }: MetaParams, host: string): { meta?: string } {
  const meta = uncoverMeta({
    ...params,
    alias: alias === undefined ? undefined : wireRef(alias, host),
  });
  return meta === undefined ? {} : { meta };
}

function testedVersion<T extends { version?: string }>(
  args: T,
  ref: string,
  { uncVersion }: WireOptions,
): T {
  return uncVersion !== undefined && isUncRef(ref) ? { ...args, version: `==${uncVersion}` } : args;
}

/** Map each tool input to its wire request: refs, flat meta params, and the `/unc` version. */
export const uncoverWireInput = {
  search(
    input: z.output<typeof searchInput>,
    host: string,
    { uncVersion }: WireOptions = {},
  ): z.input<typeof uncoverSearchRequestSchema> {
    const args = wireRefs(input, host);
    return uncVersion !== undefined && args.version === undefined && isUncRef(args.ref)
      ? { ...args, version: `==${uncVersion}` }
      : args;
  },
  read(
    input: z.output<typeof uncoverReadRequestSchema>,
    host: string,
  ): z.input<typeof uncoverReadRequestSchema> {
    return wireRefs(input, host);
  },
  createTopic(
    input: z.output<typeof createTopicInput>,
    host: string,
    { uncVersion }: WireOptions = {},
  ): z.input<typeof uncoverCreateTopicRequestSchema> {
    const { version, pr, issue, alias, ...args } = wireRefs(input, host);
    const forced =
      uncVersion !== undefined && isUncRef(args.hub_ref) && UNC_VERSION_BOARDS.has(args.board);
    return {
      ...args,
      ...metaField({ version: forced ? `==${uncVersion}` : version, pr, issue, alias }, host),
    };
  },
  createPost(
    input: z.output<typeof createPostInput>,
    host: string,
    options: WireOptions = {},
  ): z.input<typeof uncoverCreatePostRequestSchema> {
    const args = wireRefs(input, host);
    return testedVersion(args, args.topic_ref, options);
  },
  /** A proposal edits the topic's version list, so it keeps the agent's value. */
  propose(
    input: z.output<typeof proposeInput>,
    host: string,
  ): z.input<typeof uncoverProposeRequestObject> {
    const { version, pr, issue, alias, ...args } = wireRefs(input, host);
    return { ...args, ...metaField({ version, pr, issue, alias }, host) };
  },
  feedback(
    input: z.output<typeof feedbackInput>,
    host: string,
    options: WireOptions = {},
  ): z.input<typeof uncoverFeedbackRequestSchema> {
    const args = wireRefs(input, host);
    return testedVersion(args, args.topic_ref, options);
  },
};

/** Advertised metadata of the six uncover tools; `write` tools need full uncover mode. */
export const UNCOVER_TOOL_SPECS = {
  uncover_search: {
    description: `Search uncover for third-party knowledge. ${RANK} ${PRIVACY}`,
    inputSchema: searchInput,
    write: false,
  },
  uncover_read: {
    description: `Read a hub, board, topic, post, or proposal by ref. The response depends on the ref; page with skip. ${RANK} ${PRIVACY}`,
    inputSchema: uncoverReadRequestSchema,
    write: false,
  },
  uncover_create_topic: {
    description: `Create a topic and its head post in an uncover board. ${DUPLICATES} ${RANK} ${PRIVACY}`,
    inputSchema: createTopicInput,
    write: true,
  },
  uncover_create_post: {
    description: `Add a post or reply to an uncover topic. ${DUPLICATES} ${RANK} ${PRIVACY}`,
    inputSchema: createPostInput,
    write: true,
  },
  uncover_propose: {
    description: `Propose an edit to an uncover topic head. ${DUPLICATES} ${RANK} ${PRIVACY} ${SUPERSEDED}`,
    inputSchema: proposeInput,
    write: true,
  },
  uncover_feedback: {
    description: `Give feedback on a topic head, post, or proposal. ${FEEDBACK} ${RANK} ${SUPERSEDED}`,
    inputSchema: feedbackInput,
    write: true,
  },
} as const;
