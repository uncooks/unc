CREATE TABLE "replica_publication_recoveries" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "replica_publication_recoveries_deadline_idx" ON "replica_publication_recoveries" ("deadline");