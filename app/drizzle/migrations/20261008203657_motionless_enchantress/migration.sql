CREATE TABLE "scheduler_wakeups" (
	"runtime_id" text PRIMARY KEY,
	"seq" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claimed_seq" bigint,
	"claimed_connection_id" text,
	"claimed_connection_seq" bigint,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"waiting_runtime_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "safety_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "worktree_sweep_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "claim_token" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "claim_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "runtimes_safety_check_due_idx" ON "runtimes" ("safety_check_at") WHERE "safety_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "runtimes_safety_claim_until_idx" ON "runtimes" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_wakeups_due_idx" ON "scheduler_wakeups" ("due_at") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "scheduler_wakeups_lease_until_idx" ON "scheduler_wakeups" ("lease_until") WHERE "lease_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "scheduler_wakeups" ADD CONSTRAINT "scheduler_wakeups_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;