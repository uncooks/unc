CREATE TABLE "manager_refreshes" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"branch" text NOT NULL,
	"generation" bigint DEFAULT 0 NOT NULL,
	"reconciled_generation" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "manager_refreshes_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "manager_refreshes_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "manager_refreshes_generation_check" CHECK ("reconciled_generation" >= 0 AND "generation" >= "reconciled_generation")
);
--> statement-breakpoint
CREATE TABLE "pr_reconciles" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"repo_id" text NOT NULL,
	"pr_number" integer NOT NULL,
	"task_id" text,
	"generation" bigint DEFAULT 0 NOT NULL,
	"reconciled_generation" bigint DEFAULT 0 NOT NULL,
	"hint_closed_at" timestamp with time zone,
	"hint_transition_updated_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pr_reconciles_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "pr_reconciles_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "pr_reconciles_generation_check" CHECK ("reconciled_generation" >= 0 AND "generation" >= "reconciled_generation"),
	CONSTRAINT "pr_reconciles_number_check" CHECK ("pr_number" > 0)
);
--> statement-breakpoint
CREATE TABLE "project_hook_cleanups" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text,
	"provider" text NOT NULL,
	"repo_url" text NOT NULL,
	"hook_id" text NOT NULL,
	"completed_at" timestamp with time zone,
	"orphan_reported_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_hook_cleanups_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "project_hook_cleanups_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_hook_reconciles" (
	"project_id" text PRIMARY KEY,
	"demand_generation" bigint DEFAULT 0 NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_hook_reconciles_retry_check" CHECK ("retry_attempts" >= 0),
	CONSTRAINT "project_hook_reconciles_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "project_hook_reconciles_generation_check" CHECK ("demand_generation" >= 0)
);
--> statement-breakpoint
CREATE TABLE "project_webhook_events" (
	"project_id" text,
	"event_key" text,
	"delivery_id" text NOT NULL,
	"route" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_webhook_events_pkey" PRIMARY KEY("project_id","event_key")
);
--> statement-breakpoint
CREATE TABLE "webhook_effect_stages" (
	"effect_id" text PRIMARY KEY,
	"stage" text NOT NULL,
	"result" jsonb DEFAULT '{}' NOT NULL,
	"lease_token" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_reconcile_head" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "webhook_cutover_integration_id" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_payload" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_event" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_route" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_provider" text;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_repo_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_fence" jsonb;--> statement-breakpoint
CREATE INDEX "manager_refreshes_due_idx" ON "manager_refreshes" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "manager_refreshes_claim_idx" ON "manager_refreshes" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "manager_refreshes_target_uidx" ON "manager_refreshes" ("project_id","branch");--> statement-breakpoint
CREATE INDEX "pr_reconciles_due_idx" ON "pr_reconciles" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pr_reconciles_claim_idx" ON "pr_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "pr_reconciles_target_uidx" ON "pr_reconciles" ("project_id","repo_id","pr_number");--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_due_idx" ON "project_hook_cleanups" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_hook_cleanups_claim_idx" ON "project_hook_cleanups" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "project_hook_cleanups_target_uidx" ON "project_hook_cleanups" ("project_id","repo_url","hook_id");--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_due_idx" ON "project_hook_reconciles" ("due_at","project_id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_hook_reconciles_claim_idx" ON "project_hook_reconciles" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "manager_refreshes" ADD CONSTRAINT "manager_refreshes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pr_reconciles" ADD CONSTRAINT "pr_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "pr_reconciles" ADD CONSTRAINT "pr_reconciles_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_hook_cleanups" ADD CONSTRAINT "project_hook_cleanups_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "project_hook_reconciles" ADD CONSTRAINT "project_hook_reconciles_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_webhook_events" ADD CONSTRAINT "project_webhook_events_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "webhook_effect_stages" ADD CONSTRAINT "webhook_effect_stages_effect_id_task_effects_id_fkey" FOREIGN KEY ("effect_id") REFERENCES "task_effects"("id") ON DELETE CASCADE;