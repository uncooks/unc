CREATE TABLE "runtime_authority_gates" (
	"runtime_id" text PRIMARY KEY
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_stream_epoch" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_stream_sequence" bigint;--> statement-breakpoint
ALTER TABLE "runtime_authority_gates" ADD CONSTRAINT "runtime_authority_gates_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;