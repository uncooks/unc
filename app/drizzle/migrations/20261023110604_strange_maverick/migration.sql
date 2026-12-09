CREATE TABLE "runtime_signal_rejections" (
	"runtime_id" text,
	"signal_id" text,
	"signal_type" text NOT NULL,
	"code" text NOT NULL,
	"detail" text NOT NULL,
	"agent_id" text,
	"outbox_ordinal" bigint,
	"payload_hash" text,
	"stream_epoch" text,
	"state_sequence" bigint,
	"envelope" text NOT NULL,
	"rejection_count" integer DEFAULT 1 NOT NULL,
	"first_rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_rejected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_signal_rejections_pkey" PRIMARY KEY("runtime_id","signal_id")
);
--> statement-breakpoint
CREATE INDEX "runtime_signal_rejections_runtime_last_idx" ON "runtime_signal_rejections" ("runtime_id","last_rejected_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "runtime_signal_rejections" ADD CONSTRAINT "runtime_signal_rejections_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;