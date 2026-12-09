ALTER TABLE "task_document_attachments" ALTER COLUMN "account_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ALTER COLUMN "task_project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_task_project_pair_check" CHECK (("task_id" IS NULL) = ("acting_task_project_id" IS NULL));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_shape_check", ADD CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision'
          AND (("document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_revision_id" IS NULL)))
        OR ("registered_type" = 'document_proposal'
          AND (("document_id" IS NOT NULL AND "document_proposal_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_proposal_id" IS NULL)))
        OR ("registered_type" = 'provider_observation'
          AND (("document_id" IS NOT NULL AND "provider_observation_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "provider_observation_id" IS NULL)))
        OR ("registered_type" = 'artifact' AND "artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL));