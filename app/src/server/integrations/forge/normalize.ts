import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import {
  parseCommentAddressing,
  parseCommentCommandMention,
} from "@/server/integrations/forge/comment-command";
import { createHash } from "node:crypto";
import { canonicalRepoUrl, parseGitLabRepoUrl } from "@/server/git/repo-url";
import type { NormalizedOccurrence } from "../routing/registry";
import { fullGitShaSchema, scopedKey, type FullGitSha } from "../routing/registry";
import {
  forgeCommentSubjectKey,
  forgeConnectionKey,
  forgeConversationKey,
  forgeLifecycleSubjectKey,
  forgeOccurrenceKey,
  forgePayloadSchema,
  forgeRepoRoutingKey,
  forgeRepositorySchema,
  type ForgeCommand,
  type ForgeProvider,
  type ForgeRoutingAuthority,
  type ForgePayload,
  type ForgeRepository,
} from "./contracts";

export interface ForgeObservationContext {
  authority: Pick<ForgeRoutingAuthority, "provider" | "accountId" | "repository">;
  receivedAt: Date;
  /** Verified ingress message identity, stable across provider retries and recovery. */
  deliveryId?: string;
  /** Installation-owned bot ids, not caller-supplied message fields. */
  botUserIds?: string[];
  appSlug?: string;
  /** Locally read, granted project slugs for legacy conversational designations. */
  projectSlugs?: string[];
}
export interface ForgeNormalizationContext extends ForgeObservationContext {
  authority: ForgeRoutingAuthority;
}
export function object(value: JsonValue | undefined): JsonObject {
  return value != null && isJsonObject(value) ? value : {};
}
export function text(value: JsonValue | undefined): string {
  return typeof value === "string" ? value : "";
}
export function id(value: JsonValue | undefined): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^[1-9][0-9]*$/.test(value)
      ? value
      : "";
}
/** Provider-observed coordinates for normalization, not credential or routing authority. */
export function forgeObservedRepository(
  provider: ForgeProvider,
  payload: JsonObject,
  fallbackUrl: string,
): ForgeRepository | null {
  const raw = object(provider === "github" ? payload.repository : payload.project);
  const repoId = id(raw.id) || (provider === "gitlab" ? id(payload.project_id) : "");
  if (!repoId) return null;
  const providerUrl = text(provider === "github" ? raw.html_url : raw.web_url);
  const url = canonicalRepoUrl(providerUrl || fallbackUrl);
  const parsed = forgeRepositorySchema.safeParse({
    host: new URL(url).host,
    id: repoId,
    fullPath: parseGitLabRepoUrl(url).projectPath,
    url,
  });
  return parsed.success ? parsed.data : null;
}
export function number(value: JsonValue | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}
export function sha(value: JsonValue | undefined): FullGitSha | null {
  const parsed = fullGitShaSchema.safeParse(
    typeof value === "string" ? value.toLowerCase() : value,
  );
  return parsed.success ? parsed.data : null;
}
export function timestamp(value: JsonValue | undefined): string | null {
  const raw =
    typeof value === "number" ? value * 1000 : text(value).replace(/ UTC$/, "Z").replace(" ", "T");
  const date = new Date(raw);
  return raw && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}
/**
 * Per-push evidence every delivery copy of one branch push shares: the pusher id and, on
 * GitHub, the push time. GitLab sends no push time, and its message ids differ per hook.
 */
