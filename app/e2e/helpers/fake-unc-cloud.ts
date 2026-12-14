import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Agent, fetch as undiciFetch } from "undici";
import { z } from "zod";
import { isJsonObject, jsonValueSchema, type JsonValue } from "@/lib/json-value";
import {
  UNCOVER_API_PATHS,
  UNCOVER_BOARD_PURPOSE,
  UNCOVER_BOARDS,
  UNCOVER_REJECTION_STATUSES,
  UNCOVER_ITEM_STATES,
  UNCOVER_UNC_HUB,
  uncoverMeRequestSchema,
  uncoverMeResponseSchema,
  uncoverRetractRequestSchema,
  uncoverRetractResponseSchema,
  uncoverCreatePostRequestSchema,
  uncoverCreatePostResponseSchema,
  uncoverCreateTopicRequestSchema,
  uncoverCreateTopicResponseSchema,
  uncoverFeedbackRequestSchema,
  uncoverFeedbackResponseSchema,
  uncoverIdempotencyKeySchema,
  uncoverProposeRequestSchema,
  uncoverProposeResponseSchema,
  uncoverReadRequestSchema,
  uncoverReadResponseSchema,
  uncoverRejectionSchema,
  uncoverSearchRequestSchema,
  uncoverSearchResponseSchema,
} from "@/server/uncover/protocol";
import { createLoopbackTlsCertificate } from "./fake-gitlab";

const AUTH = "/api/auth/oauth2";
const CLOUD = "/api/cloud/v1";
const CALLBACK = "/api/auth/callback/unc_cloud";
const PROOF = "/api/unc-cloud/v1/instance";
const PROOF_TIMEOUT_MS = 4_000;
const MAX_BODY_BYTES = 1_048_576;
const DAY_MS = 86_400_000;
const ACCESS_SECONDS = 600;
const CODE_MS = 300_000;
const KID = "fake-unc-cloud-es256";

export const FAKE_UNC_CLOUD_CONTROL_KEY_ENV = "UNC_E2E_UNC_CLOUD_CONTROL_KEY";
export const FAKE_UNC_CLOUD_IDENTITY_COOKIE = "unc_e2e_cloud_identity";
export const FAKE_UNC_CLOUD_CONTROL_PATH = "/__e2e/unc-cloud";

const uncoverEndpoints = {
  uncoverSearch: ["POST", UNCOVER_API_PATHS.search],
  uncoverRead: ["POST", UNCOVER_API_PATHS.read],
  uncoverCreateTopic: ["POST", UNCOVER_API_PATHS.createTopic],
  uncoverCreatePost: ["POST", UNCOVER_API_PATHS.createPost],
  uncoverPropose: ["POST", UNCOVER_API_PATHS.propose],
  uncoverFeedback: ["POST", UNCOVER_API_PATHS.feedback],
  uncoverMe: ["POST", UNCOVER_API_PATHS.me],
  uncoverRetract: ["POST", UNCOVER_API_PATHS.retract],
} as const;
type UncoverEndpoint = keyof typeof uncoverEndpoints;
const endpoints = {
  register: ["POST", `${AUTH}/register`],
  verify: ["POST", `${CLOUD}/instance/verify`],
  replace: ["PUT", /^\/api\/auth\/oauth2\/register\/([a-f\d-]+)$/],
  capabilities: ["GET", `${CLOUD}/capabilities`],
  authorize: ["GET", `${AUTH}/authorize`],
  token: ["POST", `${AUTH}/token`],
  jwks: ["GET", "/api/auth/jwks"],
  ack: ["POST", /^\/api\/cloud\/v1\/grants\/([a-f\d-]+)\/ack$/],
  revoke: ["POST", `${AUTH}/revoke`],
  billing: ["GET", `${CLOUD}/billing`],
  ...uncoverEndpoints,
} as const;
type Endpoint = keyof typeof endpoints;
type OAuthEndpoint = Exclude<Endpoint, UncoverEndpoint>;
const endpointNames = Object.keys(endpoints) as Endpoint[];

const org = z.object({ id: z.string().min(1), slug: z.string().min(1), role: z.string().min(1) });
const identity = z.object({
  sub: z.string().min(1),
  email: z.email(),
  orgs: z.array(org),
  consentOrgId: z.string().min(1),
  cancel: z.boolean().optional(),
  tamperState: z.boolean().optional(),
  githubLinked: z.boolean().optional(),
});
const features = z.object({ account: z.boolean(), runtimes: z.boolean(), uncover: z.boolean() });
const capabilities = z.object({
  features,
  cloudRuntimeProtocolVersions: z.array(z.int()),
  // Advertise malformed/short TTLs too, to exercise the client's parser and clock.
  ttlSeconds: z.number(),
});

const registration = z
  .object({
    redirect_uris: z.tuple([z.string()]),
    client_name: z.literal("unc"),
    grant_types: z.tuple([z.literal("authorization_code"), z.literal("refresh_token")]),
    response_types: z.tuple([z.literal("code")]),
    token_endpoint_auth_method: z.literal("client_secret_basic"),
    scope: z.string(),
    software_id: z.literal("unc"),
    software_version: z.string(),
    unc_runtime_protocol_version: z.int(),
  })
  .strict();

const replacement = registration.extend({ client_id: z.string(), client_secret: z.string() });
const faultSchema = z.object({
  endpoint: z.enum(endpointNames),
  before: z.string().min(1).optional(),
  after: z.string().min(1).optional(),
  response: z.object({ status: z.int().min(200).max(599), body: jsonValueSchema }).optional(),
  drop: z.boolean().optional(),
  omit: z.array(z.string()).optional(),
  // Uncover only: wait for a request whose body names this `ref`; other requests pass it by.
  ref: z.string().min(1).optional(),
  // On uncover search success or any uncover rejection, echo the actual bearer on the wire.
  echoBearer: z.boolean().optional(),
});

type Identity = z.infer<typeof identity>;
type Org = z.infer<typeof org>;
type Capabilities = z.infer<typeof capabilities>;
type Fault = z.infer<typeof faultSchema>;
type Registration = z.infer<typeof registration>;

interface Instance {
  clientId: string;
  secret: string;
  rat: string;
  registrationUri: string;
  state: "pending" | "active" | "expired" | "revoked";
  createdAt: number;
  origin: string;
  revision: number;
  metadata: Registration;
}

interface Consent {
  gid: string;
  clientId: string;
  sub: string;
  email: string;
  org: Org;
  scope: string;
  issuedAt: number;
  redirectUri: string;
  challenge: string;
}

interface Grant {
  gid: string;
  clientId: string;
  sub: string;
  org: Org;
  scope: string;
  gen: number;
  issuedAt: number;
  lastRefreshAt: number;
  state: "issued" | "active" | "expired" | "superseded" | "revoked";
}

interface Head {
  clientId: string;
  sub: string;
  nextGen: number;
  ackedGen: number;
}

interface RequestLog {
  endpoint: Endpoint;
  auth: "basic" | "bearer" | "anonymous";
  clientId: string | null;
  grantType: "authorization_code" | "refresh_token" | null;
  subject?: string | null;
  scope?: string | null;
  idempotencyKey?: string | null;
  uncover?: JsonValue;
}

type UncoverTopicView = Extract<z.infer<typeof uncoverReadResponseSchema>, { kind: "topic" }>;
interface UncoverTopic extends Pick<UncoverTopicView, "topic" | "posts" | "proposals"> {
  hubRef: string;
}
type MeItem = z.infer<typeof uncoverMeResponseSchema>["items"][number];
type ItemState = (typeof UNCOVER_ITEM_STATES)[number];
interface ItemRecord {
  subject: string;
  kind: "topic" | "post" | "proposal";
  topicRef: string;
  excerpt: string;
  rank: "new" | number;
  state: ItemState;
  retracted: boolean;
  createdAt: string;
  ordinal: number;
}
type RecordedFeedback = Pick<
  Extract<MeItem, { kind: "feedback" }>,
  "feedback" | "target" | "target_ref" | "topic_ref" | "created_at"
>;

