import { BoundedBodyError, readBoundedRequestBody } from "@/server/api/bounded-body";

export const GIT_WEBHOOK_MAX_BODY_BYTES = 2 * 1024 * 1024;

const GIT_WEBHOOK_BODY_READ_TIMEOUT_MS = 5_000;

export class GitWebhookBodyError extends Error {
  constructor(
    readonly status: 400 | 408 | 413,
    message: string,
  ) {
    super(message);
  }
}

const GIT_WEBHOOK_BODY_ERRORS = {
  invalid_length: [400, "invalid content length"],
  timeout: [408, "webhook body read timeout"],
  too_large: [413, "webhook payload too large"],
  invalid_encoding: [400, "invalid webhook encoding"],
} as const;

export async function readGitWebhookBody(request: Request): Promise<string> {
  try {
    return await readBoundedRequestBody(request, {
      maxBytes: GIT_WEBHOOK_MAX_BODY_BYTES,
      timeoutMs: GIT_WEBHOOK_BODY_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (!(error instanceof BoundedBodyError)) throw error;
    const [status, message] = GIT_WEBHOOK_BODY_ERRORS[error.reason];
    throw new GitWebhookBodyError(status, message);
  }
}
