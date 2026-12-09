CREATE TABLE "task_input_repair_dispositions" (
	"pending_input_id" text PRIMARY KEY,
	"task_id" text NOT NULL,
	"event_id" text,
	"receipt_id" text,
	"notification_id" text,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_input_repair_dispositions_reason_check" CHECK ("reason" IN ('receipt_intent_mismatch', 'unauthorized_source', 'malformed_candidate', 'cancelled'))
);
--> statement-breakpoint
CREATE INDEX "task_input_repair_dispositions_task_created_idx" ON "task_input_repair_dispositions" ("task_id","created_at");--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" ADD CONSTRAINT "task_input_repair_dispositions_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" ADD CONSTRAINT "task_input_repair_dispositions_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" ADD CONSTRAINT "task_input_repair_dispositions_96iimHUj6EOf_fkey" FOREIGN KEY ("receipt_id") REFERENCES "task_input_receipts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_input_receipts" DROP CONSTRAINT "task_input_receipts_source_kind_check", ADD CONSTRAINT "task_input_receipts_source_kind_check" CHECK ("source_kind" IN ('composer', 'git_webhook_comment', 'provider_conversation', 'conversation_member'));