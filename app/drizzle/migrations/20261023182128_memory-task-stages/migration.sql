CREATE TYPE "memory_changelog_status" AS ENUM('pending', 'applied', 'discarded');--> statement-breakpoint
CREATE TYPE "memory_stage_status" AS ENUM('pending', 'conflict', 'applied', 'discarded');--> statement-breakpoint
CREATE TABLE "memory_seq_counters" (
	"project_id" text PRIMARY KEY,
	"next_seq" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_stage_chunks" (
	"id" text PRIMARY KEY,
	"stage_id" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"char_start" integer NOT NULL,
	"char_end" integer NOT NULL,
	"vector" vector(384) NOT NULL,
	"text_vec" tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(text, ''))) STORED,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memory_stage_contributions" (
	"goal_stage_id" text,
	"origin_stage_id" text,
	"origin_task_id" text NOT NULL,
	CONSTRAINT "memory_stage_contributions_pkey" PRIMARY KEY("goal_stage_id","origin_stage_id")
);
--> statement-breakpoint
CREATE TABLE "memory_stages" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"owner_task_id" text NOT NULL,
	"cycle" integer NOT NULL,
	"memory_id" text,
	"seq" integer NOT NULL,
	"op" text NOT NULL,
	"status" "memory_stage_status" DEFAULT 'pending'::"memory_stage_status" NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"base_kind" text NOT NULL,
	"base_stage_id" text,
	"base_version" integer,
	"base_revision" integer,
	"base_description" text,
	"base_content" text,
	"base_kind_id" text,
	"base_visibility" integer,
	"description" text NOT NULL,
	"content" text NOT NULL,
	"kind_id" text NOT NULL,
	"visibility" integer DEFAULT 15 NOT NULL,
	"references" jsonb DEFAULT '[]' NOT NULL,
	"description_vec" tsvector GENERATED ALWAYS AS (setweight(unc_search_vec(coalesce(description, '')), 'A')) STORED,
	"description_embedding" vector(384),
	"index_digest" text,
	"conflict" jsonb,
	"applied_base_description" text,
	"applied_base_content" text,
	"applied_base_kind_id" text,
	"applied_base_visibility" integer,
	"applied_description" text,
	"applied_content" text,
	"applied_kind_id" text,
	"applied_visibility" integer,
	"applied_version" text,
	"settle_reason" text,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_stages_revision_check" CHECK ("revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD COLUMN "status" "memory_changelog_status" DEFAULT 'applied'::"memory_changelog_status" NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD COLUMN "stage_id" text;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD COLUMN "seq" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "memory_stage_chunks_stage_index_uidx" ON "memory_stage_chunks" ("stage_id","chunk_index");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_stages_active_owner_seq_uidx" ON "memory_stages" ("owner_task_id","project_id","seq") WHERE "status" IN ('pending', 'conflict');--> statement-breakpoint
CREATE INDEX "memory_stages_owner_status_idx" ON "memory_stages" ("owner_task_id","status");--> statement-breakpoint
CREATE INDEX "memory_stages_memory_idx" ON "memory_stages" ("memory_id");--> statement-breakpoint
CREATE INDEX "memory_stages_description_vec_idx" ON "memory_stages" USING gin ("description_vec");--> statement-breakpoint
ALTER TABLE "memory_changelog" ADD CONSTRAINT "memory_changelog_stage_id_memory_stages_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "memory_stages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_seq_counters" ADD CONSTRAINT "memory_seq_counters_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_chunks" ADD CONSTRAINT "memory_stage_chunks_stage_id_memory_stages_id_fkey" FOREIGN KEY ("stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_goal_stage_id_memory_stages_id_fkey" FOREIGN KEY ("goal_stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_CcSLgxjZGcBC_fkey" FOREIGN KEY ("origin_stage_id") REFERENCES "memory_stages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stage_contributions" ADD CONSTRAINT "memory_stage_contributions_origin_task_id_tasks_id_fkey" FOREIGN KEY ("origin_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_owner_task_id_tasks_id_fkey" FOREIGN KEY ("owner_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_memory_id_memories_id_fkey" FOREIGN KEY ("memory_id") REFERENCES "memories"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_base_stage_id_memory_stages_id_fkey" FOREIGN KEY ("base_stage_id") REFERENCES "memory_stages"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_base_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("base_kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "memory_stages" ADD CONSTRAINT "memory_stages_kind_id_memory_kinds_id_fkey" FOREIGN KEY ("kind_id") REFERENCES "memory_kinds"("id") ON DELETE RESTRICT;