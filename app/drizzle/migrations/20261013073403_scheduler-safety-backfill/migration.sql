UPDATE runtimes SET safety_check_at = date_trunc('milliseconds', now())
WHERE safety_check_at IS NULL AND claim_token IS NULL;
