CREATE TABLE "task_child_admissions" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"parent_task_id" text,
	"child_task_id" text,
	"source_project_id" text,
	"target_project_id" text,
	"parent_task_identity" text NOT NULL,
	"child_task_identity" text NOT NULL,
	"source_project_identity" text NOT NULL,
	"target_project_identity" text NOT NULL,
	"child_number" integer NOT NULL,
	"target_label_history" jsonb NOT NULL,
	"tombstone_state" text GENERATED ALWAYS AS (CASE WHEN source_project_id IS NULL OR parent_task_id IS NULL THEN 'source_deleted' WHEN target_project_id IS NULL OR child_task_id IS NULL THEN 'target_deleted' ELSE NULL END) STORED,
	"principal_user_id" text NOT NULL,
	"admission_source" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "start_point_request_sha" text;--> statement-breakpoint
ALTER TABLE "todos" ADD COLUMN "child_admission_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "task_child_admissions_child_uidx" ON "task_child_admissions" ("child_task_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_parent_idx" ON "task_child_admissions" ("parent_task_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_link_idx" ON "task_child_admissions" ("source_project_identity","target_project_identity");--> statement-breakpoint
CREATE INDEX "task_child_admissions_principal_idx" ON "task_child_admissions" ("account_id","principal_user_id");--> statement-breakpoint
CREATE INDEX "task_child_admissions_parent_task_idx" ON "task_child_admissions" ("parent_task_id");--> statement-breakpoint
CREATE INDEX "task_child_admissions_child_task_idx" ON "task_child_admissions" ("child_task_id");--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_parent_task_id_tasks_id_fkey" FOREIGN KEY ("parent_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_child_task_id_tasks_id_fkey" FOREIGN KEY ("child_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_source_project_id_projects_id_fkey" FOREIGN KEY ("source_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_child_admissions" ADD CONSTRAINT "task_child_admissions_target_project_id_projects_id_fkey" FOREIGN KEY ("target_project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_child_admission_id_task_child_admissions_id_fkey" FOREIGN KEY ("child_admission_id") REFERENCES "task_child_admissions"("id");