-- Text search objects that the search vectors in the next migration call.
-- drizzle-kit does not model text search configurations or functions, so they
-- are created here. `TEXT_SEARCH_BOOTSTRAP_SQL` in src/server/db/text-search.ts
-- mirrors this file for databases built with pushSchema (test templates).
--
-- `unc_simple` is the `simple` dictionary with english stopwords: unstemmed
-- lexemes for prefix queries, without indexing `the` or `where`.
CREATE TEXT SEARCH DICTIONARY public.unc_simple_dict (TEMPLATE = pg_catalog.simple, STOPWORDS = english);--> statement-breakpoint
CREATE TEXT SEARCH CONFIGURATION public.unc_simple (COPY = pg_catalog.simple);--> statement-breakpoint
ALTER TEXT SEARCH CONFIGURATION public.unc_simple
  ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part, numword, numhword, hword_numpart
  WITH public.unc_simple_dict;--> statement-breakpoint
-- `/` and `.` runs become spaces, camelCase boundaries get a space:
-- `src/features/setupHandler.ts` -> `src features setup Handler ts`.
CREATE OR REPLACE FUNCTION unc_split_identifiers(t text) RETURNS text AS $$
  SELECT regexp_replace(
    regexp_replace(
      regexp_replace(t, '[/.]+', ' ', 'g'),
      '([a-z0-9])([A-Z])', '\1 \2', 'g'),
    '([A-Z])([A-Z][a-z])', '\1 \2', 'g');
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
-- `a || b` offsets b right after a's last position, so a phrase could match
-- across the boundary. The temporary lexeme pushes b 100 positions further.
-- The parser never emits a lexeme containing a space, so deleting it cannot
-- remove a real word.
CREATE OR REPLACE FUNCTION unc_tsvector_join(a tsvector, b tsvector) RETURNS tsvector AS $$
  SELECT ts_delete(a || '''unc gap'':100'::tsvector || b, 'unc gap');
$$ LANGUAGE SQL IMMUTABLE;--> statement-breakpoint
-- Up to four halves of one text: english raw, english split, unc_simple raw,
-- unc_simple split. The split halves are skipped when splitting changes
-- nothing. Nested objects are schema-qualified because PG17 runs index builds
-- and ANALYZE with a restricted search_path. IMMUTABLE holds: regex
-- replacement, tsvector operators and to_tsvector with a pinned config depend
-- only on their arguments.
CREATE OR REPLACE FUNCTION unc_search_vec(t text) RETURNS tsvector AS $$
  SELECT CASE WHEN split.s = t
    THEN public.unc_tsvector_join(to_tsvector('english', t), to_tsvector('public.unc_simple', t))
    ELSE public.unc_tsvector_join(
      public.unc_tsvector_join(
        public.unc_tsvector_join(to_tsvector('english', t), to_tsvector('english', split.s)),
        to_tsvector('public.unc_simple', t)),
      to_tsvector('public.unc_simple', split.s))
  END
  FROM (SELECT public.unc_split_identifiers(t) AS s) AS split;
$$ LANGUAGE SQL IMMUTABLE;
