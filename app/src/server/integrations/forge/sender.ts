import { inboundForgeClient, ensureInboundFailureRegistry } from "../routing/external-failure";
import { GitProviderError } from "@/server/git/errors";
import { and, eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import { credentialAccounts, integrationInbox } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeIdentityProviderId,
  githubUserCanWrite,
  gitlabUserCanWrite,
} from "@/server/git/forge-identity";
import type {
  IntegrationProvider,
  NormalizedOccurrence,
  InboxOccurrence,
} from "../routing/registry";
import {
  RoutingDeferred,
  RoutingIdentityChanged,
  RoutingRefusal,
} from "../routing/settlement-errors";
import {
  forgePayloadSchema,
  forgeConnectionKey,
  forgeAuthorityKind,
  forgeIdSchema,
  forgeRoutingAuthoritySchema,
  type ForgeRoutingAuthority,
} from "./contracts";
import { hasRemoteCoverageHeld } from "@/server/git/remote-connection";
import { lockForgeRemoteAuthority } from "./remote-authority";
import { forgeRoutingEvidenceSchema } from "./remote-ingress-contracts";
import type { ForgeRoutingClientFactory } from "./client";

export const FORGE_WITNESS_TTL_MS = 60_000;
export const forgePermissionWitnessSchema = z.strictObject({
  authority: forgeRoutingAuthoritySchema,
  expectedRepositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  providerUserId: z.string().min(1),
  login: z.string(),
  canWrite: z.boolean(),
  checkedAt: z.number(),
  link: z
    .strictObject({
      id: z.string(),
      userId: z.string(),
      updatedAt: z.string(),
      providerId: z.string(),
    })
    .nullable(),
});
export type ForgePermissionWitness = z.infer<typeof forgePermissionWitnessSchema>;

export async function resolveForgeIdentity(
  db: AppDb | Tx,
  frozen: ForgeRoutingAuthority,
  providerUserId: string,
  lock = false,
) {
  const providerId = await forgeIdentityProviderId(db, {
    accountId: frozen.accountId,
    provider: frozen.provider,
    host: frozen.repository.host,
  });
  if (!providerId) return null;
  const query = db
    .select()
    .from(credentialAccounts)
    .where(
      and(
        eq(credentialAccounts.providerId, providerId),
        eq(credentialAccounts.accountId, providerUserId),
      ),
    )
    .limit(1);
  const [link] = await (lock ? query.for("share") : query);
  return link ?? null;
}
export async function readOccurrenceAuthority(
  db: AppDb,
  occurrence: NormalizedOccurrence,
): Promise<ForgeRoutingAuthority | null> {
  const immediate = readForgeAuthority(occurrence.authorityEvidence);
  if (immediate) return matchesInboxAuthority(occurrence, immediate) ? immediate : null;
  const [inbox] = await db
    .select({ accessTarget: integrationInbox.accessTarget })
    .from(integrationInbox)
    .where(
      and(
        eq(integrationInbox.accountId, occurrence.accountId),
        eq(integrationInbox.provider, occurrence.provider),
        eq(integrationInbox.connectionKey, occurrence.connectionKey),
        eq(integrationInbox.occurrenceId, occurrence.occurrenceId),
      ),
    )
    .limit(1);
  const frozen = readForgeAuthority(inbox?.accessTarget.frozen);
  return frozen &&
    matchesInboxAuthority(occurrence, frozen) &&
    (!("mode" in frozen) || inbox?.accessTarget.kind === forgeAuthorityKind(frozen.provider))
    ? frozen
    : null;
}

function readForgeAuthority(
  evidence: NormalizedOccurrence["authorityEvidence"] | InboxOccurrence["accessTarget"]["frozen"],
): ForgeRoutingAuthority | null {
  const remote = forgeRoutingEvidenceSchema.safeParse(evidence);
  if (remote.success) return remote.data.authority;
  return null;
}

function matchesInboxAuthority(
  inbox: Pick<InboxOccurrence, "accountId" | "provider" | "connectionKey">,
  authority: ForgeRoutingAuthority,
) {
  return (
    authority.accountId === inbox.accountId &&
    authority.provider === inbox.provider &&
    forgeConnectionKey(authority.provider, authority.config) === inbox.connectionKey
  );
}

