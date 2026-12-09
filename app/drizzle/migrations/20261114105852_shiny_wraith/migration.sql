CREATE TABLE "scheduler_service_wakeups" (
	"runtime_id" text PRIMARY KEY,
	"retry_not_before" timestamp with time zone,
	"retry_last_error" text,
	"seq" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claimed_seq" bigint,
	"claimed_connection_id" text,
	"claimed_connection_seq" bigint,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX "scheduler_service_wakeups_due_idx" ON "scheduler_service_wakeups" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_service_wakeups_lease_until_idx" ON "scheduler_service_wakeups" ("lease_until") WHERE "lease_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduler_service_wakeups" ADD CONSTRAINT "scheduler_service_wakeups_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;