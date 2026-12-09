ALTER TABLE "user_push_subscriptions" DROP CONSTRAINT "user_push_subscriptions_endpoint_key";--> statement-breakpoint
DROP INDEX "user_push_subscriptions_user_id_idx";--> statement-breakpoint
ALTER TABLE "user_push_subscriptions" ADD CONSTRAINT "user_push_subscriptions_user_endpoint_uidx" UNIQUE("user_id","endpoint");