CREATE TABLE "task_retention_cleanup_witnesses" (
	"owner_id" text,
	"token" text,
	"dirty" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_retention_cleanup_witnesses_pkey" PRIMARY KEY("owner_id","token")
);
--> statement-breakpoint
CREATE TABLE "task_retention_guards" (
	"kind" text,
	"owner_id" text,
	CONSTRAINT "task_retention_guards_pkey" PRIMARY KEY("kind","owner_id"),
	CONSTRAINT "task_retention_guards_kind_check" CHECK ("kind" IN ('project', 'task'))
);
--> statement-breakpoint
CREATE TABLE "task_retention_retired_guards" (
	"kind" text,
	"owner_id" text,
	CONSTRAINT "task_retention_retired_guards_pkey" PRIMARY KEY("kind","owner_id")
);
--> statement-breakpoint
CREATE INDEX "task_retention_cleanup_witnesses_expiry_idx" ON "task_retention_cleanup_witnesses" ("expires_at","owner_id","token");