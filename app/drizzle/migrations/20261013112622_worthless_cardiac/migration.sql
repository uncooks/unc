CREATE TABLE "pending_input_cancellations" (
	"id" text PRIMARY KEY,
	"agent_id" integer NOT NULL,
	"runtime_id" text NOT NULL,
	"spawn_incarnation_id" text NOT NULL,
	"delivery_attempt_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"last_error" text,
	CONSTRAINT "pending_input_cancellations_claim_pair_check" CHECK (("claim_token" IS NULL) = ("claim_until" IS NULL)),
	CONSTRAINT "pending_input_cancellations_attempt_count_check" CHECK ("attempt_count" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pending_input_cancellations_delivery_attempt_uidx" ON "pending_input_cancellations" ("delivery_attempt_id");--> statement-breakpoint
CREATE INDEX "pending_input_cancellations_runtime_due_idx" ON "pending_input_cancellations" ("runtime_id","next_attempt_at");