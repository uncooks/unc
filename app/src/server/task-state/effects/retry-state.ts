/** Successful effect settlement clears the complete retry episode. */
export const effectRetryReset = {
  retryAttempts: 0,
  retryFirstFailedAt: null,
  retryNotBefore: null,
  retryGaveUpAt: null,
  retryLastError: null,
} as const;