/** Remote-aware stages opt in; scalar consumers cannot pick up a staged witness. */
export function inboxForgeRoutingAuthority(inbox: InboxOccurrence): ForgeRoutingAuthority | null {
  const frozen = readForgeAuthority(inbox.accessTarget.frozen);
  if (
    !frozen ||
    !matchesInboxAuthority(inbox, frozen) ||
    ("mode" in frozen && inbox.accessTarget.kind !== forgeAuthorityKind(frozen.provider))
  )
    return null;
  return frozen;
}
export const resolveForgeSender: NonNullable<IntegrationProvider["resolveSender"]> = async (
  tx,
  inbox,
) => {
  if (inbox.actor.isBot || inbox.actor.machine) return null;
  const frozen = inboxForgeRoutingAuthority(inbox);
  if (!frozen) return null;
  const identity = await resolveForgeIdentity(tx, frozen, inbox.actor.providerUserId);
  return identity?.userId ?? { pending_identity: true };
};
/** Whether the provider refused the connection's own credential, which says nothing about the person. */
function refusedConnection(error: Error): error is RoutingRefusal {
  return (
    error instanceof RoutingRefusal &&
    error.reason !== "repository_identity_mismatch" &&
    error.external !== undefined &&
    error.external.failure.errorClass !== "not_found"
  );
}
/** Whether a failed permission read still says that the person cannot write. */
function deniesWrite(error: Error, starting: boolean) {
  if (error instanceof RoutingRefusal) return error.reason !== "repository_identity_mismatch";
  if (!(error instanceof GitProviderError)) return false;
  if (starting) return error.errorClass === "not_found";
  return (
    ["forbidden", "not_found", "unauthorized"].includes(error.errorClass ?? "") ||
    [401, 403, 404].includes(error.statusCode ?? 0)
  );
}
export async function prepareForgeWriteWitness(
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  providerUserId: string,
  login: string,
  clientFactory: ForgeRoutingClientFactory,
  { signal, starting = false }: { signal?: AbortSignal; starting?: boolean } = {},
): Promise<ForgePermissionWitness> {
  if ("mode" in frozen && !forgeIdSchema.safeParse(providerUserId).success)
    throw new RoutingRefusal("context_only");
  const link = await resolveForgeIdentity(db, frozen, providerUserId);
  const verifiedLogin = link?.forgeLogin ?? login;
  ensureInboundFailureRegistry();
  const client = inboundForgeClient(db, frozen, clientFactory, { signal });
  let canWrite = false;
  try {
    canWrite =
      frozen.provider === "github"
        ? !!verifiedLogin &&
          githubUserCanWrite(
            await client.getCollaboratorPermission({
              login: verifiedLogin,
              expectedRepositoryId: frozen.repository.id,
              userId: providerUserId,
            }),
            providerUserId,
          )
        : gitlabUserCanWrite(
            await client.getMemberAccessLevel({
              userId: providerUserId,
              expectedRepositoryId: frozen.repository.id,
            }),
          );
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    // A refusal would withdraw the start; deferred, it is tried again.
    if (starting && refusedConnection(error))
      throw new RoutingDeferred(error.reason, error.external);
    if (!deniesWrite(error, starting)) throw error;
  }
  return {
    authority: frozen,
    expectedRepositoryId: frozen.repository.id,
    providerUserId,
    login: verifiedLogin,
    canWrite,
    checkedAt: Date.now(),
    link: link
      ? {
          id: link.id,
          userId: link.userId,
          updatedAt: link.updatedAt.toISOString(),
          providerId: link.providerId,
        }
      : null,
  };
}
/** The connection fence precedes identity reads; verification never calls the provider. */
export async function verifyForgeWriteWitness(
  tx: Tx,
  witness: ForgePermissionWitness,
  frozen: ForgeRoutingAuthority,
  providerUserId: string,
  _projectId?: string,
  userId?: string,
  activation: "enabled" | "epoch" = "epoch",
  projectOnly = false,
): Promise<boolean> {
  const age = Date.now() - witness.checkedAt;
  if (
    witness.expectedRepositoryId !== frozen.repository.id ||
    !witness.canWrite ||
    age < 0 ||
    age > FORGE_WITNESS_TTL_MS ||
    witness.providerUserId !== providerUserId ||
    !isDeepStrictEqual(witness.authority, frozen) ||
    !("mode" in frozen
      ? // The source proves actor permission on this repository. Routing separately
        // fences the chosen destination, which can be a different attachment.
        forgeIdSchema.safeParse(providerUserId).success &&
        (await lockForgeRemoteAuthority(tx, frozen, {
          coverageHeld: hasRemoteCoverageHeld(tx, frozen.accountId),
          activation,
          projectOnly,
        }))
      : false)
  )
    return false;
  const link = await resolveForgeIdentity(tx, frozen, providerUserId, true);
  if (Date.now() - witness.checkedAt > FORGE_WITNESS_TTL_MS) return false;
  if (!witness.link) return !link && userId === undefined;
  return (
    !!link &&
    link.id === witness.link.id &&
    link.userId === witness.link.userId &&
    link.providerId === witness.link.providerId &&
    link.updatedAt.toISOString() === witness.link.updatedAt &&
    (!userId || userId === link.userId)
  );
}
export function createForgePermissionWitness(
  clientFactory: ForgeRoutingClientFactory,
): NonNullable<IntegrationProvider["permissionWitness"]> {
  return async (db, occurrence, options) => {
    if (occurrence.envelope.actor.isBot || occurrence.envelope.actor.machine) return null;
    const frozen = await readOccurrenceAuthority(db, occurrence);
    const payload = forgePayloadSchema.safeParse(occurrence.payload);
    if (payload.success && "routingRefusal" in payload.data && payload.data.routingRefusal)
      throw new RoutingRefusal(payload.data.routingRefusal);
    if (
      !frozen ||
      !payload.success ||
      frozen.accountId !== occurrence.accountId ||
      frozen.provider !== occurrence.provider ||
      forgeConnectionKey(frozen.provider, frozen.config) !== occurrence.connectionKey ||
      !isDeepStrictEqual(payload.data.repository, frozen.repository)
    )
      return null;
    try {
      return await prepareForgeWriteWitness(
        db,
        frozen,
        occurrence.envelope.actor.providerUserId,
        typeof occurrence.envelope.subject.actorLogin === "string"
          ? occurrence.envelope.subject.actorLogin
          : "",
        clientFactory,
        options,
      );
    } catch (error) {
      if (error instanceof GitProviderError && error.errorClass === "repository_identity_mismatch")
        throw new RoutingRefusal("repository_identity_mismatch");
      throw error;
    }
  };
}
export const revalidateForgePermission: NonNullable<
  IntegrationProvider["revalidatePermission"]
