import { z } from "zod";
import type { JsonObject } from "@/lib/json-value";
import { digest } from "@/server/git/legacy-authority";
import type { RemoteHookRetryEnvelope } from "@/server/git/remote-hook-contracts";
import { forgeOccurrenceKey, type forgeReleasePayloadSchema } from "./contracts";
import { id, object, sha, text, timestamp } from "./normalize";

export type TagPayload = z.infer<typeof forgeReleasePayloadSchema>;
export type TagRepository = Pick<
  RemoteHookRetryEnvelope["target"],
  "accountId" | "provider" | "origin" | "forgeRepoId"
>;

export function tagRepoKey(repo: TagRepository) {
  return digest([repo.accountId, repo.provider, repo.origin, repo.forgeRepoId]);
}

// An authenticated installation push can identify the repository without
// identifying any tenant. This digest is only a negative coverage fence.
export function unboundTagKey(repo: Omit<TagRepository, "accountId">) {
  return digest([repo.provider, repo.origin, repo.forgeRepoId]);
}

const hash = z.string().length(64);
export const revisionSchema = z.strictObject({
  base: hash,
  pushedAt: z.string().nullable(),
  semanticId: z.string(),
  legacyId: z.string(),
  key: hash,
  scope: hash.nullable(),
  message: hash.nullable(),
  fields: z.record(z.string(), hash),
});
export type TagRevision = z.infer<typeof revisionSchema>;

export function tagRevision(
  repo: TagRepository,
  p: TagPayload,
  raw?: JsonObject,
  input?: RemoteHookRetryEnvelope,
): TagRevision {
  const local =
    repo.provider === "gitlab" && (p.kind === "tag" ? !p.providerTime : p.action === "update");
  const scope =
    local && input?.source.kind === "direct"
      ? digest([input.target.remoteId, input.source.installedGeneration])
      : null;
  const message = scope && input?.signedGitlabMessage ? digest([input.deliveryId]) : null;
  const objectId =
    p.kind === "tag"
      ? "refs/tags/" + p.tag
      : "release:" + (repo.provider === "github" ? id(object(raw?.release).id) : p.tag);
  const revision =
    p.kind === "tag"
      ? p.headSha
      : ((repo.provider === "github" ? timestamp(object(raw?.release).updated_at) : null) ??
        p.publishedAt);
  const legacyId = forgeOccurrenceKey(p.repository, objectId, p.action, revision ?? "unverified");
  const base = digest([tagRepoKey(repo), legacyId]);
  const discriminator = p.providerTime
    ? ["push", p.providerTime]
    : message
      ? ["message", scope, message]
      : null;
  const semanticId = discriminator ? JSON.stringify([legacyId, ...discriminator]) : legacyId;
  const fields: Record<string, string> = {};
  if (repo.provider === "gitlab" && p.kind === "release") {
    // Missing or defaulted fields cannot exclude an earlier signed copy.
    if (raw ? typeof raw.name === "string" : p.title !== "") fields.title = digest([p.title]);
    if (raw ? typeof raw.description === "string" : p.body !== "") fields.body = digest([p.body]);
    if (p.headSha) fields.commit = digest([p.headSha]);
  }
  return {
    base,
    pushedAt: p.providerTime,
    legacyId,
    semanticId,
    key: digest([tagRepoKey(repo), semanticId]),
    scope,
    message,
    fields,
  };
}

type Projection = Pick<TagRevision, "scope" | "message" | "fields">;

// Content can rule out an old copy, but cannot supply a missing revision.
export function guardedReplay(original: Projection, incoming: Projection) {
  return (!!incoming.scope && !incoming.message) || samePossibleUpdate(original, incoming);
}

export function samePossibleUpdate(a: Projection, b: Projection) {
  if (a.scope && a.scope === b.scope && a.message && b.message) return a.message === b.message;
  return !Object.entries(a.fields).some(([k, v]) => b.fields[k] !== undefined && b.fields[k] !== v);
}

export function publishedRelease(
  provider: TagRepository["provider"],
  raw: JsonObject,
  receivedAt: string,
) {
  const github = provider === "github";
  const release = github ? object(raw.release) : raw;
  const at = timestamp(github ? release.published_at : raw.released_at);
  if (!at || Date.parse(at) > Date.parse(receivedAt)) return false;
  return github
    ? ["published", "released", "prereleased"].includes(text(raw.action)) &&
        release.draft !== true &&
        !!id(release.id)
    : ["create", "update"].includes(text(raw.action));
}

/** A local Standard Webhooks message is meaningful only on its signing generation. */
export function tagTransportId(input: RemoteHookRetryEnvelope) {
  const { target, source, payload, event, deliveryId } = input;
  if (
    target.provider === "gitlab" &&
    source.kind === "direct" &&
    input.signedGitlabMessage &&
    ((["Tag Push Hook", "Push Hook"].includes(event) &&
      text(payload.ref).startsWith("refs/tags/") &&
      sha(payload.checkout_sha) &&
      !timestamp(payload.event_created_at)) ||
      (event === "Release Hook" && payload.action === "update"))
  )
    return "gitlab-local:" + digest([source.installedGeneration, deliveryId]);
  return deliveryId;
}

export function releasePayload(
  provider: TagRepository["provider"],
  raw: JsonObject,
  repository: TagPayload["repository"],
): TagPayload | null {
  const github = provider === "github";
  const r = github ? object(raw.release) : raw;
  const tag = text(github ? r.tag_name : r.tag);
  if (!tag || (github && !id(r.id))) return null;
  return {
    repository,
    kind: "release",
    action: text(raw.action) || (github ? "updated" : "released"),
    headSha: github ? null : sha(object(r.commit).id),
    branch: null,
    tag,
    title: text(r.name),
    body: text(github ? r.body : r.description),
    url: text(github ? r.html_url : r.url) || null,
    publishedAt: timestamp(github ? r.published_at : r.released_at),
    providerTime: null,
  };
}
