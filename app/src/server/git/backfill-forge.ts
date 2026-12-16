import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import {
  integrationConnectionDefaults as defaults,
  integrationLoopSeedStates as states,
} from "@/server/db/schema";
import { forgeConnectionKey } from "@/server/integrations/forge/contracts";
import {
  isForgeRemoteActivated,
  prepareBackfillForgeAuthority,
  readForgeRemote,
} from "@/server/integrations/forge/remote-authority";
import { forgeRepositoryDefaultKey } from "@/server/integrations/routing/forge-defaults";
import { forgeSeedStorageKey } from "@/server/integrations/routing/seed-state";
import { requireEvidence, type Evidence, type Tx } from "./backfill-evidence";
import { legacyOriginId } from "./legacy-authority";

type DefaultCopy = typeof defaults.$inferSelect;
const stateColumns = {
  projectId: states.projectId,
  provider: states.provider,
  connectionKey: states.connectionKey,
  schemaVersion: states.schemaVersion,
  catalogVersion: states.catalogVersion,
  retryAfter: sql<string | null>`${states.retryAfter}::text`,
};

function readSeedState(
  tx: Tx,
  key: Pick<typeof states.$inferSelect, "projectId" | "provider" | "connectionKey">,
) {
  return tx
    .select(stateColumns)
    .from(states)
    .where(
      and(
        eq(states.projectId, key.projectId),
        eq(states.provider, key.provider),
        eq(states.connectionKey, key.connectionKey),
      ),
    );
}

function readDefault(tx: Tx, key: Omit<DefaultCopy, "defaultProjectId">) {
  return tx
    .select()
    .from(defaults)
    .where(
      and(
        eq(defaults.accountId, key.accountId),
        eq(defaults.provider, key.provider),
        eq(defaults.connectionKey, key.connectionKey),
      ),
    );
}

type SeedCopy = Awaited<ReturnType<typeof readSeedState>>[number];

export interface ForgeAdoptionCopies {
  defaults: DefaultCopy[];
  states: SeedCopy[];
}

/** Called only after original remote, project choices, and slot checkpoints match the manifest. */
export async function planForgeAdoption(tx: Tx, proofs: Evidence[]) {
  const copies: ForgeAdoptionCopies = { defaults: [], states: [] };
  let existing = 0;
  for (const proof of proofs) {
    if (!proof.current) continue;
    const { accountId, projectId, current } = proof;
    const ref = { accountId, projectId, remoteId: legacyOriginId(proof) };
    const row = await readForgeRemote(tx, ref);
    if (!row?.forgeAutomation) continue;
    const frozen = await prepareBackfillForgeAuthority(tx, ref, current.verifiedAt);
    if (
      !frozen ||
      frozen.config.via === "account_pat" ||
      frozen.repository.url !== current.repoUrl ||
      frozen.repository.id !== current.forgeRepoId ||
      row.origin !== current.origin ||
      !isForgeRemoteActivated(row, frozen)
    )
      continue;
    const { provider } = frozen;
    const connectionKey = forgeConnectionKey(provider, frozen.config);
    const connection = { accountId, provider, connectionKey };
    const [sourceDefault] = await readDefault(tx, connection);
    if (sourceDefault?.defaultProjectId === projectId) {
      const expected = {
        ...forgeRepositoryDefaultKey(connection, {
          origin: current.origin,
          id: current.forgeRepoId,
        }),
        defaultProjectId: projectId,
      };
      const [actual] = await readDefault(tx, expected);
      requireEvidence(
        !actual || isDeepStrictEqual(actual, expected),
        "conflicting Forge routing default",
        projectId,
      );
      copies.defaults.push(expected);
      if (actual) existing++;
    }
    const [sourceState] = await readSeedState(tx, { projectId, provider, connectionKey });
    if (sourceState) {
      const expected = {
        ...sourceState,
        connectionKey: forgeSeedStorageKey(connectionKey, ref.remoteId),
      };
      const [actual] = await readSeedState(tx, expected);
      requireEvidence(
        !actual || isDeepStrictEqual(actual, expected),
        "conflicting Forge seed state",
        projectId,
      );
      copies.states.push(expected);
      if (actual) existing++;
    }
  }
  const complete = existing === copies.defaults.length + copies.states.length;
  requireEvidence(existing === 0 || complete, "partial Forge adoption", "database");
  return {
    // All candidate rows have matched exactly under the table write fence.
    exclude: existing ? copies : undefined,
    complete,
    async write() {
      if (existing) return;
      for (const copy of copies.defaults) await tx.insert(defaults).values(copy);
      for (const copy of copies.states) {
        const { retryAfter, ...rest } = copy;
        await tx.insert(states).values({ ...rest, retryAfter: sql`${retryAfter}::timestamptz` });
      }
    },
  };
}
