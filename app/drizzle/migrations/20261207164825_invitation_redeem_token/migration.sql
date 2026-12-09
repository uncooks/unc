ALTER TABLE "invitations" ADD COLUMN "redeem_token" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_redeem_token_key" UNIQUE("redeem_token");