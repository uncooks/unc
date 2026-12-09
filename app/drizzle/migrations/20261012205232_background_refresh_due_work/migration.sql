CREATE TABLE "memory_graph_work" (
	"project_id" text PRIMARY KEY,
	"dirty_since" timestamp with time zone,
	"written_at" timestamp with time zone,
	"revision" bigint NOT NULL,
	"available_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_claim_token" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "ci_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_next_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_claim_token" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "mergeability_check_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_claim_token" text;--> statement-breakpoint
ALTER TABLE "provider_event_receipts" ADD COLUMN "repair_claim_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "artifacts_ci_due_idx" ON "artifacts" ("ci_next_check_at","id") WHERE "ci_next_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_ci_claim_idx" ON "artifacts" ("ci_claim_until") WHERE "ci_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_mergeability_due_idx" ON "artifacts" ("mergeability_next_check_at","id") WHERE "mergeability_next_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "artifacts_mergeability_claim_idx" ON "artifacts" ("mergeability_claim_until") WHERE "mergeability_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "memory_graph_work_due_idx" ON "memory_graph_work" ("available_at","project_id") WHERE "available_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "memory_graph_work_claim_idx" ON "memory_graph_work" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_repair_due_idx" ON "provider_event_receipts" ("repair_due_at","id") WHERE "repair_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "provider_event_receipts_repair_claim_idx" ON "provider_event_receipts" ("repair_claim_until") WHERE "repair_claim_until" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_graph_work" ADD CONSTRAINT "memory_graph_work_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;