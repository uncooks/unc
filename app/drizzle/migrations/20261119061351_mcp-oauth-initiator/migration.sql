ALTER TABLE "mcp_oauth_pending" ADD COLUMN "initiator_user_id" text;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD COLUMN "initiator_session_id" text;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_initiator_user_id_users_id_fkey" FOREIGN KEY ("initiator_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_oauth_pending" ADD CONSTRAINT "mcp_oauth_pending_initiator_session_id_sessions_id_fkey" FOREIGN KEY ("initiator_session_id") REFERENCES "sessions"("id") ON DELETE CASCADE;