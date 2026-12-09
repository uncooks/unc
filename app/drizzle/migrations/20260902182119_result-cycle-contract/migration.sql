ALTER TABLE "result_attempts" DROP CONSTRAINT "result_attempts_task_command_uidx";--> statement-breakpoint
ALTER TABLE "result_command_receipts" DROP CONSTRAINT "result_command_receipts_task_command_uidx";--> statement-breakpoint
ALTER TABLE "result_attempts" ALTER COLUMN "cycle" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "result_command_receipts" ALTER COLUMN "cycle" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_project_task_result_cycle_id_uidx" UNIQUE("project_id","task_id","result_id","cycle","id");--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_task_cycle_command_uidx" UNIQUE("task_id","cycle","command_id");--> statement-breakpoint
ALTER TABLE "result_command_receipts" ADD CONSTRAINT "result_command_receipts_task_cycle_command_uidx" UNIQUE("task_id","cycle","command_id");--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_project_task_id_cycle_uidx" UNIQUE("project_id","task_id","id","cycle");--> statement-breakpoint
ALTER TABLE "result_attempts" DROP CONSTRAINT "result_attempts_project_task_result_fkey", ADD CONSTRAINT "result_attempts_project_task_result_fkey" FOREIGN KEY ("project_id","task_id","result_id","cycle") REFERENCES "task_results"("project_id","task_id","id","cycle") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_command_receipts" DROP CONSTRAINT "result_command_receipts_result_fkey", ADD CONSTRAINT "result_command_receipts_result_fkey" FOREIGN KEY ("project_id","task_id","result_id","cycle") REFERENCES "task_results"("project_id","task_id","id","cycle") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_command_receipts" DROP CONSTRAINT "result_command_receipts_attempt_fkey", ADD CONSTRAINT "result_command_receipts_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","cycle","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","cycle","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_current_attempt_fkey", ADD CONSTRAINT "task_results_current_attempt_fkey" FOREIGN KEY ("project_id","task_id","id","cycle","current_attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","cycle","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD CONSTRAINT "result_attempts_cycle_check" CHECK ("cycle" >= 1);--> statement-breakpoint
ALTER TABLE "result_command_receipts" ADD CONSTRAINT "result_command_receipts_cycle_check" CHECK ("cycle" >= 1);