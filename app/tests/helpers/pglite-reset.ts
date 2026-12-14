import type { PGlite } from "@electric-sql/pglite";

/**
 * The full shape of `public`: columns, constraints, indexes, routines and
 * triggers, plus the table and sequence lists the reset needs.
 *
 * DELETE cannot undo DDL. Compare the fingerprint on reuse and rebuild on
 * drift, including constraints or indexes added to existing tables.
 */
export async function readSchemaShape(pglite: PGlite): Promise<{
  tables: string[];
  sequences: string[];
  fingerprint: string;
}> {
  const tables = await pglite.query<{ name: string }>(
    `SELECT quote_ident(tablename) AS name FROM pg_tables
      WHERE schemaname = 'public' ORDER BY tablename`,
  );
  const sequences = await pglite.query<{ name: string }>(
    `SELECT quote_ident(sequencename) AS name FROM pg_sequences
      WHERE schemaname = 'public' ORDER BY sequencename`,
  );
  const fingerprint = await readSchemaFingerprint(pglite);
  return {
    tables: tables.rows.map((r) => r.name),
    sequences: sequences.rows.map((r) => r.name),
    fingerprint,
  };
}

export function buildResetSql(tables: string[], sequences: string[]): string {
  // `session_replication_role = replica` suspends FK triggers for the
  // transaction, so the tables can be emptied in any order. `SET LOCAL` scopes
  // it to the transaction — a plain `SET` would leak into the test itself and
  // silently disable every FK check.
  //
  // `DELETE` rather than `TRUNCATE`: 3 ms against 51 ms, because TRUNCATE
  // rewrites the file for each of the 73 tables and their indexes.
  const deletes = tables.map((t) => `DELETE FROM public.${t};`).join("\n");
  // DELETE does not roll sequences back, and specs assert on `agent 1`.
  const restarts = sequences.map((s) => `ALTER SEQUENCE public.${s} RESTART;`).join("\n");
  return `BEGIN;\nSET LOCAL session_replication_role = replica;\n${deletes}\n${restarts}\nCOMMIT;`;
}

export async function readSchemaFingerprint(pglite: PGlite): Promise<string> {
  const shape = await pglite.query<{ fingerprint: string | null }>(
    `SELECT string_agg(sig, E'\n' ORDER BY sig) AS fingerprint FROM (
       SELECT 'col:' || c.relname || '.' || a.attname || ':' ||
              format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':' ||
              coalesce(pg_get_expr(d.adbin, d.adrelid), '') AS sig
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
       UNION ALL
       SELECT 'con:' || conrelid::regclass::text || ':' || conname || ':' ||
              pg_get_constraintdef(oid)
         FROM pg_constraint WHERE connamespace = 'public'::regnamespace
       UNION ALL
       SELECT 'idx:' || indexname || ':' || indexdef FROM pg_indexes WHERE schemaname = 'public'
       UNION ALL
       SELECT 'fn:' || p.proname || CASE WHEN p.proname = 'unc_agent_execution_status'
         THEN ':' || pg_get_functiondef(p.oid) ELSE '' END FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
       UNION ALL
       SELECT 'trg:' || t.tgrelid::regclass::text || ':' || t.tgname FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal
     ) s`,
  );
  return shape.rows[0]?.fingerprint ?? "";
}
