CREATE TABLE "task_dormant_episode_owners" (
	"task_id" text PRIMARY KEY,
	"dormant_event_id" text NOT NULL,
	"return_phase" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dormant_episode_owners_return_phase_check" CHECK ("return_phase" IN ('execute', 'assess'))
);
--> statement-breakpoint
CREATE TABLE "task_effect_origins" (
	"task_id" text,
	"origin_key" text,
	"semantic_hash" char(64) NOT NULL,
	"effect_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_effect_origins_pkey" PRIMARY KEY("task_id","origin_key"),
	CONSTRAINT "task_effect_origins_effect_count_check" CHECK ("effect_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_dormant_event_fkey";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_dormant_episode_shape_check";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "dormant_event_id";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "dormant_return_phase";--> statement-breakpoint
ALTER TABLE "task_dormant_episode_owners" ADD CONSTRAINT "task_dormant_episode_owners_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dormant_episode_owners" ADD CONSTRAINT "task_dormant_episode_owners_event_fkey" FOREIGN KEY ("task_id","dormant_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_effect_origins" ADD CONSTRAINT "task_effect_origins_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;