-- Freeze legacy document writers while the live section projection becomes exact revision authority.
LOCK TABLE "documents" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
LOCK TABLE "document_sections" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
LOCK TABLE "document_revisions" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint

-- Legacy ownership moves transferred edit authority. Refresh source provenance from the current
-- legacy owner when it differs from the Wave 1 snapshot, and fill expansion defaults for rows
-- created after that snapshot ran.
UPDATE "documents" d
SET "placement" = COALESCE(d."placement", 'task'),
    "source_task_id" = CASE
      WHEN COALESCE(d."placement", 'task') = 'task' THEN d."task_id"
      ELSE d."source_task_id"
    END,
    "source_task_wire" = CASE
      WHEN COALESCE(d."placement", 'task') = 'task' THEN 'task_' || t."number"::text
      ELSE d."source_task_wire"
    END,
    "source_task_title" = CASE
      WHEN COALESCE(d."placement", 'task') = 'task' THEN t."title"
      ELSE d."source_task_title"
    END,
    "retention_state" = COALESCE(d."retention_state", 'ordinary')
FROM "tasks" t
WHERE t."id" = d."task_id"
  AND (
    d."placement" IS NULL
    OR d."retention_state" IS NULL
    OR (
      COALESCE(d."placement", 'task') = 'task'
      AND (
        d."source_task_id" IS DISTINCT FROM d."task_id"
        OR d."source_task_wire" IS DISTINCT FROM 'task_' || t."number"::text
        OR d."source_task_title" IS DISTINCT FROM t."title"
      )
    )
  );
--> statement-breakpoint

-- Snapshot the live projection at its actual current version. The deterministic id makes a
-- repeated cutover a no-op; an already-present exact revision wins through the version key.
WITH rendered AS (
  SELECT d."id" AS document_id,
         d."project_id" AS project_id,
         d."version" AS version,
         d."title" AS title,
         d."updated_at" AS updated_at,
         COALESCE(
           string_agg(
             '<!-- section: ' || s."id" || ' (v' || s."version"::text || ') -->'
             || CASE
                  WHEN s."level" > 0 AND s."heading" <> ''
                    THEN E'\n\n' || repeat('#', s."level") || ' ' || s."heading"
                  ELSE ''
                END
             || CASE WHEN s."body" <> '' THEN E'\n\n' || s."body" ELSE '' END,
             E'\n\n' ORDER BY s."position", s."id"
           ),
           ''
         ) AS markdown
  FROM "documents" d
  LEFT JOIN "document_sections" s ON s."document_id" = d."id"
  GROUP BY d."id", d."project_id", d."version", d."title", d."updated_at"
)
INSERT INTO "document_revisions" (
  "id", "project_id", "document_id", "version", "canonical_markdown", "content_hash",
  "title", "rationale", "source_kind", "created_at"
)
SELECT 'revision_cutover_' || md5(r.document_id || ':' || r.version::text),
       r.project_id,
       r.document_id,
       r.version,
       r.markdown,
       'md5:' || md5(r.markdown),
       r.title,
       'Cutover snapshot of the current live document state.',
       'backfill',
       r.updated_at
FROM rendered r
ON CONFLICT ("document_id", "version") DO NOTHING;
--> statement-breakpoint

-- Point at whichever immutable row owns the live version, including a row inserted by an
-- already-cut-over writer before this migration acquired its lock.
UPDATE "documents" d
SET "current_revision_id" = r."id"
FROM "document_revisions" r
WHERE r."document_id" = d."id"
  AND r."project_id" = d."project_id"
  AND r."version" = d."version"
  AND d."current_revision_id" IS DISTINCT FROM r."id";
