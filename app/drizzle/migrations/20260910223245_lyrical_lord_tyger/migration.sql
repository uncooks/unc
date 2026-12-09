ALTER TABLE "evidence_grants" DROP CONSTRAINT "evidence_grants_snapshot_fkey";--> statement-breakpoint
ALTER TABLE "validation_finding_evidence" DROP CONSTRAINT "validation_finding_evidence_My0FI09QldL2_fkey";--> statement-breakpoint
DROP TABLE "evidence_grants";--> statement-breakpoint
DROP TABLE "evidence_snapshot_reservations";--> statement-breakpoint
DROP TABLE "evidence_snapshots";--> statement-breakpoint
DROP TABLE "validation_finding_evidence";--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_exactly_one_source_check", ADD CONSTRAINT "result_items_exactly_one_source_check" CHECK (("snapshot_source_task_id" IS NOT NULL)::int
        + ("document_revision_id" IS NOT NULL)::int
        + ("provider_observation_id" IS NOT NULL)::int
        + ("artifact_id" IS NOT NULL)::int
        + ("direct_task_id" IS NOT NULL)::int
        + ("accepted_result_id" IS NOT NULL)::int
        + ("action_receipt_id" IS NOT NULL)::int = 1);--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_shape_check", ADD CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision' AND "document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
        OR ("registered_type" = 'provider_observation' AND "provider_observation_id" IS NOT NULL)
        OR ("registered_type" = 'artifact' AND "artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_auxiliary_shape_check", ADD CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" = 'document_revision') = ("document_id" IS NOT NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" DROP COLUMN "evidence_refs";--> statement-breakpoint
ALTER TABLE "goal_validation_requests" DROP COLUMN "selected_evidence_refs";--> statement-breakpoint
ALTER TABLE "result_items" DROP COLUMN "evidence_snapshot_id";--> statement-breakpoint
