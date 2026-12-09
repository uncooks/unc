CREATE TABLE "canvas_sync_requests" (
	"id" bigserial PRIMARY KEY,
	"document_id" text NOT NULL,
	"project_id" text NOT NULL,
	"host_task_id" text,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "canvas_sync_requests_reason_check" CHECK ("reason" IS NULL OR "reason" = 'mention')
);
--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_document_idx" ON "canvas_sync_requests" ("document_id","id");--> statement-breakpoint
CREATE INDEX "canvas_sync_requests_project_idx" ON "canvas_sync_requests" ("project_id");