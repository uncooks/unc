import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { z } from "zod";
import { and, eq, isNull } from "drizzle-orm";
import { projectSubscriptions, projectGitRemotes, projectLoops } from "@/server/db/schema";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { matchesClone } from "@/server/git/legacy-authority";
import { isDeepStrictEqual } from "node:util";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import { isEligibleUncUser } from "./eligibility";
import {
  registerAuthorityKind,
  registerIntegrationProvider,
  type AuthorityCheck,
} from "./registry";
import type { Tx } from "@/server/task-state/tx";

export const TRIGGER_HEAD_E2E_PROVIDER = "e2e-trigger-head";
const configSchema = z.strictObject({
  accountId: z.string(),
  projectId: z.string(),
  userId: z.string(),
});
const frozenSchema = configSchema.extend({ subscriptionId: z.uuid() });
const payloadSchema = z.object({ target: taskCodeTargetSchema });

function gate(): void {
  if (!e2eFixturesEnabled()) throw new Error("E2E-only trigger-head fixture");
}
async function destination(
  tx: Tx,
  frozen: z.infer<typeof frozenSchema>,
  projectId: string,
): Promise<AuthorityCheck> {
  gate();
  if (frozen.projectId !== projectId) return { refused: "destination_access_revoked" };
  const [row] = await tx
    .select({ subscription: projectSubscriptions })
    .from(projectSubscriptions)
    .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
    .where(
      and(
        eq(projectSubscriptions.id, frozen.subscriptionId),
        eq(projectSubscriptions.accountId, frozen.accountId),
        eq(projectSubscriptions.projectId, projectId),
        eq(projectSubscriptions.provider, TRIGGER_HEAD_E2E_PROVIDER),
        eq(projectSubscriptions.enabled, true),
        isNull(projectLoops.deletedAt),
      ),
    )
    .limit(1);
  const subscription = row?.subscription;
  const config = configSchema.safeParse(subscription?.authorityConfig);
  if (
    !config.success ||
    config.data.userId !== frozen.userId ||
    config.data.accountId !== frozen.accountId ||
    config.data.projectId !== frozen.projectId ||
    !(await isEligibleUncUser(tx, frozen))
  )
    return { refused: "destination_access_revoked" };
  return { ok: true };
}

let registered = false;
/** A separate fixture event; the ordinary webhook provider has no trigger-head capability. */
export function registerTriggerHeadE2eProvider(): void {
  gate();
  if (registered) return;
  registered = true;
  registerAuthorityKind({
    kind: TRIGGER_HEAD_E2E_PROVIDER,
    configSchema,
    async admit(tx, { occurrence, accountId }) {
      gate();
      const [subscription] = await tx
        .select()
        .from(projectSubscriptions)
        .where(
          eq(
            projectSubscriptions.id,
            occurrence.targetSubscriptionId ?? "00000000-0000-0000-0000-000000000000",
          ),
        )
        .limit(1);
      const config = configSchema.safeParse(subscription?.authorityConfig);
      if (
        !subscription ||
        !config.success ||
        accountId !== config.data.accountId ||
        occurrence.connectionKey !== subscription.connectionKey ||
        occurrence.envelope.actor.uncUserId !== config.data.userId
      )
        return { refused: "fixture_identity_mismatch" };
      const frozen = { ...config.data, subscriptionId: subscription.id };
      const checked = await destination(tx, frozen, config.data.projectId);
      return "refused" in checked ? checked : { frozen };
    },
    async lockForDestination(tx, input) {
      const frozen = frozenSchema.safeParse(input.frozen);
      if (!frozen.success || frozen.data.accountId !== input.accountId)
        return { refused: "destination_access_revoked" };
      return destination(tx, frozen.data, input.projectId);
    },
    async checkDestinationAccess(tx, input) {
      const frozen = frozenSchema.safeParse(input.accessTarget.frozen);
      return frozen.success
        ? destination(tx, frozen.data, input.projectId)
        : { refused: "destination_access_revoked" };
    },
    async validateSubscriptionConfig(tx, input) {
      gate();
      const config = configSchema.parse(input.config);
      if (
        config.accountId !== input.accountId ||
        config.projectId !== input.projectId ||
        !(await isEligibleUncUser(tx, config))
      )
        return { refused: "principal_ineligible" };
      return { ok: true, normalized: config, connectionKey: `e2e:${input.subscriptionId}` };
    },
    redactConfig: (config) => config,
    testMatchAuthority: () => Promise.resolve({ refused: "fixture_admission_only" }),
  });
  registerIntegrationProvider({
    id: TRIGGER_HEAD_E2E_PROVIDER,
    source: "github",
    eventTypes: {
      head: {
        type: "head",
        label: "Triggering pull request",
        eventClass: "fresh",
        authorityKind: TRIGGER_HEAD_E2E_PROVIDER,
        filterSchema: z.strictObject({}),
        keyPrecedence: [],
        triggerChannelKinds: [],
        payloadSchema: () => ({
          type: "object",
          properties: {
            title: { type: "string" },
            brief: { type: "string" },
            content: { type: "string" },
            target: { type: "object" },
          },
        }),
        supportsWorkOnTriggerHead: true,
        prepareCodeTarget: {
          prepare(_db, { inbox }) {
            gate();
            const { target } = payloadSchema.parse(inbox.payload);
            return Promise.resolve({
              repository: target.repository,
              branch: target.branch,
              baseBranch: target.baseBranch,
              headSha: target.initialHeadSha,
              witness: { inboxId: inbox.id },
            });
          },
          async revalidate(tx, { inbox, revision, prepared }) {
            gate();
            const { target } = payloadSchema.parse(inbox.payload);
            const repository = target.repository;
            if (repository.forgeRepoId === null)
              return { refused: "code_target_repository_mismatch" };
            let origin: string;
            try {
              origin = repositoryCoordinates(repository.repoUrl).origin;
            } catch {
              return { refused: "code_target_repository_mismatch" };
            }
            const r = projectGitRemotes;
            const rows = await tx
              .select({
                repoUrl: r.repoUrl,
                repoUrlKey: r.repoUrlKey,
                origin: r.origin,
                gitProvider: r.gitProvider,
              })
              .from(r)
              .where(
                and(
                  eq(r.projectId, revision.projectId),
                  eq(r.accountId, inbox.accountId),
                  eq(r.state, "attached"),
                  eq(r.gitProvider, repository.provider),
                  eq(r.origin, origin),
                  eq(r.forgeRepoId, repository.forgeRepoId),
                  isNull(r.repositoryConflictRevision),
                ),
              )
              .for("share");
            const matches = rows.filter((row) =>
              matchesClone(row, repository.repoUrl, repository.provider),
            );
            if (
              matches.length !== 1 ||
              !isDeepStrictEqual(prepared.repository, repository) ||
              prepared.branch !== target.branch ||
              prepared.headSha !== target.initialHeadSha ||
              prepared.baseBranch !== target.baseBranch
            )
              return { refused: "code_target_repository_mismatch" };
            return { ok: true };
          },
        },
      },
    },
  });
}
