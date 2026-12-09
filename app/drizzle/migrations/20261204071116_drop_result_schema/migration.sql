ALTER TABLE "result_attempts" DROP CONSTRAINT "result_attempts_structured_schema_check";--> statement-breakpoint
ALTER TABLE "result_attempts" DROP COLUMN "structured_result";--> statement-breakpoint
ALTER TABLE "result_attempts" DROP COLUMN "api_schema_hash";--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "schema";