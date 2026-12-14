/** Public operational failures for the MCP runtime-command boundary. */
export function runtimeCommandAckLostMessage(): string {
  return "Runtime command may have executed; retry the same call before starting another operation.";
}

export function runtimeSessionSupersededMessage(): string {
  return "Runtime session changed; retry the same call.";
}

export function devServerStartFailureMessage(detail: string): string {
  return `Dev server failed to start: ${detail}`;
}

export function devServerStartTimeoutMessage(): string {
  return "Timed out waiting for the dev server; it may still start. Retry the same call before starting another server.";
}
