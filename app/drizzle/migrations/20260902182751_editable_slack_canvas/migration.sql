CREATE TABLE "integration_action_receipt_steps" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"receipt_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"logical_region_kind" text NOT NULL,
	"logical_region_id" text NOT NULL,
	"logical_intent_hash" char(64) NOT NULL,
	"state" text DEFAULT 'ready' NOT NULL,
	"provider_target_id" text,
	"provider_payload" jsonb,
	"provider_payload_hash" char(64),
	"read_back_observation_id" text,
	"dispatched_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_action_receipt_steps_sequence_uidx" UNIQUE("receipt_id","sequence"),
	CONSTRAINT "integration_action_receipt_steps_state_check" CHECK ("state" IN ('ready', 'dispatch_unknown', 'confirmed', 'superseded')),
	CONSTRAINT "integration_action_receipt_steps_sequence_check" CHECK ("sequence" > 0),
	CONSTRAINT "integration_action_receipt_steps_dispatch_check" CHECK (("state" = 'ready' AND "provider_target_id" IS NULL AND "provider_payload" IS NULL AND "provider_payload_hash" IS NULL AND "dispatched_at" IS NULL)
        OR ("state" = 'superseded')
        OR ("state" IN ('dispatch_unknown', 'confirmed') AND "provider_payload" IS NOT NULL AND "provider_payload_hash" IS NOT NULL AND "dispatched_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "project_binding_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "document_binding_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "next_pull_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "pull_lease_token" text;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "pull_lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "last_pull_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "pull_failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "document_observations" ADD COLUMN "provider_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "actor_kind" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "authorizing_agent_id" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "task_cycle" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "agent_execution_generation" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "project_binding_revision" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "document_binding_revision" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "canvas_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "base_document_revision_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "base_observation_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "merge_plan_hash" char(64);--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ALTER COLUMN "authorizing_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "document_bindings_pull_due_idx" ON "document_bindings" ("next_pull_at","id") WHERE "state" IN ('provisioning', 'live') AND "next_pull_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_bindings_pull_lease_idx" ON "document_bindings" ("pull_lease_expires_at","id") WHERE "pull_lease_token" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_action_receipt_steps_state_idx" ON "integration_action_receipt_steps" ("state","receipt_id");--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_receipt_fkey" FOREIGN KEY ("project_id","receipt_id") REFERENCES "integration_action_receipts"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "integration_action_receipt_steps" ADD CONSTRAINT "integration_action_receipt_steps_observation_fkey" FOREIGN KEY ("project_id","read_back_observation_id") REFERENCES "document_observations"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_authorizing_agent_id_agents_id_fkey" FOREIGN KEY ("authorizing_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_project_binding_revision_check" CHECK ("project_binding_revision" >= 0);--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_document_binding_revision_check" CHECK ("document_binding_revision" >= 0);--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_pull_lease_check" CHECK (("pull_lease_token" IS NULL) = ("pull_lease_expires_at" IS NULL));--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_pull_failures_check" CHECK ("pull_failure_count" >= 0);--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_actor_check" CHECK (("actor_kind" = 'user' AND "authorizing_user_id" IS NOT NULL AND "authorizing_agent_id" IS NULL AND "task_cycle" IS NULL AND "agent_execution_generation" IS NULL)
        OR ("actor_kind" = 'agent' AND "authorizing_user_id" IS NULL AND "authorizing_agent_id" IS NOT NULL AND "task_id" IS NOT NULL AND "task_cycle" > 0 AND "agent_execution_generation" >= 0));--> statement-breakpoint
ALTER TABLE "document_bindings" DROP CONSTRAINT "document_bindings_state_check", ADD CONSTRAINT "document_bindings_state_check" CHECK ("state" IN ('provisioning', 'live', 'removed'));