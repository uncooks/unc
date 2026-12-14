import { SlackApiError } from "./client";

export function isAmbiguousSlackWriteError(error: Error): boolean {
  return (
    error instanceof SlackApiError &&
    (error.code === "timeout" ||
      error.code === "network_error" ||
      /^http_5\d\d$/.test(error.code) ||
      // A successful HTTP response means Slack may have accepted the write even
      // when its response envelope is missing or malformed. Keep this scoped to
      // the write method: the same parser error on a read is safe to retry.
      (error.method === "chat.postMessage" && error.code === "malformed_response"))
  );
}
