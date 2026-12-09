const EXTERNAL_OPERATION_RETRY_PREFIX = "external_operation:";
const operationKey = /^[a-z][a-z0-9_]*:[A-Za-z][A-Za-z0-9_]*$/;

/** Persist only the declared audit kind and operation, never provider-owned diagnostics. */
export function externalEffectRetryError(workKind: string): string {
  if (!operationKey.test(workKind)) throw new Error("Invalid external effect operation");
  return EXTERNAL_OPERATION_RETRY_PREFIX + workKind;
}

export function externalEffectRetryOperation(error: string | null): string | null {
  if (!error?.startsWith(EXTERNAL_OPERATION_RETRY_PREFIX)) return null;
  const workKind = error.slice(EXTERNAL_OPERATION_RETRY_PREFIX.length);
  return operationKey.test(workKind) ? workKind : null;
}
