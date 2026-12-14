export const SLACK_CLIENT_DEFAULT_TIMEOUT_MS = 10_000;
export const SLACK_CLIENT_DEFAULT_MAX_RETRIES = 3;
/** Cap on an honoured `Retry-After`, so a hostile/absurd header cannot pin a worker. */
export const SLACK_CLIENT_MAX_RETRY_AFTER_MS = 60_000;
/** Maximum wall time for one production call using the default retry policy. */
export const SLACK_CLIENT_DEFAULT_MAX_CALL_WINDOW_MS =
  SLACK_CLIENT_DEFAULT_TIMEOUT_MS * (SLACK_CLIENT_DEFAULT_MAX_RETRIES + 1) +
  SLACK_CLIENT_MAX_RETRY_AFTER_MS * SLACK_CLIENT_DEFAULT_MAX_RETRIES;
