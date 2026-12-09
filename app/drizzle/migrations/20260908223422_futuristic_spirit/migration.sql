ALTER TABLE "task_input_receipts" DROP CONSTRAINT "task_input_receipts_pending_input_uidx";--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" DROP CONSTRAINT "task_input_repair_dispositions_pkey";--> statement-breakpoint
CREATE INDEX "task_input_receipts_pending_input_idx" ON "task_input_receipts" ("pending_input_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_input_repair_dispositions_unowned_pending_uidx" ON "task_input_repair_dispositions" ("pending_input_id") WHERE "receipt_id" IS NULL;--> statement-breakpoint
ALTER TABLE "task_input_receipts" DROP CONSTRAINT "task_input_receipts_I63ZOUWbfgQp_fkey", ADD CONSTRAINT "task_input_receipts_I63ZOUWbfgQp_fkey" FOREIGN KEY ("pending_input_id") REFERENCES "pending_agent_inputs"("id") ON DELETE RESTRICT;