export function forgePushEvidence(raw: JsonObject, context: ForgeObservationContext): string {
  return context.authority.provider === "github"
    ? JSON.stringify([id(object(raw.sender).id), timestamp(object(raw.repository).pushed_at) ?? ""])
    : JSON.stringify([id(object(raw.user).id) || id(raw.user_id)]);
}
export function labels(value: JsonValue | undefined): string[] {
  return Array.isArray(value)
    ? value
        .flatMap((entry) => {
          const name =
            typeof entry === "string" ? entry : text(object(entry).name ?? object(entry).title);
          return name ? [name] : [];
        })
        .sort()
    : [];
}
/** A project token is explicit only before an intent verb; ordinary prose is conversational. */
export function parseForgeCommand(
  body: string,
  projectSlugs: readonly string[] = [],
): ForgeCommand | null {
  const mention = parseCommentCommandMention(body);
  if (mention?.name.toLowerCase() !== "unc") return null;
  const words = mention.text.split(/\s+/).filter(Boolean);
  const verb = /^(implement|do|fix)$/i;
  const projectSlug =
    words[0] &&
    !verb.test(words[0]) &&
    ((words[1] && verb.test(words[1])) ||
      projectSlugs.some((slug) => slug.toLowerCase() === words[0]?.toLowerCase()))
      ? words[0]
      : undefined;
  return {
    intent: verb.test(words[projectSlug ? 1 : 0] ?? "") ? "implement" : "converse",
    recipients: ["unc"],
    ...(projectSlug ? { projectSlug } : {}),
  };
}
export interface ForgeNormalizedInput {
  payload: ForgePayload;
  type: string;
  objectId: string;
  revision: string;
  discriminator?: string;
  actorId: string;
  actorLogin?: string;
  bot?: boolean;
  selfBot?: boolean;
  mutation?: boolean;
  deleted?: boolean;
  machine?: boolean;
  stateFact?: boolean;
  ignoredReason?: string;
  label?: string;
  bodyAuthored?: boolean;
}
/** A tag or release always names its tag; release notes follow when present. */
function releaseText(payload: Extract<ForgePayload, { kind: "release" | "tag" }>): string {
  if (payload.kind === "tag") return `tag: ${payload.tag}`;
  const head = [
    `release: ${payload.tag}`,
    payload.title && payload.title !== payload.tag ? payload.title : "",
  ]
    .filter(Boolean)
    .join(" ");
  return payload.body ? `${head}\n\n${payload.body}` : head;
}
/** Canonical payload projection shared by admission and read-only loop samples. */
export function forgeEventFields(
  payload: ForgePayload,
  input: {
    label?: string;
    actorLogin?: string;
    actorId?: string;
    eventType?: string;
    bodyAuthored?: boolean;
    machine?: boolean;
  } = {},
): Pick<NormalizedOccurrence["envelope"], "subject" | "command" | "text" | "url" | "subtype"> {
  const target = "target" in payload ? payload.target : null;
  const command = "command" in payload ? payload.command : null;
  const label = input.label ?? ("label" in payload ? payload.label : undefined);
  const reviewer = input.actorLogin?.length
    ? input.actorLogin
    : input.actorId
      ? `provider user ${input.actorId}`
      : "unknown reviewer";
  return {
    subtype: payload.action,
    ...(input.eventType === "gitlab.review.submitted" &&
    payload.kind === "pr" &&
    payload.reviewState
      ? {
          text: `Review ${payload.reviewState} by ${reviewer} on ${payload.repository.fullPath} MR #${String(payload.target.number)}\n${payload.url}`,
        }
      : payload.kind === "tag" || payload.kind === "release"
        ? { text: releaseText(payload) }
        : "body" in payload
          ? input.bodyAuthored !== false || input.machine
            ? { text: payload.body }
            : {}
          : {
              text:
                payload.kind === "ci" && payload.failureSummary
                  ? payload.failureSummary
                  : "state" in payload
                    ? `${payload.kind}: ${payload.state}`
                    : payload.kind,
            }),
    ...("url" in payload && payload.url ? { url: payload.url } : {}),
    subject: {
      repo: forgeRepoRoutingKey(payload.repository),
      repoId: payload.repository.id,
      repoPath: payload.repository.fullPath,
      action: payload.action,
      ...(label ? { label } : {}),
      ...(target ? { targetKind: target.kind, number: target.number } : {}),
      ...("labels" in payload
        ? { labels: payload.labels, confidential: payload.confidential }
        : {}),
      ...("headBranch" in payload
        ? { headBranch: payload.headBranch, baseBranch: payload.baseBranch }
        : {}),
      ...("branch" in payload ? { branch: payload.branch } : {}),
      ...("environment" in payload ? { environment: payload.environment } : {}),
      ...("state" in payload ? { state: payload.state } : {}),
      ...(payload.kind === "ci" && payload.outcome ? { outcome: payload.outcome } : {}),
      ...(input.actorLogin ? { actorLogin: input.actorLogin } : {}),
    },
    ...(command ? { command } : {}),
  };
}

