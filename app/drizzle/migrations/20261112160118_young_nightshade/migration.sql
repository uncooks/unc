CREATE TABLE "kbs_account_creations" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runtime_launch_keys" (
	"runtime_id" text,
	"tee_key_thumbprint" text,
	"signed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runtime_launch_keys_pkey" PRIMARY KEY("runtime_id","tee_key_thumbprint")
);
--> statement-breakpoint
ALTER TABLE "account_keys" ADD COLUMN "authority_signature" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "kbs_url" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "kbs_authority_type" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "kbs_trust_anchor" jsonb;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "launch_image_digest" text;--> statement-breakpoint
ALTER TABLE "account_keys" ALTER COLUMN "private_key_wrapped" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "kbs_account_creations_user_created_idx" ON "kbs_account_creations" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "runtime_launch_keys_signed_at_idx" ON "runtime_launch_keys" ("signed_at");--> statement-breakpoint
ALTER TABLE "kbs_account_creations" ADD CONSTRAINT "kbs_account_creations_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runtime_launch_keys" ADD CONSTRAINT "runtime_launch_keys_runtime_id_runtimes_id_fkey" FOREIGN KEY ("runtime_id") REFERENCES "runtimes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "account_keys" ADD CONSTRAINT "account_keys_custody_check" CHECK (("private_key_wrapped" IS NOT NULL) <> ("authority_signature" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_kbs_config_check" CHECK (("kbs_url" IS NULL AND "kbs_authority_type" IS NULL AND "kbs_trust_anchor" IS NULL) OR ("kbs_url" IS NOT NULL AND "kbs_authority_type" = 'trustee' AND "kbs_authority_type" IS NOT NULL AND "kbs_trust_anchor" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_launch_image_digest_check" CHECK ("launch_image_digest" ~ '^sha256:[0-9a-f]{64}$');