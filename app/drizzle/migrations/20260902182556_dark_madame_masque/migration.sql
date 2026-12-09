ALTER TABLE "evidence_grants" ADD COLUMN "grantee_execution_generation" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD COLUMN "attempt_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD COLUMN "cycle" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "result_items" ADD COLUMN "evidence_snapshot_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_grants_validation_generation_uidx" ON "evidence_grants" ("snapshot_id","validation_id","grantee_task_id","grantee_agent_id","grantee_execution_generation") WHERE "validation_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_grants_repair_generation_uidx" ON "evidence_grants" ("snapshot_id","review_id","grantee_task_id","grantee_agent_id","grantee_execution_generation") WHERE "review_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_exactly_one_source_check", ADD CONSTRAINT "result_items_exactly_one_source_check" CHECK (("snapshot_source_task_id" IS NOT NULL)::int
        + ("document_revision_id" IS NOT NULL)::int
        + ("provider_observation_id" IS NOT NULL)::int
        + ("artifact_id" IS NOT NULL)::int
        + ("evidence_snapshot_id" IS NOT NULL)::int
        + ("direct_task_id" IS NOT NULL)::int
        + ("accepted_result_id" IS NOT NULL)::int
        + ("action_receipt_id" IS NOT NULL)::int = 1);--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_shape_check", ADD CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision' AND "document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
        OR ("registered_type" = 'provider_observation' AND "provider_observation_id" IS NOT NULL)
        OR ("registered_type" = 'artifact' AND (
          ("artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL AND "evidence_snapshot_id" IS NULL)
          OR ("artifact_task_id" IS NULL AND "artifact_id" IS NULL AND "evidence_snapshot_id" IS NOT NULL)
        ))
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_auxiliary_shape_check", ADD CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" = 'document_revision') = ("document_id" IS NOT NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL OR "evidence_snapshot_id" IS NOT NULL));