/** The hash excludes transport delivery ids, receipt time, authority revisions and wrapper metadata. */
export function forgeOccurrenceContent(
  context: ForgeObservationContext,
  input: ForgeNormalizedInput,
) {
  const payload = forgePayloadSchema.parse({
    ...input.payload,
    ...(input.label ? { label: input.label } : {}),
  });
  const { authority } = context;
  const provider = authority.provider;
  const target = "target" in payload ? payload.target : null;
  const command = "command" in payload ? payload.command : null;
  const machine = input.machine === true;
  const bot =
    !machine &&
    (input.bot === true ||
      context.botUserIds?.includes(input.actorId) === true ||
      ("body" in payload && /<!-- unc:[A-Za-z0-9:_-]+ -->/.test(payload.body)));
  const selfActor =
    !machine && (input.selfBot === true || context.botUserIds?.includes(input.actorId) === true);
  const marker = !machine && "body" in payload && /<!-- unc:[A-Za-z0-9:_-]+ -->/.test(payload.body);
  const action = payload.action;
  const occurrenceId = forgeOccurrenceKey(
    payload.repository,
    input.objectId,
    action,
    input.revision,
    input.discriminator,
  );
  const eventType = `${provider}.${input.type}`;
  const subjectKey =
    payload.kind === "comment"
      ? forgeCommentSubjectKey(payload.repository, payload.source, payload.commentId)
      : forgeLifecycleSubjectKey(
          payload.repository,
          input.objectId,
          action,
          input.revision,
          input.discriminator,
        );
  const conversation = target ? forgeConversationKey(payload.repository, target) : null;
  const envelope = {
    provider,
    type: eventType,
    subtype: action,
    actor: {
      providerUserId: input.actorId,
      isBot: bot,
      machine,
      ...(bot && !selfActor && input.actorId ? { botPrincipal: { userId: input.actorId } } : {}),
    },
    ...(input.ignoredReason
      ? { ignoredReason: input.ignoredReason }
      : selfActor
        ? { ignoredReason: "self_actor" }
        : marker
          ? { ignoredReason: "unc_marker" }
          : !machine && !input.actorId
            ? { ignoredReason: "invalid_actor" }
            : {}),
    ...forgeEventFields(payload, { ...input, machine, eventType }),
    receivedAt: context.receivedAt.toISOString(),
    ...(command ? { command } : {}),
  };
  const hashPayload = { ...payload };
  // The changed label is bound by occurrence identity/discriminator, not the content hash.
  if ("label" in hashPayload) delete hashPayload.label;
  if ("merged" in hashPayload) delete hashPayload.merged;
  if ("oldrev" in hashPayload) delete hashPayload.oldrev;
  if ("beforeSha" in hashPayload) delete hashPayload.beforeSha;
  // Persisted content identity stays independent of operation-correlation evidence.
  const hashActor = { providerUserId: input.actorId, isBot: bot, machine };
  const eventClass: NormalizedOccurrence["eventClass"] = input.stateFact
    ? "provider_state_fact"
    : input.mutation
      ? "input_mutation"
      : "fresh";
  return {
    provider,
    accountId: authority.accountId,
    occurrenceId,
    payload,
    payloadHash: createHash("sha256")
      .update(JSON.stringify({ payload: hashPayload, actor: hashActor, type: eventType }))
      .digest("hex"),
    eventClass,
    envelope,
    receivedAt: context.receivedAt,
    subjectKey,
    ...(conversation ? { conversationKey: conversation } : {}),
    subjectRevision: input.deleted ? `~deleted:${input.revision}` : input.revision,
    isDelete: input.deleted === true,
    reopenAuthority:
      (machine ||
        command !== null ||
        (payload.kind === "comment" && parseCommentAddressing(payload.body).length > 0)) &&
      !bot,
  };
}

export function withForgeOccurrenceAuthority(
  content: ReturnType<typeof forgeOccurrenceContent>,
  authority: ForgeRoutingAuthority,
): NormalizedOccurrence {
  const identity = {
    accountId: authority.accountId,
    provider: authority.provider,
    connectionKey: forgeConnectionKey(authority.provider, authority.config),
  };
  const { payload, conversationKey: conversation } = content;
  const target = "target" in payload ? payload.target : null;
  return {
    ...content,
    ...identity,
    authorityEvidence: authority,
    routingKeys: [
      {
        scope: scopedKey(identity, "channel", "repository"),
        key: forgeRepoRoutingKey(payload.repository),
      },
      ...(conversation && target
        ? [
            {
              scope: scopedKey(
                identity,
                "conversation",
                target.kind === "pr" ? "pr_comment" : "issue_comment",
              ),
              key: conversation,
            },
          ]
        : []),
    ],
  };
}
export function occurrence(
  context: ForgeNormalizationContext,
  input: ForgeNormalizedInput,
): NormalizedOccurrence {
  return withForgeOccurrenceAuthority(forgeOccurrenceContent(context, input), context.authority);
}

export function machineOccurrences(
  context: ForgeNormalizationContext,
  input: ForgeNormalizedInput,
): NormalizedOccurrence[] {
  return [
    occurrence(context, {
      ...input,
      type: `${input.type}.state`,
      objectId: `${input.objectId}:state`,
      machine: true,
      stateFact: true,
    }),
    occurrence(context, { ...input, machine: true }),
  ];
}
