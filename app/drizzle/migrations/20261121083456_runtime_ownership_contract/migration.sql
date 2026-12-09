ALTER TABLE "runtimes" DROP CONSTRAINT "runtimes_scoped_account_id_accounts_id_fkey";--> statement-breakpoint
ALTER TABLE "runtimes" DROP CONSTRAINT "runtimes_user_pinned";--> statement-breakpoint
ALTER TABLE "runtimes" DROP COLUMN "owner_type";--> statement-breakpoint
ALTER TABLE "runtimes" DROP COLUMN "owner_id";--> statement-breakpoint
ALTER TABLE "runtimes" DROP COLUMN "scoped_account_id";--> statement-breakpoint
ALTER TABLE "runtimes" ALTER COLUMN "account_id" SET NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS unc_loop_seed_input_changed ON runtimes;
--> statement-breakpoint
CREATE TRIGGER unc_loop_seed_input_changed AFTER INSERT OR UPDATE OR DELETE ON runtimes
FOR EACH ROW EXECUTE FUNCTION unc_loop_seed_input_changed('name,account_id,assignee_user_id');
