ALTER TABLE "finding_decisions" ADD COLUMN "command_scope_task_id" text;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD COLUMN "command_id" text;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD COLUMN "command_request_hash" char(64);--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "dormant_wake_event_id" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "source_child_task_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creation_command_scope" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creation_command_scope_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creation_command_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "creation_request_hash" char(64);--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "completion_command_scope_task_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "completion_command_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "completion_request_hash" char(64);--> statement-breakpoint
CREATE UNIQUE INDEX "finding_decisions_command_uidx" ON "finding_decisions" ("command_scope_task_id","command_id") WHERE "command_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_dormant_wake_idx" ON "pending_agent_inputs" ("task_id","dormant_wake_event_id") WHERE "dispatch_claimed_at" IS NULL AND "dormant_wake_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "pending_agent_inputs_source_child_task_id_idx" ON "pending_agent_inputs" ("source_child_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_creation_command_uidx" ON "tasks" ("creation_command_scope","creation_command_scope_id","creation_command_id") WHERE "creation_command_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "validations_completion_command_uidx" ON "validations" ("completion_command_scope_task_id","completion_command_id") WHERE "completion_command_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_source_child_task_id_tasks_id_fkey" FOREIGN KEY ("source_child_task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_dormant_wake_event_fkey" FOREIGN KEY ("task_id","dormant_wake_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_command_shape_check" CHECK (num_nonnulls("command_scope_task_id", "command_id", "command_request_hash") IN (0, 3));--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD CONSTRAINT "pending_agent_inputs_goal_child_shape_check" CHECK (("kind" = 'goal_child_notice') = ("source_child_task_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_creation_command_shape_check" CHECK (num_nonnulls("creation_command_scope", "creation_command_scope_id", "creation_command_id", "creation_request_hash") IN (0, 4));--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_completion_command_shape_check" CHECK (num_nonnulls("completion_command_scope_task_id", "completion_command_id", "completion_request_hash") IN (0, 3));