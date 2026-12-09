ALTER TABLE "result_items" ADD COLUMN "base_document_revision_id" text;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "first_consumed_revision_id" text;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_base_document_revision_fkey" FOREIGN KEY ("base_document_revision_id") REFERENCES "document_revisions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_first_consumed_revision_fkey" FOREIGN KEY ("document_id","first_consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_auxiliary_shape_check", ADD CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" IN ('document_revision', 'document_proposal', 'provider_observation')
          OR ("document_id" IS NULL AND "document_revision_id" IS NULL
            AND "document_proposal_id" IS NULL AND "provider_observation_id" IS NULL))
        AND ("registered_type" = 'document_revision' OR "document_revision_id" IS NULL)
        AND ("registered_type" = 'document_revision' OR "base_document_revision_id" IS NULL)
        AND ("registered_type" = 'document_proposal' OR "document_proposal_id" IS NULL)
        AND ("registered_type" = 'provider_observation' OR "provider_observation_id" IS NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL));