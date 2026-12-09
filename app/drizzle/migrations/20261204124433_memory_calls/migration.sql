CREATE TABLE "memory_calls" (
	"event_id" text,
	"project_id" text,
	"task_id" text NOT NULL,
	"agent_id" integer,
	"tool" text NOT NULL,
	"memory_seq" integer,
	"result_seqs" integer[],
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "memory_calls_pkey" PRIMARY KEY("event_id","project_id")
);
--> statement-breakpoint
CREATE INDEX "memory_calls_project_tool_created_idx" ON "memory_calls" ("project_id","tool","created_at","memory_seq","result_seqs");--> statement-breakpoint
CREATE INDEX "memory_calls_project_created_idx" ON "memory_calls" ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "memory_calls" ADD CONSTRAINT "memory_calls_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;