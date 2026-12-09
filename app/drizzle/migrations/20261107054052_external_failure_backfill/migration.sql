-- Legacy retries retain a conservative lower bound instead of receiving a new budget on deployment.
UPDATE integration_outbox SET retry_first_failed_at = created_at
WHERE (attempts > 0 AND status IN ('pending', 'failed', 'unconfirmed'))
   OR retry_after IS NOT NULL OR last_error_code IS NOT NULL;
--> statement-breakpoint
UPDATE integration_outbox SET reconcile_first_failed_at = created_at
WHERE reconcile_attempts > 0 OR reconcile_retry_after IS NOT NULL OR reconcile_last_error_code IS NOT NULL;
--> statement-breakpoint
UPDATE document_binding_work SET first_failed_at = created_at WHERE failure_count > 0;
--> statement-breakpoint
UPDATE file_blobs SET delete_first_failed_at = created_at WHERE state = 'deleting' AND attempts > 0;
