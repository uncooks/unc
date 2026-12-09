-- Merge integration_entities that share (provider_scope_id, entity_kind,
-- external_id), which happens when two installations of one Slack workspace
-- hold the same Canvas.
--
-- Canonical entity: the one a live binding references, else the most
-- available (available > unavailable > removed), else the newest by
-- created_at, then id. It takes the best availability of its group and its
-- removed_at is cleared when that availability is not `removed`.
--
-- Bindings that would share (project_id, provider_scope_id, canonical entity)
-- keep one non-removed survivor by state priority live > provisioning >
-- retiring > cleanup_unavailable, then newest updated_at, then id. The others
-- become `removed` with failure_code 'duplicate_entity_merge'. A retiring loser
-- keeps its receipts for audit. The survivor covers cleanup of the same Canvas.
-- Bindings and receipts are then pointed at the canonical entity. Each row
-- keeps its own frozen account_integration_id and project_integration_id.
-- document_bindings_live_entity_uidx holds at every step.
CREATE TEMP TABLE "merge_entity_rank" AS
SELECT
  e."id",
  e."provider_scope_id",
  e."entity_kind",
  e."external_id",
  e."created_at",
  CASE e."availability" WHEN 'available' THEN 0 WHEN 'unavailable' THEN 1 ELSE 2 END AS "availability_rank",
  EXISTS (
    SELECT 1 FROM "document_bindings" b
    WHERE b."integration_entity_id" = e."id" AND b."state" = 'live'
  ) AS "live_referenced"
FROM "integration_entities" e;
--> statement-breakpoint
CREATE TEMP TABLE "merge_entity" AS
SELECT
  r."id",
  first_value(r."id") OVER (
    PARTITION BY r."provider_scope_id", r."entity_kind", r."external_id"
    ORDER BY r."live_referenced" DESC, r."availability_rank", r."created_at" DESC, r."id" DESC
  ) AS "canonical_id",
  min(r."availability_rank") OVER (
    PARTITION BY r."provider_scope_id", r."entity_kind", r."external_id"
  ) AS "best_availability_rank",
  count(*) OVER (
    PARTITION BY r."provider_scope_id", r."entity_kind", r."external_id"
  ) AS "group_size"
FROM "merge_entity_rank" r;
--> statement-breakpoint
UPDATE "document_bindings" b
SET
  "state" = 'removed',
  "removed_at" = now(),
  "failure_code" = 'duplicate_entity_merge',
  "next_pull_at" = NULL,
  "pull_lease_token" = NULL,
  "pull_lease_expires_at" = NULL,
  "updated_at" = now()
FROM (
  SELECT
    b."id",
    row_number() OVER (
      PARTITION BY b."project_id", b."provider_scope_id", m."canonical_id"
      ORDER BY
        CASE b."state"
          WHEN 'live' THEN 0
          WHEN 'provisioning' THEN 1
          WHEN 'retiring' THEN 2
          WHEN 'cleanup_unavailable' THEN 3
          ELSE 4
        END,
        b."updated_at" DESC,
        b."id" DESC
    ) AS "position"
  FROM "document_bindings" b
  JOIN "merge_entity" m ON m."id" = b."integration_entity_id"
  WHERE b."state" <> 'removed'
) ranked
WHERE ranked."id" = b."id"
  AND ranked."position" > 1;
--> statement-breakpoint
-- A Canvas has one live binding across projects too, which
-- document_bindings_live_entity_uidx enforces after the remap.
UPDATE "document_bindings" b
SET
  "state" = 'removed',
  "removed_at" = now(),
  "failure_code" = 'duplicate_entity_merge',
  "next_pull_at" = NULL,
  "pull_lease_token" = NULL,
  "pull_lease_expires_at" = NULL,
  "updated_at" = now()
FROM (
  SELECT
    b."id",
    row_number() OVER (
      PARTITION BY m."canonical_id"
      ORDER BY b."updated_at" DESC, b."id" DESC
    ) AS "position"
  FROM "document_bindings" b
  JOIN "merge_entity" m ON m."id" = b."integration_entity_id"
  WHERE b."state" = 'live'
) ranked
WHERE ranked."id" = b."id"
  AND ranked."position" > 1;
--> statement-breakpoint
UPDATE "document_bindings" b
SET "integration_entity_id" = m."canonical_id"
FROM "merge_entity" m
WHERE m."id" = b."integration_entity_id"
  AND m."canonical_id" <> m."id";
--> statement-breakpoint
UPDATE "integration_action_receipts" r
SET "integration_entity_id" = m."canonical_id"
FROM "merge_entity" m
WHERE m."id" = r."integration_entity_id"
  AND m."canonical_id" <> m."id";
--> statement-breakpoint
UPDATE "integration_entities" e
SET
  "availability" = CASE m."best_availability_rank" WHEN 0 THEN 'available' WHEN 1 THEN 'unavailable' ELSE 'removed' END,
  "removed_at" = CASE WHEN m."best_availability_rank" = 2 THEN COALESCE(e."removed_at", now()) END,
  "updated_at" = now()
FROM "merge_entity" m
WHERE m."id" = e."id"
  AND m."canonical_id" = m."id"
  AND m."group_size" > 1
  AND e."availability" <> CASE m."best_availability_rank" WHEN 0 THEN 'available' WHEN 1 THEN 'unavailable' ELSE 'removed' END;
--> statement-breakpoint
DELETE FROM "integration_entities" e
USING "merge_entity" m
WHERE m."id" = e."id"
  AND m."canonical_id" <> m."id";
--> statement-breakpoint
DROP TABLE "merge_entity", "merge_entity_rank";
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "integration_entities"
    GROUP BY "provider_scope_id", "entity_kind", "external_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'provider_sync_merge: duplicate entity per provider scope remains';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "integration_entity_id" IS NOT NULL AND "state" <> 'removed'
    GROUP BY "project_id", "provider_scope_id", "integration_entity_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'provider_sync_merge: duplicate non-removed binding per project entity remains';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings" b
    JOIN "integration_entities" e ON e."id" = b."integration_entity_id"
    WHERE b."provider_scope_id" IS DISTINCT FROM e."provider_scope_id"
  ) THEN
    RAISE EXCEPTION 'provider_sync_merge: binding scope differs from its entity scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "integration_action_receipts" r
    JOIN "integration_entities" e ON e."id" = r."integration_entity_id"
    WHERE r."provider_scope_id" IS DISTINCT FROM e."provider_scope_id"
  ) THEN
    RAISE EXCEPTION 'provider_sync_merge: receipt scope differs from its entity scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings" b
    WHERE b."integration_entity_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "integration_entities" e WHERE e."id" = b."integration_entity_id")
  ) OR EXISTS (
    SELECT 1 FROM "integration_action_receipts" r
    WHERE r."integration_entity_id" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM "integration_entities" e WHERE e."id" = r."integration_entity_id")
  ) THEN
    RAISE EXCEPTION 'provider_sync_merge: binding or receipt references a missing entity';
  END IF;
END $$;
