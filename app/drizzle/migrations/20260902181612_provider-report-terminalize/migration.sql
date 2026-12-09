UPDATE integration_result_reports
SET state = 'failed',
    lease_token = NULL,
    lease_expires_at = NULL,
    provider_receipt = NULL,
    sanitized_error = 'legacy_report_missing_lifecycle_fence',
    updated_at = now()
WHERE lifecycle_revision IS NULL
  AND state IN ('pending', 'leased');
--> statement-breakpoint
UPDATE integration_result_reports AS report
SET lifecycle_revision = installation.lifecycle_revision,
    updated_at = now()
FROM project_integrations AS binding
JOIN account_integrations AS installation
  ON installation.id = binding.account_integration_id
 AND installation.account_id = binding.account_id
WHERE report.project_integration_id = binding.id
  AND report.project_id = binding.project_id
  AND report.lifecycle_revision IS NULL
  AND report.state IN ('sent', 'failed', 'coalesced');
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM integration_result_reports
    WHERE lifecycle_revision IS NULL
  ) THEN
    RAISE EXCEPTION 'provider report lifecycle backfill left unfenced rows';
  END IF;
END
$$;
