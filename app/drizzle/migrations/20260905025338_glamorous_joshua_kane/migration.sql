CREATE TABLE "queue_mutation_receipts" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"command_id" text NOT NULL,
	"mutation_kind" text NOT NULL,
	"request_hash" char(64) NOT NULL,
	"queue_id" text,
	"task_id" text,
	"response" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "queue_mutation_receipts_project_command_uidx" UNIQUE("project_id","command_id"),
	CONSTRAINT "queue_mutation_receipts_kind_check" CHECK ("mutation_kind" IN ('enqueue', 'dequeue', 'reorder', 'delete')),
	CONSTRAINT "queue_mutation_receipts_task_shape_check" CHECK (("mutation_kind" IN ('enqueue', 'dequeue')) = ("task_id" IS NOT NULL)),
	CONSTRAINT "queue_mutation_receipts_queue_shape_check" CHECK ("mutation_kind" = 'dequeue' OR "queue_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX "queue_mutation_receipts_task_idx" ON "queue_mutation_receipts" ("project_id","task_id");--> statement-breakpoint
CREATE INDEX "queue_mutation_receipts_queue_idx" ON "queue_mutation_receipts" ("project_id","queue_id");--> statement-breakpoint
ALTER TABLE "queue_mutation_receipts" ADD CONSTRAINT "queue_mutation_receipts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;