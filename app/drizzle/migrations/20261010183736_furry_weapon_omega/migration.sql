CREATE TABLE "task_labels" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_labels_project_name_uidx" UNIQUE("project_id","name")
);
--> statement-breakpoint
CREATE TABLE "user_task_label_collapsed" (
	"user_id" text,
	"label_id" text,
	CONSTRAINT "user_task_label_collapsed_pkey" PRIMARY KEY("user_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "user_task_seen" (
	"user_id" text,
	"task_id" text,
	"seen_seq" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_task_seen_pkey" PRIMARY KEY("user_id","task_id")
);
--> statement-breakpoint
DROP INDEX "user_task_up_next_scope_idx";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "text_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "label_id" text;--> statement-breakpoint
ALTER TABLE "user_task_up_next" DROP COLUMN "position";--> statement-breakpoint
CREATE INDEX "task_labels_project_position_idx" ON "task_labels" ("project_id","position");--> statement-breakpoint
CREATE INDEX "tasks_label_idx" ON "tasks" ("label_id");--> statement-breakpoint
CREATE INDEX "user_task_up_next_user_project_idx" ON "user_task_up_next" ("user_id","project_id");--> statement-breakpoint
ALTER TABLE "task_labels" ADD CONSTRAINT "task_labels_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_label_id_task_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "task_labels"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "user_task_label_collapsed" ADD CONSTRAINT "user_task_label_collapsed_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_label_collapsed" ADD CONSTRAINT "user_task_label_collapsed_label_id_task_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "task_labels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_seen" ADD CONSTRAINT "user_task_seen_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_task_seen" ADD CONSTRAINT "user_task_seen_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;