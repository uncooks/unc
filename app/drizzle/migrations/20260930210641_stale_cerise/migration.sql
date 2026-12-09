ALTER TABLE "integration_action_receipts" ADD COLUMN "repaired_document_version" integer;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD COLUMN "task_prefix_block_id" text;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD COLUMN "task_prefix_markdown" text;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD COLUMN "task_prefix_healed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD CONSTRAINT "slack_canvas_binding_state_task_prefix_check" CHECK (("task_prefix_block_id" IS NULL AND "task_prefix_markdown" IS NULL)
        OR (length("task_prefix_block_id") > 0 AND "task_prefix_markdown" IS NOT NULL));