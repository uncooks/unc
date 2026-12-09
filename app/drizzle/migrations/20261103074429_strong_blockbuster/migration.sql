CREATE TABLE "diff_snapshots" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_id" integer NOT NULL,
	"scope" text NOT NULL,
	"commit_sha" text,
	"base" text,
	"head" text,
	"base_ref" text,
	"uncommitted_included" boolean NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"blob_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"captured_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "diff_snapshots_scope_check" CHECK ("scope" IN ('task','uncommitted','commit')),
	CONSTRAINT "diff_snapshots_commit_check" CHECK (("scope" = 'commit') = ("commit_sha" IS NOT NULL)),
	CONSTRAINT "diff_snapshots_seq_check" CHECK ("seq" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "diff_snapshots_live_key" ON "diff_snapshots" ("task_id","scope","agent_id") WHERE "scope" <> 'commit' AND "superseded_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "diff_snapshots_commit_key" ON "diff_snapshots" ("task_id","commit_sha") WHERE "scope" = 'commit' AND "superseded_at" IS NULL;--> statement-breakpoint
CREATE INDEX "diff_snapshots_expiry" ON "diff_snapshots" ("superseded_at");--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_agent_id_agents_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "diff_snapshots" ADD CONSTRAINT "diff_snapshots_blob_id_file_blobs_id_fkey" FOREIGN KEY ("blob_id") REFERENCES "file_blobs"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "file_blobs" DROP CONSTRAINT "file_blobs_kind_check", ADD CONSTRAINT "file_blobs_kind_check" CHECK ("kind" IN ('upload','artifact','session-export','slack-staging','image','diff-snapshot'));