CREATE TABLE "slack_result_cards" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"frozen_task_ref_id" text NOT NULL,
	"provider_reply_coordinates" jsonb NOT NULL,
	"lifecycle_revision" integer NOT NULL,
	"binding_revision" integer NOT NULL,
	"access_revision" integer NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"message_ts" text,
	"desired_revision" integer DEFAULT 1 NOT NULL,
	"sent_revision" integer DEFAULT 0 NOT NULL,
	"delete_requested_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"pending_op" text,
	"provider_receipt" jsonb,
	"reservation_at" timestamp with time zone,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failure_code" text,
	"sanitized_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_result_cards_destination_uidx" UNIQUE("attempt_id","project_integration_id","frozen_task_ref_id","provider_reply_coordinates"),
	CONSTRAINT "slack_result_cards_state_check" CHECK ("state" IN ('pending', 'posted', 'failed', 'deleted')),
	CONSTRAINT "slack_result_cards_pending_op_check" CHECK ("pending_op" IS NULL OR "pending_op" IN ('post', 'update', 'delete')),
	CONSTRAINT "slack_result_cards_revision_check" CHECK ("desired_revision" >= 1 AND "sent_revision" >= 0 AND "sent_revision" <= "desired_revision"),
	CONSTRAINT "slack_result_cards_attempts_check" CHECK ("attempts" >= 0),
	CONSTRAINT "slack_result_cards_lease_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
	CONSTRAINT "slack_result_cards_posted_check" CHECK ("state" <> 'posted' OR "message_ts" IS NOT NULL),
	CONSTRAINT "slack_result_cards_deleted_check" CHECK (("state" = 'deleted') = ("deleted_at" IS NOT NULL)),
	CONSTRAINT "slack_result_cards_receipt_check" CHECK ("provider_receipt" IS NULL OR "pending_op" IS NOT NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "slack_result_cards_message_uidx" ON "slack_result_cards" ("account_integration_id","message_ts","provider_reply_coordinates") WHERE "message_ts" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "slack_result_cards_due_idx" ON "slack_result_cards" ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "slack_result_cards_attempt_idx" ON "slack_result_cards" ("attempt_id");--> statement-breakpoint
CREATE INDEX "slack_result_cards_project_idx" ON "slack_result_cards" ("project_id");--> statement-breakpoint
ALTER TABLE "slack_result_cards" ADD CONSTRAINT "slack_result_cards_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "slack_result_cards" ADD CONSTRAINT "slack_result_cards_project_integration_fkey" FOREIGN KEY ("project_id","project_integration_id") REFERENCES "project_integrations"("project_id","id") ON DELETE RESTRICT;