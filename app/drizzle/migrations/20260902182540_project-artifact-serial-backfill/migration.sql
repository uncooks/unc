UPDATE "artifacts"
SET "legacy_task_seq" = "seq"
WHERE "seq" IS NOT NULL
  AND "legacy_task_seq" IS NULL;
--> statement-breakpoint
UPDATE "artifacts"
SET "project_id" = "tasks"."project_id"
FROM "tasks"
WHERE "artifacts"."task_id" = "tasks"."id"
  AND "artifacts"."project_id" IS NULL;
--> statement-breakpoint
UPDATE "artifacts"
SET "seq" = NULL
WHERE "project_id" IS NOT NULL;
--> statement-breakpoint
WITH ranked AS (
  SELECT
    "id",
    row_number() OVER (
      PARTITION BY "project_id"
      ORDER BY "created_at", "id"
    )::integer AS "project_seq"
  FROM "artifacts"
  WHERE "project_id" IS NOT NULL
)
UPDATE "artifacts"
SET "seq" = ranked."project_seq"
FROM ranked
WHERE "artifacts"."id" = ranked."id";
--> statement-breakpoint
INSERT INTO "project_artifact_serials" ("project_id", "value")
SELECT "projects"."id", coalesce(max("artifacts"."seq"), 0)::integer
FROM "projects"
LEFT JOIN "artifacts" ON "artifacts"."project_id" = "projects"."id"
GROUP BY "projects"."id"
ON CONFLICT ("project_id") DO UPDATE
SET "value" = excluded."value";
