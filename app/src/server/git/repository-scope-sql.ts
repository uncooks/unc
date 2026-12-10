import { sql, type SQL } from "drizzle-orm";

/** SQL counterpart of repositoryScopeKey for canonical persisted repository URLs. */
export function repositoryScopeKeySql(input: {
  provider: SQL;
  repoUrl: SQL;
  repoId?: SQL;
  host?: SQL;
}): SQL<string> {
  const url = sql`split_part(split_part(${input.repoUrl}, '?', 1), '#', 1)`;
  const host = input.host ?? sql`substring(${url} from '^https?://([^/]+)')`;
  const path = sql`regexp_replace(regexp_replace(
    regexp_replace(${url}, '^https?://[^/]+', ''), '/+$', ''), '[.]git$', '', 'i')`;
  const urlKey = sql`(${host}) || CASE WHEN (${input.provider}) = 'github' THEN lower(${path}) ELSE ${path} END`;
  const urlScope = sql<string>`'repo-url:' || ${urlKey}`;
  if (!input.repoId) return urlScope;
  return sql<string>`CASE WHEN nullif(trim(${input.repoId}), '') IS NOT NULL
    THEN 'repo:' || (${input.provider}) || ':' || (${host}) || ':' || (${input.repoId})
    ELSE ${urlScope} END`;
}
