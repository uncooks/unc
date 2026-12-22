import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { integrationLoopSeedDemands, integrationLoopSeedStates } from "@/server/db/schema";
import type { SeedTarget } from "./registry";

/** Advance when shared seed semantics change; providers separately version their authored catalog. */
export const LOOP_SEED_SCHEMA_VERSION = 1;

/** Match unc_forge_seed_storage_key in the migration. Logical connection keys never change. */
export function forgeSeedStorageKey(connectionKey: string, remoteId: string): string {
  return JSON.stringify(["forge-remote-seed-v1", connectionKey, remoteId]);
}

export function seedTargetStorageKey(target: SeedTarget): string {
  const key = target.connection.connectionKey;
  return target.remoteAuthority
    ? forgeSeedStorageKey(key, target.remoteAuthority.anchor.remoteId)
    : key;
}

export function forgeSeedStorageKeySql(connectionKey: SQLWrapper, remoteId: SQLWrapper): SQL {
  return sql`unc_forge_seed_storage_key(${connectionKey}, ${remoteId})`;
}

/** Source discovery applies this before provider connection/authority resolution. */
export function seedTargetPendingSql(
  projectId: string | SQLWrapper,
  provider: string,
  connectionKey: string | SQLWrapper,
  catalogVersion: number,
  includeBackoff = false,
): SQL {
  return sql`(SELECT true
    FROM ${integrationLoopSeedStates} seed_state
    WHERE seed_state.project_id = ${projectId} AND seed_state.provider = ${provider}
      AND seed_state.connection_key = ${connectionKey}
      AND (
        (${!includeBackoff} AND seed_state.retry_after > now())
        OR seed_state.schema_version > ${LOOP_SEED_SCHEMA_VERSION}
        OR seed_state.catalog_version > ${catalogVersion}
        OR (seed_state.schema_version = ${LOOP_SEED_SCHEMA_VERSION}
          AND seed_state.catalog_version = ${catalogVersion}
          AND (SELECT true FROM ${integrationLoopSeedDemands} demand
            WHERE demand.project_id = seed_state.project_id AND demand.provider = seed_state.provider
              AND demand.connection_key = seed_state.connection_key LIMIT 1) IS NULL)
      )
    LIMIT 1
  ) IS NULL`;
}
