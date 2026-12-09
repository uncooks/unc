CREATE TYPE "task_participant_role" AS ENUM('owner', 'participant');--> statement-breakpoint
CREATE TABLE "task_participants" (
	"task_id" text,
	"user_id" text,
	"role" "task_participant_role" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_participants_pkey" PRIMARY KEY("task_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "task_participants_user_idx" ON "task_participants" ("user_id");--> statement-breakpoint
ALTER TABLE "task_participants" ADD CONSTRAINT "task_participants_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_participants" ADD CONSTRAINT "task_participants_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;