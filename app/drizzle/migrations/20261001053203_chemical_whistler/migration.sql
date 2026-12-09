ALTER TABLE "slack_canvas_binding_state" DROP CONSTRAINT "slack_canvas_binding_state_task_prefix_check";--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP COLUMN "repaired_document_version";--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" DROP COLUMN "task_prefix_block_id";--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" DROP COLUMN "task_prefix_markdown";--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" DROP COLUMN "task_prefix_healed_at";