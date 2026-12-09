CREATE TABLE "integration_delivery_failures" (
	"outbox_id" uuid PRIMARY KEY,
	"task_id" text NOT NULL,
	"task_cycle" integer,
	"class" text NOT NULL,
	"error_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "integration_provider_health" (
	"account_id" text,
	"provider" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"episode_started_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	CONSTRAINT "integration_provider_health_pkey" PRIMARY KEY("account_id","provider"),
	CONSTRAINT "integration_provider_health_failures_check" CHECK ("consecutive_failures" >= 0)
);
--> statement-breakpoint
ALTER TABLE "integration_outbox" ADD COLUMN "task_cycle" integer;--> statement-breakpoint
CREATE INDEX "integration_delivery_failures_pending_idx" ON "integration_delivery_failures" ("created_at") WHERE "processed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "integration_delivery_failures" ADD CONSTRAINT "integration_delivery_failures_cMonANsVbPNo_fkey" FOREIGN KEY ("outbox_id") REFERENCES "integration_outbox"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_delivery_failures" ADD CONSTRAINT "integration_delivery_failures_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_provider_health" ADD CONSTRAINT "integration_provider_health_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;