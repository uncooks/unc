LOCK TABLE "integration_action_receipts", "project_integrations", "document_bindings", "integration_entities", "documents" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
DO $canvas_receipt_lineage$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "integration_action_receipts" AS "receipt"
    WHERE (
      SELECT count(*)
      FROM "project_integrations" AS "project_binding"
      WHERE "project_binding"."id" = "receipt"."project_integration_id"
        AND "project_binding"."account_id" = "receipt"."account_id"
        AND "project_binding"."project_id" = "receipt"."project_id"
        AND "project_binding"."account_integration_id" = "receipt"."account_integration_id"
    ) <> 1
  ) THEN
    RAISE EXCEPTION 'editable Canvas receipt has invalid project binding lineage';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "integration_action_receipts" AS "receipt"
    WHERE ("receipt"."document_binding_id" IS NULL) <> ("receipt"."integration_entity_id" IS NULL)
       OR (
         "receipt"."document_binding_id" IS NOT NULL
         AND (
           SELECT count(*)
           FROM "document_bindings" AS "document_binding"
           INNER JOIN "project_integrations" AS "project_binding"
             ON "project_binding"."id" = "document_binding"."project_integration_id"
            AND "project_binding"."account_id" = "document_binding"."account_id"
            AND "project_binding"."project_id" = "document_binding"."project_id"
            AND "project_binding"."account_integration_id" = "document_binding"."account_integration_id"
           INNER JOIN "integration_entities" AS "entity"
             ON "entity"."id" = "document_binding"."integration_entity_id"
            AND "entity"."account_id" = "document_binding"."account_id"
            AND "entity"."account_integration_id" = "document_binding"."account_integration_id"
           INNER JOIN "documents" AS "document"
             ON "document"."id" = "document_binding"."document_id"
            AND "document"."project_id" = "document_binding"."project_id"
           WHERE "document_binding"."id" = "receipt"."document_binding_id"
             AND "document_binding"."account_id" = "receipt"."account_id"
             AND "document_binding"."project_id" = "receipt"."project_id"
             AND "document_binding"."account_integration_id" = "receipt"."account_integration_id"
             AND "document_binding"."project_integration_id" = "receipt"."project_integration_id"
             AND "document_binding"."integration_entity_id" = "receipt"."integration_entity_id"
         ) <> 1
       )
  ) THEN
    RAISE EXCEPTION 'editable Canvas receipt has invalid document binding lineage';
  END IF;
END
$canvas_receipt_lineage$;
--> statement-breakpoint
UPDATE "document_bindings" AS "document_binding"
SET
  "project_binding_revision" = "project_binding"."binding_revision",
  "document_binding_revision" = "document_binding"."binding_revision"
FROM "project_integrations" AS "project_binding"
WHERE "project_binding"."id" = "document_binding"."project_integration_id"
  AND "project_binding"."project_id" = "document_binding"."project_id";
--> statement-breakpoint
UPDATE "integration_action_receipts" AS "receipt"
SET "project_binding_revision" = "project_binding"."binding_revision"
FROM "project_integrations" AS "project_binding"
WHERE "project_binding"."id" = "receipt"."project_integration_id"
  AND "project_binding"."project_id" = "receipt"."project_id";
--> statement-breakpoint
UPDATE "integration_action_receipts" AS "receipt"
SET "document_binding_revision" = "document_binding"."binding_revision"
FROM "document_bindings" AS "document_binding"
WHERE "document_binding"."id" = "receipt"."document_binding_id"
  AND "document_binding"."project_id" = "receipt"."project_id";
