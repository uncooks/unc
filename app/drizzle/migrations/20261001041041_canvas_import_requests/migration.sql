CREATE TABLE "canvas_import_requests" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"project_id" text NOT NULL,
	"host_task_id" text NOT NULL,
	"account_integration_id" text NOT NULL,
	"project_integration_id" text NOT NULL,
	"external_workspace_id" text NOT NULL,
	"canvas_id" text NOT NULL,
	"requested_by_user_id" text NOT NULL,
	"requester_external_user_id" text NOT NULL,
	"source_ref_id" text,
	"channel_id" text NOT NULL,
	"message_ts" text NOT NULL,
	"thread_ts" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"outcome" text,
	"failure_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"document_id" text,
	"binding_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canvas_import_requests_state_check" CHECK ("state" IN ('pending', 'done', 'failed')),
	CONSTRAINT "canvas_import_requests_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('imported', 'attached')),
	CONSTRAINT "canvas_import_requests_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "canvas_import_requests_task_canvas_uidx" ON "canvas_import_requests" ("host_task_id","canvas_id");--> statement-breakpoint
CREATE INDEX "canvas_import_requests_due_idx" ON "canvas_import_requests" ("state","next_attempt_at");--> statement-breakpoint
CREATE INDEX "canvas_import_requests_project_idx" ON "canvas_import_requests" ("project_id");