CREATE TABLE "user_task_up_next" (
	"user_id" text,
	"project_id" text NOT NULL,
	"task_id" text,
	"position" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_task_up_next_pkey" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
CREATE INDEX "user_task_up_next_scope_idx" ON "user_task_up_next" ("user_id","project_id","position");--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_up_next" ADD CONSTRAINT "user_task_up_next_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;