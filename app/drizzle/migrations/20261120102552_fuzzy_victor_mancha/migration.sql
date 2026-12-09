CREATE TABLE "runtime_toolchains" (
	"runtime_id" text,
	"tool" text,
	"version" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_toolchains_pkey" PRIMARY KEY("runtime_id","tool","version")
);
--> statement-breakpoint
ALTER TABLE "runtime_toolchains" ADD CONSTRAINT "runtime_toolchains_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;