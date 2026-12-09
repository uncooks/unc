DROP INDEX "tasks_manager_per_user_uidx";--> statement-breakpoint
ALTER TABLE "workflows" ADD COLUMN "is_manager_workflow" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_pat_host_per_user_uidx" ON "tasks" ("project_id","created_by") WHERE kind = 'manager' AND "workflow_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_manager_active_uidx" ON "workflows" ("project_id") WHERE "is_manager_workflow" AND "deleted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "workflows" DROP CONSTRAINT "workflows_goal_collab_exclusive", ADD CONSTRAINT "workflows_goal_collab_exclusive" CHECK ((CAST("is_goal_workflow" AS integer) + CAST("is_collab_workflow" AS integer) + CAST("is_manager_workflow" AS integer)) <= 1);