> = async (tx, { inbox, projectId, userId, witness, starting }) => {
  const parsed = forgePermissionWitnessSchema.safeParse(witness),
    frozen = inboxForgeRoutingAuthority(inbox);
  return parsed.success &&
    frozen &&
    (await verifyForgeWriteWitness(
      tx,
      parsed.data,
      frozen,
      inbox.actor.providerUserId,
      projectId,
      userId,
      "epoch",
      starting,
    ))
    ? { ok: true }
    : { refused: "context_only" };
};
export const armForgeIdentityPending: NonNullable<
  IntegrationProvider["armIdentityPending"]
> = async (tx, input) => {
  const parsed = forgePermissionWitnessSchema.safeParse(input.witness),
    frozen = inboxForgeRoutingAuthority(input.inbox);
  const linked = () => frozen && resolveForgeIdentity(tx, frozen, input.inbox.actor.providerUserId);
  if (await linked()) throw new RoutingIdentityChanged("identity_changed");
  if (!parsed.success || !frozen || input.inbox.actor.isBot || input.inbox.actor.machine)
    throw new RoutingRefusal("context_only");
  const valid = await verifyForgeWriteWitness(
    tx,
    parsed.data,
    frozen,
    input.inbox.actor.providerUserId,
  );
  if (!valid) {
    // The link may commit while the write witness waits on remote authority.
    if ("mode" in frozen && (await linked())) throw new RoutingIdentityChanged("identity_changed");
    throw new RoutingRefusal("context_only");
  }
  return { expiresAt: input.expiresAt };
};