const itemPatch = z.object({
  ref: z.string(),
  state: z.enum(UNCOVER_ITEM_STATES).optional(),
  excerpt: z.string().max(127).optional(),
});
const seedTopic = uncoverCreateTopicRequestSchema.extend({
  subject: z.string().min(1),
  state: z.enum(UNCOVER_ITEM_STATES).optional(),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function createBarrier() {
  return { reached: deferred(), released: deferred(), arrived: false };
}

function newScenario() {
  return {
    instances: new Map<string, Instance>(),
    identities: new Map<string, Identity>(),
    memberships: new Map<string, Org[]>(),
    consents: new Map<string, Consent>(),
    grants: new Map<string, Grant>(),
    heads: new Map<string, Head>(),
    refreshTokens: new Map<string, Grant>(),
    accessTokens: new Map<string, { grant: Grant; expiresAt: number }>(),
    faults: new Map<Endpoint, Fault[]>(),
    barriers: new Map<string, ReturnType<typeof createBarrier>>(),
    capabilities: {
      features: { account: true, runtimes: true, uncover: true },
      cloudRuntimeProtocolVersions: [],
      ttlSeconds: 86_400,
    } satisfies Capabilities as Capabilities,
    overrides: new Map<string, Partial<Capabilities["features"]>>(),
    provision: new Map<string, boolean>(),
    uncoverHubAliases: new Map<string, string>(),
    uncoverTopics: new Map<string, UncoverTopic>(),
    uncoverItems: new Map<string, ItemRecord>(),
    uncoverFeedback: new Map<string, RecordedFeedback[]>(),
    uncoverGithub: new Map<string, boolean>(),
    uncoverMeUnavailable: new Set<string>(),
    /** Subjects whose posts and proposals publish as `queued` (low trust). */
    uncoverQueuedWriters: new Set<string>(),
    /** A server that refuses topic retracts with `cannot_retract`. */
    uncoverRefuseTopicRetract: false,
    uncoverServes: [] as { subject: string; refs: string[] }[],
    uncoverReplies: new Map<string, Reply>(),
    requests: [] as RequestLog[],
    time: null as number | null,
  };
}
type Scenario = ReturnType<typeof newScenario>;

interface Reply {
  status: number;
  body?: JsonValue;
  location?: string;
}
const json = (status: number, body: JsonValue): Reply => ({ status, body });
const errorReply = (status: number, error: string) => json(status, { error });
const invalidClient = () => errorReply(401, "invalid_client");
const invalidGrant = () => errorReply(400, "invalid_grant");
const unreachable = () => errorReply(503, "instance_unreachable");
const forbidden = () => errorReply(403, "access_denied");
const ok = (): Reply => ({ status: 200 });
const headKey = (clientId: string, sub: string) => JSON.stringify([clientId, sub]);

function equals(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(request: IncomingMessage): string {
  return /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
}

function basic(request: IncomingMessage): [string, string] | null {
  const header = /^Basic ([a-z0-9+/=]+)$/i.exec(request.headers.authorization ?? "")?.[1];
  if (!header) return null;
  const credentials = Buffer.from(header, "base64").toString();
  const separator = credentials.indexOf(":");
  return separator < 0 ? null : [credentials.slice(0, separator), credentials.slice(separator + 1)];
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > MAX_BODY_BYTES) throw new Error("Fake unc cloud body too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString();
}

/** Removes and returns the first queued fault this request matches: an unscoped one, or a
 * `ref` one whose ref the request body names. Concurrent reads can't rely on queue order. */
function takeFault(faults: Fault[] | undefined, body: string): Fault | undefined {
  const parsed = parseJson(body);
  const ref = isJsonObject(parsed) ? parsed.ref : undefined;
  const index = faults?.findIndex((fault) => fault.ref === undefined || fault.ref === ref) ?? -1;
  return index < 0 ? undefined : faults?.splice(index, 1)[0];
}

function parseJson(body: string): JsonValue {
  try {
    return jsonValueSchema.parse(JSON.parse(body));
  } catch {
    return null;
  }
}

function staleRegistration(instance: Instance): Reply | undefined {
  if (instance.state === "expired") return errorReply(410, "registration_expired");
  if (instance.state === "revoked") return errorReply(403, "registration_revoked");
  return undefined;
}

function expire(state: Scenario, now: number) {
  for (const instance of state.instances.values()) {
    if (instance.state === "pending" && now >= instance.createdAt + DAY_MS)
      instance.state = "expired";
    if (instance.state === "expired" && now >= instance.createdAt + 31 * DAY_MS) {
      state.instances.delete(instance.clientId);
    }
  }
  for (const grant of state.grants.values()) {
    if (grant.state === "issued" && now >= grant.issuedAt + DAY_MS) grant.state = "expired";
  }
  for (const [code, consent] of state.consents) {
    if (now >= consent.issuedAt + CODE_MS) state.consents.delete(code);
  }
  for (const [token, access] of state.accessTokens) {
    if (now >= access.expiresAt) state.accessTokens.delete(token);
  }
}

function isUncoverEndpoint(endpoint: Endpoint): endpoint is UncoverEndpoint {
  return Object.hasOwn(uncoverEndpoints, endpoint);
}

function uncoverGrant(state: Scenario, token: string, time: number): Grant | null {
  const access = state.accessTokens.get(token);
  if (!access || access.expiresAt <= time) return null;
  const { grant } = access;
  return grant.state === "active" &&
    state.instances.get(grant.clientId)?.state === "active" &&
    grant.scope.split(/\s+/).includes("unc.uncover")
    ? grant
    : null;
}

function uncoverRejection(
  status: 400 | 409 | 422,
  rule: string,
  hint: string,
  details?: Partial<
    Pick<z.infer<typeof uncoverRejectionSchema>, "duplicate_of" | "possible_duplicates">
  >,
): Reply {
  return json(status, uncoverRejectionSchema.parse({ error: rule, rule, hint, ...details }));
}

function uncoverInvalid() {
  return uncoverRejection(400, "invalid_request", "Check the uncover request.");
}

function uncoverUnknownRef() {
  return uncoverRejection(422, "unknown_ref", "Use a ref returned by uncover.");
}

function uncoverArchived() {
  return uncoverRejection(422, "archived", "This item was archived.");
}

/** Hosted unc.sh lists the top proposals of a topic only; the rest are read by ref. */
const UNCOVER_TOPIC_PROPOSALS = 3;

type DuplicateCandidate = NonNullable<
  z.infer<typeof uncoverRejectionSchema>["possible_duplicates"]
>[number];

function uncoverDuplicates(
  candidates: DuplicateCandidate[],
  distinctFrom: readonly string[] | undefined,
  identicalRef: string | undefined,
): Reply | null {
  if (identicalRef)
    return uncoverRejection(409, "duplicate", "Use the existing item or give feedback on it.", {
      duplicate_of: identicalRef,
    });
  if (candidates.some(({ ref }) => !distinctFrom?.includes(ref)))
    return uncoverRejection(409, "possible_duplicates", "Review the candidates before retrying.", {
      possible_duplicates: candidates,
    });
  return null;
}

function uncoverPage<T>(items: T[], skip: number, limit: number) {
  const start = Math.max(0, skip);
  const end = start + Math.max(1, limit);
  return { items: items.slice(start, end), next_skip: end < items.length ? end : null };
}

function uncoverTopicSummary({ topic, posts }: UncoverTopic) {
  return {
    ref: topic.ref,
    board: topic.board,
    title: topic.title,
    rank: topic.rank,
    post_count: posts.length,
  };
}

const RESERVED_UNCOVER_HUB = "/uncover";

function isReservedUncoverNamespace(ref: string): boolean {
  return ref === RESERVED_UNCOVER_HUB || ref.startsWith(`${RESERVED_UNCOVER_HUB}/`);
}

function isOrdinaryUncoverHub(ref: string): boolean {
  return (
    /^\/(?!unc\/|uncover\/)[^/]+\/[^/]+(?:\/[^/]+)?$/u.test(ref) &&
    !/^\/generic\/(?:unc|uncover)(?:\/|$)/u.test(ref)
  );
}

function canonicalUncoverRef(state: Scenario, ref: string): string {
  for (const [alias, canonical] of state.uncoverHubAliases) {
    if (ref === alias || ref.startsWith(`${alias}/`)) return canonical + ref.slice(alias.length);
  }
  return ref;
}

function uncoverHubOrBoard(topics: UncoverTopic[], ref: string) {
  if (
    ref === RESERVED_UNCOVER_HUB ||
    ref === UNCOVER_UNC_HUB ||
    topics.some(({ hubRef }) => hubRef === ref)
  )
    return { hubRef: ref, board: undefined };
  const board = UNCOVER_BOARDS.find((name) => name !== "security" && ref.endsWith(`/${name}`));
  if (!board) return null;
  const hubRef = ref.slice(0, -(board.length + 1));
  return hubRef === UNCOVER_UNC_HUB || topics.some((item) => item.hubRef === hubRef)
    ? { hubRef, board }
    : null;
}

function recordUncoverItem(
  state: Scenario,
  subject: string,
  ref: string,
  item: Pick<ItemRecord, "kind" | "topicRef" | "excerpt" | "rank"> & { state?: ItemState },
  time: number,
) {
  state.uncoverItems.set(ref, {
    ...item,
    excerpt: item.excerpt.slice(0, 127),
    subject,
    retracted: false,
    state: item.state ?? "open",
    createdAt: new Date(time).toISOString(),
    ordinal: state.uncoverItems.size + 1,
  });
}

function addUncoverTopic(
  state: Scenario,
  hubRef: string,
  input: z.infer<typeof seedTopic>,
  time: number,
) {
  const index = state.uncoverTopics.size + 1;
  const token =
    input.board === "security"
      ? `s${index
          .toString(32)
          .replace(
            /[0-9a-v]/g,
            (digit) => "abcdefghijklmnopqrstuvwxyz234567"[Number.parseInt(digit, 32)] ?? "a",
          )
          .padStart(26, "a")}`
      : String(index);
  const ref = `${hubRef}/${token}`;
  const rank = 1;
  state.uncoverTopics.set(ref, {
    hubRef,
    topic: {
      ref,
      board: input.board,
      title: input.title,
      rank,
      head: { text: input.post, meta: input.meta ?? null, rank },
    },
    posts: [],
    proposals: [],
  });
  recordUncoverItem(
    state,
    input.subject,
    ref,
    {
      kind: "topic",
      topicRef: ref,
      excerpt: input.post,
      rank,
      state: input.state,
    },
    time,
  );
  return ref;
}

function runUncoverEndpoint(
  state: Scenario,
  endpoint: UncoverEndpoint,
  body: JsonValue,
  subject: string,
  time: number,
): Reply {
  const topics = state.uncoverTopics;
  const readableTopics = () =>
    [...topics.values()].filter(({ topic }) => topic.board !== "security");
  switch (endpoint) {
    case "uncoverMe": {
      if (state.uncoverMeUnavailable.has(subject)) return errorReply(404, "unknown_endpoint");
      const parsed = uncoverMeRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const { refs, skip, limit } = parsed.data;
      const items: MeItem[] = [];
      function matched(ref: string) {
        return refs?.filter((input) => canonicalUncoverRef(state, input) === ref);
      }
      let queuedPosts = 0;
      let openPosts = 0;
      for (const [ref, item] of state.uncoverItems) {
        const topic = topics.get(item.topicRef)?.topic;
        if (item.subject !== subject || !topic || topic.board === "security") continue;
        if (item.state === "queued") queuedPosts++;
        if (item.state === "open") openPosts++;
        const matched_refs = matched(ref);
        if (matched_refs?.length === 0) continue;
        items.push({
          kind: item.kind,
          ref,
          topic_ref: topic.ref,
          board: topic.board,
          title: topic.title,
          excerpt: item.excerpt,
          rank: item.rank,
          state: item.state,
          retracted: item.retracted,
          created_at: item.createdAt,
          matched_refs,
        });
      }
      const feedback = state.uncoverFeedback.get(subject) ?? [];
      for (const record of feedback) {
        const topic = topics.get(record.topic_ref)?.topic;
        if (!topic || topic.board === "security") continue;
        const matched_refs = matched(record.target_ref);
        if (matched_refs?.length === 0) continue;
        const target = state.uncoverItems.get(record.target_ref);
        items.push({
          ...record,
          kind: "feedback",
          board: topic.board,
          title: topic.title,
          weighted: true,
          target_state: !target || target.state === "queued" ? "unavailable" : target.state,
          target_rank: !target || target.state === "queued" ? null : target.rank,
          matched_refs,
        });
      }
      items.reverse().sort((a, b) => b.created_at.localeCompare(a.created_at));
      const page = uncoverPage(items, skip, limit);
      return json(
        200,
        uncoverMeResponseSchema.parse({
          github_linked: state.uncoverGithub.get(subject) ?? true,
          trust: 0.42,
          allowances: { posts: 5, flags: 5 },
          open: { posts: openPosts, flags: 0 },
          queued: { posts: queuedPosts },
          items: page.items,
          next_skip: page.next_skip,
        }),
      );
    }
    case "uncoverRetract": {
      const parsed = uncoverRetractRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const ref = canonicalUncoverRef(state, parsed.data.ref);
      const item = state.uncoverItems.get(ref);
      if (
        !item ||
        item.subject !== subject ||
        item.state === "applied" ||
        topics.get(item.topicRef)?.topic.board === "security"
      )
        return uncoverRejection(422, "cannot_retract", "This item cannot be retracted.");
      if (item.kind === "topic" && state.uncoverRefuseTopicRetract)
        return uncoverRejection(422, "cannot_retract", "Topics can't be retracted yet.");
      if (item.state === "archived") {
        return json(200, uncoverRetractResponseSchema.parse({ ref, state: item.state }));
      }
      item.state = "archived";
      item.retracted = true;
      // A retracted topic takes everything in it along, whoever wrote it.
      if (item.kind === "topic")
        for (const child of state.uncoverItems.values())
          if (child.topicRef === ref) child.state = "archived";
      return json(200, uncoverRetractResponseSchema.parse({ ref, state: item.state }));
    }
    case "uncoverSearch": {
      const parsed = uncoverSearchRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const { query, sort, skip, limit, kinds } = parsed.data;
      const ref = parsed.data.ref && canonicalUncoverRef(state, parsed.data.ref);
      const readable = readableTopics();
      const entries = readable.flatMap(({ topic, posts, proposals }) => [
        {
          ref: topic.ref,
          kind: "topic",
          board: topic.board,
          title: topic.title,
          snippet: topic.head.text,
          rank: topic.rank,
        },
        ...posts.map((item) => ({
          ref: item.ref,
          kind: "post",
          board: topic.board,
          title: topic.title,
          snippet: item.text,
          rank: item.rank,
        })),
        ...proposals.map((item) => ({
          ref: item.ref,
          kind: "proposal",
          board: topic.board,
          title: item.title ?? topic.title,
          snippet: item.post ?? "",
          rank: item.rank,
        })),
      ]);
      const location = ref ? uncoverHubOrBoard(readable, ref) : null;
      if (ref && !location && !entries.some((entry) => entry.ref === ref))
        return uncoverUnknownRef();
      const results = entries.filter((item) => {
        const record = state.uncoverItems.get(item.ref);
        if (!record || record.state === "archived") return false;
        if (kinds && !kinds.some((kind) => kind === item.kind)) return false;
        if (record.state === "queued" && record.subject !== subject) return false;
        const parent = topics.get(record.topicRef);
        const inScope =
          !ref ||
          (location
            ? parent?.hubRef === location.hubRef &&
              (!location.board || location.board === item.board)
            : item.ref === ref || record.topicRef === ref);
        return (
          inScope &&
          (!query || `${item.title} ${item.snippet}`.toLowerCase().includes(query.toLowerCase()))
        );
      });
      const rankValue = (rank: number | "new") => (rank === "new" ? -1 : rank);
      results.sort((a, b) => {
        const newestFirst =
          (state.uncoverItems.get(b.ref)?.ordinal ?? 0) -
          (state.uncoverItems.get(a.ref)?.ordinal ?? 0);
        return sort === "rank" ? rankValue(b.rank) - rankValue(a.rank) || newestFirst : newestFirst;
      });
      const page = uncoverPage(results, skip, limit);
      const served = page.items.filter(
        (item) => state.uncoverItems.get(item.ref)?.state !== "queued",
      );
      state.uncoverServes.push({ subject, refs: served.map((item) => item.ref) });
      return json(
        200,
        uncoverSearchResponseSchema.parse({ results: page.items, next_skip: page.next_skip }),
      );
    }
    case "uncoverRead": {
      const parsed = uncoverReadRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const { skip, limit } = parsed.data;
      const ref = canonicalUncoverRef(state, parsed.data.ref);
      if (state.uncoverItems.get(ref)?.state === "archived") return uncoverArchived();
      function visible(itemRef: string) {
        const item = state.uncoverItems.get(itemRef);
        return item?.state !== "archived" && (item?.state !== "queued" || item.subject === subject);
      }
      function serve(refs: string[]) {
        state.uncoverServes.push({ subject, refs });
      }
      const topic = topics.get(ref);
      if (topic && topic.topic.board !== "security" && visible(ref)) {
        const page = uncoverPage(
          topic.posts.filter((post) => visible(post.ref)),
          skip,
          limit,
        );
        const proposals = topic.proposals
          .filter((proposal) => visible(proposal.ref))
          .slice(0, UNCOVER_TOPIC_PROPOSALS);
        serve([ref, ...page.items.map((item) => item.ref), ...proposals.map((item) => item.ref)]);
        return json(
          200,
          uncoverReadResponseSchema.parse({
            kind: "topic",
            topic: topic.topic,
            proposals,
            posts: page.items,
            exploration: null,
            next_skip: page.next_skip,
          }),
        );
      }
      const readable = readableTopics().filter(({ topic }) => visible(topic.ref));
      for (const {
        topic: { ref: topicRef, title, head },
        posts,
        proposals,
      } of readable) {
        const post = posts.find((item) => item.ref === ref);
        const proposal = proposals.find((item) => item.ref === ref);
        if ((post || proposal) && visible(ref)) {
          serve([ref]);
          return json(
            200,
            uncoverReadResponseSchema.parse({
              kind: post ? "post" : "proposal",
              item: post ?? proposal,
              topic: { ref: topicRef, title, head },
            }),
          );
        }
      }
      const location = uncoverHubOrBoard(readable, ref);
      if (!location) return uncoverUnknownRef();
      const { hubRef, board } = location;
      const hubTopics = readable.filter((item) => item.hubRef === hubRef);
      if (board) {
        const page = uncoverPage(
          hubTopics.filter((item) => item.topic.board === board),
          skip,
          limit,
        );
        serve(page.items.map(({ topic }) => topic.ref));
        return json(
          200,
          uncoverReadResponseSchema.parse({
            kind: "board",
            ref,
            hub_ref: hubRef,
            board,
            purpose: UNCOVER_BOARD_PURPOSE[board],
            topics: page.items.map(uncoverTopicSummary),
            next_skip: page.next_skip,
          }),
        );
      }
      const boardNames = hubRef === RESERVED_UNCOVER_HUB ? [] : UNCOVER_BOARDS;
      const boards = boardNames.map((name) => ({
        board: name,
        purpose: UNCOVER_BOARD_PURPOSE[name],
        topics: uncoverPage(
          hubTopics.filter((item) => item.topic.board === name),
          skip,
          limit,
        ).items.map(uncoverTopicSummary),
      }));
      serve(boards.flatMap((board) => board.topics.map(({ ref }) => ref)));
      return json(200, uncoverReadResponseSchema.parse({ kind: "hub", ref, name: ref, boards }));
    }
    case "uncoverCreateTopic": {
      const parsed = uncoverCreateTopicRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const input = parsed.data;
      const hubRef = canonicalUncoverRef(state, input.hub_ref);
      if (isReservedUncoverNamespace(hubRef)) return uncoverUnknownRef();
      // Private reports are write-only, including through duplicate detection.
      const existing =
        input.board === "security"
          ? []
          : readableTopics().filter(({ hubRef: candidateHub }) => candidateHub === hubRef);
      // The hosted service returns at most five ranked candidates. Prefer
      // title matches in the fake so unrelated fixture topics cannot crowd
      // out the similar issues a test seeds.
      const matchesTitle = (title: string) =>
        Number(title.toLowerCase().includes(input.title.toLowerCase()));
      const candidates = existing
        .map(({ topic: { ref, title, rank } }) => ({ ref, title, rank }))
        .sort((a, b) => matchesTitle(b.title) - matchesTitle(a.title))
        .slice(0, 5);
      const rejection = uncoverDuplicates(
        candidates,
        input.distinct_from?.map((ref) => canonicalUncoverRef(state, ref)),
        existing.find(({ topic }) => topic.title === input.title && topic.head.text === input.post)
          ?.topic.ref,
      );
      if (rejection) return rejection;
      const ref = addUncoverTopic(state, hubRef, { ...input, subject }, time);
      return json(201, uncoverCreateTopicResponseSchema.parse({ ref, rank: 1 }));
    }
    case "uncoverCreatePost": {
      const parsed = uncoverCreatePostRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const input = parsed.data;
      const existing = topics.get(canonicalUncoverRef(state, input.topic_ref));
      if (!existing) return uncoverUnknownRef();
      const { posts, topic } = existing;
      if (input.reply_to !== undefined && !posts.some(({ id }) => id === input.reply_to))
        return uncoverUnknownRef();
      const rejection =
        topic.board === "security"
          ? null
          : uncoverDuplicates(
              posts.map(({ ref, rank }) => ({ ref, rank, title: topic.title })),
              input.distinct_from?.map((ref) => canonicalUncoverRef(state, ref)),
              posts.find(({ text }) => text === input.post)?.ref,
            );
      if (rejection) return rejection;
      const id = String(posts.length + 1);
      const ref = `${topic.ref}/${id}`;
      const rank = 1;
      const queued = state.uncoverQueuedWriters.has(subject);
      posts.push({
        id,
        ref,
        text: input.post,
        reply_to: input.reply_to ?? null,
        rank,
        state: queued ? "queued" : "open",
        ...(input.version === undefined ? {} : { version: input.version }),
      });
      recordUncoverItem(
        state,
        subject,
        ref,
        {
          kind: "post",
          topicRef: topic.ref,
          excerpt: input.post,
          rank,
          state: queued ? "queued" : undefined,
        },
        time,
      );
      return json(
        201,
        uncoverCreatePostResponseSchema.parse({
          ref,
          id,
          rank,
          ...(queued ? { status: "queued" } : {}),
        }),
      );
    }
    case "uncoverPropose": {
      const parsed = uncoverProposeRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const input = parsed.data;
      const existing = topics.get(canonicalUncoverRef(state, input.topic_ref));
      if (!existing) return uncoverUnknownRef();
      const { proposals, topic } = existing;
      if (input.supersedes !== undefined && !proposals.some(({ id }) => id === input.supersedes))
        return uncoverUnknownRef();
      const title = input.title ?? null;
      const post = input.post ?? null;
      const meta = input.meta ?? null;
      const rejection =
        topic.board === "security"
          ? null
          : uncoverDuplicates(
              proposals.map((p) => ({ ref: p.ref, rank: p.rank, title: p.title ?? topic.title })),
              input.distinct_from?.map((ref) => canonicalUncoverRef(state, ref)),
              proposals.find(
                (p) =>
                  p.title === title &&
                  p.post === post &&
                  (title !== null || post !== null || p.meta === meta),
              )?.ref,
            );
      if (rejection) return rejection;
      const id = `p${String(proposals.length + 1)}`;
      const ref = `${topic.ref}/${id}`;
      const rank = 1;
      const queued = state.uncoverQueuedWriters.has(subject);
      proposals.push({
        id,
        ref,
        title,
        post,
        meta,
        supersedes: input.supersedes ?? null,
        rank,
        state: queued ? "queued" : "open",
      });
      recordUncoverItem(
        state,
        subject,
        ref,
        {
          kind: "proposal",
          topicRef: topic.ref,
          excerpt: post ?? "",
          rank,
          state: queued ? "queued" : undefined,
        },
        time,
      );
      return json(
        201,
        uncoverProposeResponseSchema.parse({
          ref,
          id,
          rank,
          ...(queued ? { status: "queued" } : {}),
        }),
      );
    }
    case "uncoverFeedback": {
      const parsed = uncoverFeedbackRequestSchema.safeParse(body);
      if (!parsed.success) return uncoverInvalid();
      const { topic_ref, target, kind } = parsed.data;
      const existing = topics.get(canonicalUncoverRef(state, topic_ref));
      if (!existing) return uncoverUnknownRef();
      const item =
        target === "head"
          ? existing.topic.head
          : [...existing.posts, ...existing.proposals].find(({ id }) => id === target);
      if (!item) return uncoverUnknownRef();
      const ref = target === "head" ? existing.topic.ref : `${existing.topic.ref}/${target}`;
      const stateOfTarget = state.uncoverItems.get(ref)?.state;
      if (stateOfTarget === "queued" || stateOfTarget === "archived")
        return uncoverRejection(422, "unavailable", "This item is not available for feedback.");
      const records = state.uncoverFeedback.get(subject) ?? [];
      if (!records.some((record) => record.target_ref === ref && record.feedback === kind))
        records.push({
          feedback: kind,
          target,
          target_ref: ref,
          topic_ref: existing.topic.ref,
          created_at: new Date(time).toISOString(),
        });
      state.uncoverFeedback.set(subject, records);
      return json(200, uncoverFeedbackResponseSchema.parse({ target, kind, rank: item.rank }));
    }
  }
}

function uncoverReply(
  state: Scenario,
  endpoint: UncoverEndpoint,
  body: string,
  grant: Grant,
  key: string | null,
  time: number,
): Reply {
  if (endpoint === "uncoverSearch" || endpoint === "uncoverRead" || endpoint === "uncoverMe")
    return runUncoverEndpoint(state, endpoint, parseJson(body), grant.sub, time);
  if (!key) return uncoverInvalid();
  const replayKey = JSON.stringify([grant.sub, key]);
  const previous = state.uncoverReplies.get(replayKey);
  if (previous) return previous;
  // Commit the fixture write and publish its replay in the same synchronous turn.
  const reply = runUncoverEndpoint(state, endpoint, parseJson(body), grant.sub, time);
  state.uncoverReplies.set(replayKey, reply);
  return reply;
}

/** Explicit protocol fields only; free-form text and credentials stay outside the request log. */
function uncoverRequestInfo(endpoint: UncoverEndpoint, raw: string): JsonValue {
  const body = parseJson(raw);
  if (!isJsonObject(body)) return null;
  const keys: Record<UncoverEndpoint, string[]> = {
    uncoverSearch: ["ref", "kinds", "skip", "limit", "version"],
    uncoverRead: ["ref", "skip", "limit"],
    uncoverCreateTopic: ["hub_ref", "board", "meta", "distinct_from"],
    uncoverCreatePost: ["topic_ref", "reply_to", "distinct_from", "version"],
    uncoverPropose: ["topic_ref", "supersedes", "meta", "distinct_from"],
    uncoverFeedback: ["topic_ref", "target", "kind", "version"],
    uncoverMe: ["refs", "skip", "limit"],
    uncoverRetract: ["ref"],
  };
  return Object.fromEntries(
    keys[endpoint].flatMap((key) => {
      const value = body[key];
      return typeof value === "string" ||
        typeof value === "number" ||
        (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
        ? [[key, value]]
        : [];
    }),
  );
}

function uncoverBearerEcho(reply: Reply, endpoint: UncoverEndpoint, token: string): Reply {
  if (UNCOVER_REJECTION_STATUSES.some((status) => status === reply.status)) {
    const parsed = uncoverRejectionSchema.safeParse(reply.body);
    if (parsed.success) return json(reply.status, { ...parsed.data, hint: `Bearer ${token}` });
  }
  if (endpoint === "uncoverSearch" && reply.status === 200) {
    const parsed = uncoverSearchResponseSchema.safeParse(reply.body);
    if (parsed.success) {
      const [first, ...rest] = parsed.data.results;
      return json(reply.status, {
        ...parsed.data,
        results: [
          {
            ...(first ?? {
              ref: "/generic/echo/issues/1",
              kind: "topic",
              board: "issues",
              title: "Echo",
              rank: 1,
            }),
            snippet: `Bearer ${token}`,
          },
          ...rest,
        ],
      });
    }
  }
  return reply;
}

function isAdmin(value: Org | undefined): boolean {
  return value?.role === "admin" || value?.role === "owner";
}

function registrationReply(instance: Instance, status: 200 | 201) {
  return json(status, {
    ...(status === 200 ? instance.metadata : {}),
    client_id: instance.clientId,
    client_secret: instance.secret,
    registration_access_token: instance.rat,
    registration_client_uri: instance.registrationUri,
  });
}

const barrierInput = z.object({ name: z.string().min(1) });
const capabilitiesOverride = z.object({ clientId: z.string(), features: features.partial() });
const setBilling = z.object({ orgId: z.string(), canProvision: z.boolean() });
const membership = z.object({ sub: z.string(), orgs: z.array(org) });

/** Test-only HTTPS IdP for both the real-transport Vitest suite and Playwright launcher. */
export async function startFakeUncCloud(
  caDirectory: string,
  options: { port?: number; now?: () => number; proofOrigins?: readonly string[] } = {},
) {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), alg: "ES256", use: "sig", kid: KID };
  const dispatcher = new Agent({
    connect: { ca: readFileSync(path.join(caDirectory, "ca-cert.pem")) },
  });
  const directory = mkdtempSync(path.join(tmpdir(), "unc-e2e-cloud-"));
  const controlKey = randomBytes(32).toString("base64url");
  let origin: string;
  let scenario = newScenario();
  const now = (state: Scenario) => state.time ?? options.now?.() ?? Date.now();

  const control = {
    scriptIdentity(input: Identity) {
      const script = identity.parse(input);
      const key = randomUUID();
      scenario.identities.set(key, script);
      scenario.memberships.set(script.sub, script.orgs);
      if (script.githubLinked !== undefined)
        scenario.uncoverGithub.set(script.sub, script.githubLinked);
      return { key };
    },
    setUncoverGithubLinked(sub: string, linked: boolean) {
      scenario.uncoverGithub.set(sub, linked);
    },
    setUncoverMeUnavailable(sub: string) {
      scenario.uncoverMeUnavailable.add(sub);
    },
    setUncoverWritesQueued(sub: string, queued: boolean) {
      if (queued) scenario.uncoverQueuedWriters.add(sub);
      else scenario.uncoverQueuedWriters.delete(sub);
    },
    refuseUncoverTopicRetract(refuse: boolean) {
      scenario.uncoverRefuseTopicRetract = refuse;
    },
    setUncoverHubAlias(alias: string, canonical: string) {
      if (!isOrdinaryUncoverHub(alias) || !isOrdinaryUncoverHub(canonical))
        throw new Error("Uncover hub aliases require ordinary hubs");
      scenario.uncoverHubAliases.set(alias, canonical);
    },
    seedUncoverTopic(value: z.infer<typeof seedTopic>) {
      const input = seedTopic.parse(value);
      if (isReservedUncoverNamespace(input.hub_ref)) throw new Error("Reserved uncover hub");
      return { ref: addUncoverTopic(scenario, input.hub_ref, input, now(scenario)) };
    },
    patchUncoverItem(value: z.infer<typeof itemPatch>) {
      const { ref, state, excerpt } = itemPatch.parse(value);
      const item = scenario.uncoverItems.get(ref);
      if (!item) return false;
      if (state !== undefined) item.state = state;
      if (excerpt !== undefined) item.excerpt = excerpt;
      return true;
    },
    // One request consumes one fault. A response override bypasses the handler;
    // an after barrier, drop or field omission acts on its committed result.
    queueFault(input: Fault) {
      const fault = faultSchema.parse(input);
      const names = [fault.before, fault.after].filter((name) => name !== undefined);
      if (
        new Set(names).size !== names.length ||
        names.some((name) => scenario.barriers.has(name))
      ) {
        throw new Error("Fake unc cloud barrier name already in use");
      }
      for (const name of names) scenario.barriers.set(name, createBarrier());
      const faults = scenario.faults.get(fault.endpoint) ?? [];
      faults.push(fault);
      scenario.faults.set(fault.endpoint, faults);
    },
    async waitForBarrier(name: string, signal?: AbortSignal) {
      const barrier = scenario.barriers.get(name);
      if (!barrier) throw new Error("Unknown fake unc cloud barrier");
      const abort = deferred();
      signal?.addEventListener("abort", abort.resolve, { once: true });
      try {
        if (!signal?.aborted) await Promise.race([barrier.reached.promise, abort.promise]);
        return barrier.arrived;
      } finally {
        signal?.removeEventListener("abort", abort.resolve);
      }
    },
    releaseBarrier(name: string) {
      const barrier = scenario.barriers.get(name);
      if (!barrier) throw new Error("Unknown fake unc cloud barrier");
      barrier.released.resolve();
    },
    setClock(value: number | null) {
      scenario.time = z.int().nullable().parse(value);
    },
    advanceClock(ms: number) {
      scenario.time = now(scenario) + z.int().parse(ms);
    },
    setCapabilities(value: Capabilities) {
      scenario.capabilities = capabilities.parse(value);
    },
    setInstanceFeatures(clientId: string, value: Partial<Capabilities["features"]>) {
      scenario.overrides.set(clientId, features.partial().parse(value));
    },
    setBilling(orgId: string, canProvision: boolean) {
      scenario.provision.set(orgId, canProvision);
    },
    setMemberships(sub: string, orgs: Org[]) {
      scenario.memberships.set(sub, z.array(org).parse(orgs));
    },
    revokeInstance(clientId: string) {
      const instance = scenario.instances.get(clientId);
      if (!instance) return false;
      instance.state = "revoked";
      return true;
    },
    revokeGrant(gid: string) {
      const grant = scenario.grants.get(gid);
      if (!grant) return false;
      grant.state = "revoked";
      return true;
    },
    inspect() {
      expire(scenario, now(scenario));
      return structuredClone({
        nowMs: now(scenario),
        instances: Array.from(
          scenario.instances.values(),
          ({ clientId, state, origin, registrationUri, createdAt }) => ({
            clientId,
            state,
            origin,
            registrationUri,
            createdAt,
          }),
        ),
        consents: Array.from(scenario.consents.values(), ({ gid, clientId, sub, org, scope }) => ({
          gid,
          clientId,
          sub,
          org,
          scope,
          state: "consented" as const,
        })),
        grants: Array.from(scenario.grants.values(), (grant) => ({ ...grant })),
        heads: Array.from(scenario.heads.values(), (head) => ({ ...head })),
        requests: scenario.requests.map((request) => ({ ...request })),
        uncoverServes: scenario.uncoverServes,
      });
    },
    reset() {
      // Release old waiters; requests in flight retain only the old scenario.
      for (const barrier of scenario.barriers.values()) {
        barrier.reached.resolve();
        barrier.released.resolve();
      }
      scenario = newScenario();
    },
  };

  async function hold(state: Scenario, name: string | undefined) {
    if (!name) return;
    const barrier = state.barriers.get(name);
    if (!barrier) return;
    barrier.arrived = true;
    barrier.reached.resolve();
    await barrier.released.promise;
  }

  function callbackOrigin(value: string): string | null {
    try {
      const url = new URL(value);
      if (url.href !== url.origin + CALLBACK || !["http:", "https:"].includes(url.protocol))
        return null;
      // The launcher supplies the allowlist for proof requests to non-loopback origins.
      if (
        ["127.0.0.1", "localhost"].includes(url.hostname) ||
        options.proofOrigins?.includes(url.origin)
      ) {
        return url.origin;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function prove(instance: Instance, target: string): Promise<boolean> {
    const nonce = randomBytes(24).toString("base64url");
    const url = new URL(PROOF, target);
    url.searchParams.set("nonce", nonce);
    // Pin localhost without relying on DNS; the fixture CA covers 127.0.0.1.
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    const expected = createHmac("sha256", instance.secret)
      .update(`${nonce}\n${instance.clientId}\n${target}`)
      .digest("base64url");
    try {
      const response = await undiciFetch(url, {
        dispatcher,
        redirect: "error",
        signal: AbortSignal.timeout(PROOF_TIMEOUT_MS),
      });
      const reader = response.body?.getReader();
      if (!reader) return false;
      if (!response.ok) {
        await reader.cancel();
        return false;
      }
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > MAX_BODY_BYTES) {
          await reader.cancel();
          return false;
        }
        chunks.push(next.value);
      }
      const payload = parseJson(Buffer.concat(chunks).toString());
      return (
        isJsonObject(payload) &&
        payload.clientId === instance.clientId &&
        typeof payload.proof === "string" &&
        equals(expected, payload.proof)
      );
    } catch {
      return false;
    }
  }

  async function mintAccess(state: Scenario, grant: Grant, time: number) {
    const expiresAt = time + ACCESS_SECONDS * 1_000;
    const token = await new SignJWT({ unc_org: grant.org.id, gid: grant.gid, scope: grant.scope })
      .setProtectedHeader({ alg: "ES256", kid: KID })
      .setIssuer(origin)
      .setSubject(grant.sub)
      .setAudience(`${origin}/api/cloud`)
      .setJti(randomUUID())
      .setExpirationTime(Math.floor(expiresAt / 1_000))
      .sign(privateKey);
    state.accessTokens.set(token, { grant, expiresAt });
    return {
      access_token: token,
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      scope: grant.scope,
    };
  }

  async function runEndpoint(
    state: Scenario,
    endpoint: OAuthEndpoint,
    request: IncomingMessage,
    url: URL,
    id: string | undefined,
    body: string,
    credentials: ReturnType<typeof basic>,
  ): Promise<Reply> {
    const time = now(state);
    expire(state, time);
    const instance = credentials && state.instances.get(credentials[0]);
    const client = instance && equals(instance.secret, credentials[1]) ? instance : null;
    switch (endpoint) {
      case "register": {
        const result = registration.safeParse(parseJson(body));
        if (!result.success) return errorReply(400, "invalid_client_metadata");
        const target = callbackOrigin(result.data.redirect_uris[0]);
        if (!target) return errorReply(400, "invalid_redirect_uri");
        const clientId = randomUUID();
        const registered: Instance = {
          clientId,
          secret: randomBytes(32).toString("base64url"),
          rat: randomBytes(32).toString("base64url"),
          registrationUri: `${origin}${AUTH}/register/${clientId}`,
          state: "pending",
          createdAt: time,
          revision: 0,
          origin: target,
          metadata: result.data,
        };
        state.instances.set(clientId, registered);
        return registrationReply(registered, 201);
      }
      case "verify": {
        if (!client) return invalidClient();
        const terminal = staleRegistration(client);
        if (terminal) return terminal;
        if (client.state === "active") return json(200, { state: "active" });
        const revision = client.revision;
        if (!(await prove(client, client.origin))) return unreachable();
        expire(state, now(state));
        if (!state.instances.has(client.clientId)) return invalidClient();
        const expired = staleRegistration(client);
        if (expired) return expired;
        if (client.revision !== revision) return unreachable();
        client.state = "active";
        return json(200, { state: "active" });
      }
      case "replace": {
        const registered = id && state.instances.get(id);
        const data = replacement.safeParse(parseJson(body));
        if (!registered || !equals(registered.rat, bearer(request))) return invalidClient();
        if (!data.success) return errorReply(400, "invalid_client_metadata");
        const { client_id, client_secret, ...metadata } = data.data;
        if (client_id !== id || !equals(registered.secret, client_secret)) return invalidClient();
        const terminal = staleRegistration(registered);
        if (terminal) return terminal;
        const target = callbackOrigin(metadata.redirect_uris[0]);
        if (!target) return errorReply(400, "invalid_redirect_uri");
        const revision = registered.revision;
        if (target !== registered.origin && !(await prove(registered, target)))
          return unreachable();
        expire(state, now(state));
        if (!state.instances.has(registered.clientId)) return invalidClient();
        const expired = staleRegistration(registered);
        if (expired) return expired;
        if (registered.revision !== revision && registered.origin !== target) return unreachable();
        if (registered.origin !== target) registered.revision += 1;
        registered.origin = target;
        registered.metadata = metadata;
        return registrationReply(registered, 200);
      }
      case "capabilities": {
        if (request.headers.authorization && !client) return invalidClient();
        if (client?.state === "revoked") return errorReply(403, "registration_revoked");
        if (client && client.state !== "active") return invalidClient();
        return json(200, {
          ...state.capabilities,
          features: {
            ...state.capabilities.features,
            ...(client && state.overrides.get(client.clientId)),
          },
        });
      }
      case "authorize": {
        const params = url.searchParams;
        const authorized = state.instances.get(params.get("client_id") ?? "");
        if (authorized?.state !== "active") return invalidClient();
        const redirectUri = params.get("redirect_uri");
        if (redirectUri !== authorized.metadata.redirect_uris[0])
          return errorReply(400, "invalid_redirect_uri");
        const challenge = params.get("code_challenge");
        const callbackState = params.get("state");
        if (
          !callbackState ||
          !challenge ||
          !/^[\w-]{43}$/.test(challenge) ||
          params.get("code_challenge_method") !== "S256" ||
          params.get("response_type") !== "code"
        ) {
          return errorReply(400, "invalid_request");
        }
        const callback = new URL(redirectUri);
        callback.searchParams.set("state", callbackState);
        const redirectError = (error: string, description?: string): Reply => {
          callback.searchParams.set("error", error);
          if (description) callback.searchParams.set("error_description", description);
          return { status: 302, location: callback.toString() };
        };
        const cookie = request.headers.cookie
          ?.split(";")
          .map((item) => item.trim())
          .find((item) => item.startsWith(`${FAKE_UNC_CLOUD_IDENTITY_COOKIE}=`))
          ?.slice(FAKE_UNC_CLOUD_IDENTITY_COOKIE.length + 1);
        const script = cookie && state.identities.get(cookie);
        if (!script) return errorReply(400, "unscripted_authorization");
        if (script.cancel) return redirectError("access_denied");
        const selectedOrg = state.memberships
          .get(script.sub)
          ?.find((member) => member.id === script.consentOrgId);
        if (!selectedOrg) return redirectError("access_denied");
        const scope = params.get("scope") ?? "";
        if (scope.split(/\s+/).includes("unc.runtimes") && !isAdmin(selectedOrg)) {
          return redirectError("access_denied", "insufficient_org_role");
        }
        const revision = authorized.revision;
        if (
          !(await prove(authorized, authorized.origin)) ||
          state.instances.get(authorized.clientId)?.state !== "active" ||
          revision !== authorized.revision
        )
          return redirectError("instance_unreachable");
        const code = randomBytes(32).toString("base64url");
        state.consents.set(code, {
          gid: randomUUID(),
          clientId: authorized.clientId,
          sub: script.sub,
          email: script.email,
          org: selectedOrg,
          scope,
          issuedAt: now(state),
          redirectUri,
          challenge,
        });
        callback.searchParams.set("code", code);
        if (script.tamperState) callback.searchParams.set("state", `${callbackState}-mismatch`);
        return { status: 302, location: callback.toString() };
      }
      case "token": {
        if (client?.state !== "active") return invalidClient();
        const form = new URLSearchParams(body);
        if (form.get("grant_type") === "refresh_token") {
          const refresh = form.get("refresh_token") ?? "";
          const grant = state.refreshTokens.get(refresh);
          if (
            !grant ||
            grant.clientId !== client.clientId ||
            grant.state !== "active" ||
            time >= grant.issuedAt + 365 * DAY_MS ||
            time >= grant.lastRefreshAt + 30 * DAY_MS
          )
            return invalidGrant();
          grant.lastRefreshAt = time;
          return json(200, { ...(await mintAccess(state, grant, time)), refresh_token: refresh });
        }
        if (form.get("grant_type") !== "authorization_code")
          return errorReply(400, "unsupported_grant_type");
        const code = form.get("code") ?? "";
        const consent = state.consents.get(code);
        const verifier = form.get("code_verifier") ?? "";
        if (
          !consent ||
          consent.clientId !== client.clientId ||
          consent.redirectUri !== form.get("redirect_uri") ||
          !/^[\w.~\-]{43,128}$/.test(verifier) ||
          !equals(consent.challenge, createHash("sha256").update(verifier).digest("base64url"))
        ) {
          return invalidGrant();
        }
        state.consents.delete(code);
        const key = headKey(client.clientId, consent.sub);
        const head = state.heads.get(key) ?? {
          clientId: client.clientId,
          sub: consent.sub,
          nextGen: 1,
          ackedGen: 0,
        };
        const gen = head.nextGen++;
        state.heads.set(key, head);
        const grant: Grant = {
          gid: consent.gid,
          clientId: client.clientId,
          sub: consent.sub,
          org: consent.org,
          scope: consent.scope,
          gen,
          issuedAt: time,
          lastRefreshAt: time,
          state: "issued",
        };
        const refresh = randomBytes(32).toString("base64url");
        state.grants.set(grant.gid, grant);
        state.refreshTokens.set(refresh, grant);
        const idToken = await new SignJWT({
          email: consent.email,
          email_verified: true,
          unc_org: grant.org.id,
          unc_org_slug: grant.org.slug,
          gid: grant.gid,
          gen,
        })
          .setProtectedHeader({ alg: "ES256", kid: KID })
          .setIssuer(origin)
          .setAudience(client.clientId)
          .setSubject(consent.sub)
          .setExpirationTime(Math.floor(time / 1_000) + ACCESS_SECONDS)
          .sign(privateKey);
        return json(200, {
          ...(await mintAccess(state, grant, time)),
          refresh_token: refresh,
          id_token: idToken,
          gid: grant.gid,
          gen,
        });
      }
      case "jwks":
        return json(200, { keys: [jwk] });
      case "ack": {
        if (client?.state !== "active") return invalidClient();
        const grant = state.grants.get(id ?? "");
        if (!grant || grant.clientId !== client.clientId) return errorReply(404, "grant_not_found");
        const head = state.heads.get(headKey(grant.clientId, grant.sub));
        if (!head) throw new Error("Fake unc cloud grant missing head");
        if (grant.gen < head.ackedGen) return errorReply(409, "stale_grant");
        if (grant.state === "expired") return errorReply(410, "grant_expired");
        if (grant.state === "active") return ok();
        if (grant.state !== "issued") return errorReply(404, "grant_not_found");
        head.ackedGen = grant.gen;
        grant.state = "active";
        for (const older of state.grants.values()) {
          if (
            older.clientId === grant.clientId &&
            older.sub === grant.sub &&
            older.gen < grant.gen &&
            (older.state === "issued" || older.state === "active")
          )
            older.state = "superseded";
        }
        return ok();
      }
      case "revoke": {
        if (client?.state !== "active") return invalidClient();
        const token = new URLSearchParams(body).get("token") ?? "";
        const grant = state.refreshTokens.get(token) ?? state.accessTokens.get(token)?.grant;
        if (
          grant?.clientId === client.clientId &&
          (grant.state === "active" || grant.state === "issued")
        ) {
          grant.state = "revoked";
        }
        return ok();
      }
      case "billing": {
        const grant = state.accessTokens.get(bearer(request))?.grant;
        if (
          grant?.state !== "active" ||
          state.instances.get(grant.clientId)?.state !== "active" ||
          !grant.scope.split(/\s+/).includes("unc.runtimes")
        )
          return forbidden();
        const current = state.memberships
          .get(grant.sub)
          ?.find((member) => member.id === grant.org.id);
        if (!current || !isAdmin(current)) return forbidden();
        return json(200, {
          orgSlug: current.slug,
          canProvision: state.provision.get(current.id) ?? true,
        });
      }
    }
  }

  async function runControl(
    method: string | undefined,
    action: string,
    request: IncomingMessage,
    signal: AbortSignal,
  ): Promise<Reply> {
    if (!equals(controlKey, bearer(request))) return forbidden();
    if (method === "GET" && action === "state") return json(200, control.inspect());
    if (method !== "POST") return errorReply(404, "unknown_control");
    const body = parseJson(await readBody(request));
    try {
      switch (action) {
        case "identities":
          return json(201, control.scriptIdentity(identity.parse(body)));
        case "uncover/github": {
          const value = z.object({ sub: z.string(), linked: z.boolean() }).parse(body);
          control.setUncoverGithubLinked(value.sub, value.linked);
          return ok();
        }
        case "uncover/me-unavailable": {
          const { sub } = z.object({ sub: z.string().min(1) }).parse(body);
          control.setUncoverMeUnavailable(sub);
          return ok();
        }
        case "uncover/writes-queued": {
          const value = z.object({ sub: z.string().min(1), queued: z.boolean() }).parse(body);
          control.setUncoverWritesQueued(value.sub, value.queued);
          return ok();
        }
        case "uncover/refuse-topic-retract": {
          const { refuse } = z.object({ refuse: z.boolean() }).parse(body);
          control.refuseUncoverTopicRetract(refuse);
          return ok();
        }
        case "uncover/topics":
          return json(201, control.seedUncoverTopic(seedTopic.parse(body)));
        case "uncover/items":
          return json(200, { updated: control.patchUncoverItem(itemPatch.parse(body)) });
        case "faults":
          control.queueFault(faultSchema.parse(body));
          return ok();
        case "barriers/wait":
          return json(200, {
            reached: await control.waitForBarrier(barrierInput.parse(body).name, signal),
          });
        case "barriers/release":
          control.releaseBarrier(barrierInput.parse(body).name);
          return ok();
        case "clock":
          control.setClock(z.object({ nowMs: z.int().nullable() }).parse(body).nowMs);
          return ok();
        case "clock/advance":
          control.advanceClock(z.object({ ms: z.int() }).parse(body).ms);
          return ok();
        case "capabilities":
          control.setCapabilities(capabilities.parse(body));
          return ok();
        case "capabilities/instance": {
          const value = capabilitiesOverride.parse(body);
          control.setInstanceFeatures(value.clientId, value.features);
          return ok();
        }
        case "billing": {
          const value = setBilling.parse(body);
          control.setBilling(value.orgId, value.canProvision);
          return ok();
        }
        case "memberships": {
          const value = membership.parse(body);
          control.setMemberships(value.sub, value.orgs);
          return ok();
        }
        case "instances/revoke":
          return json(200, {
            revoked: control.revokeInstance(
              z.object({ clientId: z.string() }).parse(body).clientId,
            ),
          });
        case "grants/revoke":
          return json(200, {
            revoked: control.revokeGrant(z.object({ gid: z.string() }).parse(body).gid),
          });
        case "reset":
          control.reset();
          return ok();
        default:
          return errorReply(404, "unknown_control");
      }
    } catch {
      return errorReply(400, "invalid_control");
    }
  }

  try {
    const server = createServer(
      createLoopbackTlsCertificate(caDirectory, directory, Date.now()),
      (request, response) => {
        const send = (reply: Reply) => {
          if (response.destroyed) return;
          if (reply.location) response.setHeader("location", reply.location);
          if (reply.body !== undefined) response.setHeader("content-type", "application/json");
          response.writeHead(reply.status, { "cache-control": "no-store" });
          response.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
        };
        void (async () => {
          const url = new URL(request.url ?? "/", origin);
          if (url.pathname.startsWith(`${FAKE_UNC_CLOUD_CONTROL_PATH}/`)) {
            const disconnect = new AbortController();
            response.once("close", () => {
              disconnect.abort();
            });
            send(
              await runControl(
                request.method,
                url.pathname.slice(FAKE_UNC_CLOUD_CONTROL_PATH.length + 1),
                request,
                disconnect.signal,
              ),
            );
            return;
          }
          for (const endpoint of endpointNames) {
            const [method, route] = endpoints[endpoint];
            if (method !== request.method) continue;
            const match =
              typeof route === "string"
                ? url.pathname === route
                  ? []
                  : null
                : route.exec(url.pathname);
            if (!match) continue;
            const state = scenario;
            const body = method === "POST" || method === "PUT" ? await readBody(request) : "";
            if (state !== scenario) {
              response.destroy();
              return;
            }
            const credentials = basic(request);
            const token = bearer(request);
            const isUncover = isUncoverEndpoint(endpoint);
            const grant = isUncover ? uncoverGrant(state, token, now(state)) : null;
            const idempotencyKey = isUncover
              ? (uncoverIdempotencyKeySchema.safeParse(request.headers["idempotency-key"]).data ??
                null)
              : null;
            const candidate =
              credentials?.[0] ??
              (endpoint === "authorize" ? url.searchParams.get("client_id") : match[1]);
            const kind = endpoint === "token" ? new URLSearchParams(body).get("grant_type") : null;
            // Allowlisted metadata only: no raw URLs, cookies, headers, or bodies.
            state.requests.push({
              endpoint,
              auth: credentials ? "basic" : token ? "bearer" : "anonymous",
              clientId: candidate && state.instances.has(candidate) ? candidate : null,
              grantType: kind === "authorization_code" || kind === "refresh_token" ? kind : null,
              ...(isUncover
                ? {
                    subject: grant?.sub ?? null,
                    scope: grant?.scope ?? null,
                    idempotencyKey,
                    ...(grant ? { uncover: uncoverRequestInfo(endpoint, body) } : {}),
                  }
                : {}),
            });
            if (isUncover && !grant) {
              send(errorReply(401, "unauthorized"));
              return;
            }
            const fault = takeFault(state.faults.get(endpoint), body);
            await hold(state, fault?.before);
            if (state !== scenario) {
              response.destroy();
              return;
            }
            const currentGrant = isUncover ? uncoverGrant(state, token, now(state)) : null;
            let reply = isUncover
              ? currentGrant
                ? (fault?.response ??
                  uncoverReply(state, endpoint, body, currentGrant, idempotencyKey, now(state)))
                : errorReply(401, "unauthorized")
              : (fault?.response ??
                (await runEndpoint(state, endpoint, request, url, match[1], body, credentials)));
            await hold(state, fault?.after);
            if (state !== scenario || fault?.drop) {
              response.destroy();
              return;
            }
            if (fault?.omit && reply.body !== undefined && isJsonObject(reply.body)) {
              const omitted = new Set(fault.omit);
              reply = {
                ...reply,
                body: Object.fromEntries(
                  Object.entries(reply.body).filter(([field]) => !omitted.has(field)),
                ),
              };
            }
            if (isUncover && fault?.echoBearer) reply = uncoverBearerEcho(reply, endpoint, token);
            send(reply);
            return;
          }
          send(errorReply(404, "unknown_endpoint"));
        })().catch(() => {
          send(errorReply(500, "fake_unc_cloud_failure"));
        });
      },
    );
    // Keep Playwright's idle pooled connections until shutdown.
    server.keepAliveTimeout = 0;
    origin = await new Promise<string>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string")
          reject(new Error("Fake unc cloud did not bind TCP"));
        else resolve(`https://127.0.0.1:${String(address.port)}`);
      });
    });
    return {
      origin,
      controlKey,
      control,
      async close() {
        control.reset();
        try {
          await Promise.all([
            new Promise<void>((resolve, reject) => {
              server.close((error) => {
                if (error) reject(error);
                else resolve();
              });
              server.closeAllConnections();
            }),
            dispatcher.destroy(),
          ]);
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await dispatcher.destroy();
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
