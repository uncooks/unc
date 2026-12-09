CREATE TABLE "runtime_state_stream_cursors" (
	"runtime_id" text PRIMARY KEY,
	"epoch" text,
	"sequence" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_retry_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_retry_first_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_retry_not_before" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_retry_gave_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_retry_last_error" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "quiescence_claim_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "tasks_quiescence_due_at_idx" ON "tasks" ("quiescence_due_at","id") WHERE "quiescence_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_quiescence_claim_idx" ON "tasks" ("quiescence_claim_until") WHERE "quiescence_claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "runtime_state_stream_cursors" ADD CONSTRAINT "runtime_state_stream_cursors_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;