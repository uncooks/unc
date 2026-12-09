/** Repository operations need a connected runtime serving the account's keys. */
export class RuntimeRequiredError extends Error {
  readonly mutationUnsent: boolean;
  constructor(
    message = "Connect a runtime to reach the repository.",
    options: ErrorOptions & { mutationUnsent?: boolean } = {},
  ) {
    super(message, options);
    this.mutationUnsent = options.mutationUnsent ?? false;
    this.name = "RuntimeRequiredError";
  }
}

/** The connection a dispatch was authorized on no longer serves it. */
export function runtimeSessionSupersededError(
  runtimeName: string,
  options?: ErrorOptions & { mutationUnsent?: boolean },
): RuntimeRequiredError {
  return new RuntimeRequiredError(
    `Runtime ${runtimeName} reconnected while the repository operation was dispatched; its session was superseded. Retry.`,
    options,
  );
}

/**
 * The first failing dispatch guard on the runtime chosen for a repository
 * operation, as a runtime-absent refusal naming that guard. Null when every
 * guard holds. Checks run in order and stop at the first failure.
 */
export async function runtimeDispatchRefusal(
  runtime: { id: string; name: string } | undefined,
  runtimeId: string,
  checks: {
    connected: () => Promise<boolean>;
    sessionReady: () => boolean;
    servesAccount: () => Promise<boolean>;
  },
): Promise<RuntimeRequiredError | null> {
  if (!runtime)
    return new RuntimeRequiredError(
      `Runtime ${runtimeId} was removed before the repository operation ran.`,
    );
  if (!(await checks.connected()))
    return new RuntimeRequiredError(
      `Runtime ${runtime.name} is offline. Reconnect it to reach the repository.`,
    );
  if (!checks.sessionReady()) return runtimeSessionSupersededError(runtime.name);
  if (!(await checks.servesAccount()))
    return new RuntimeRequiredError(
      `Runtime ${runtime.name} no longer serves this organization, so it cannot reach the repository.`,
    );
  return null;
}

export function isRuntimeRequiredError(error: object): boolean {
  return (
    error instanceof RuntimeRequiredError ||
    ("name" in error && error.name === "RuntimeRequiredError")
  );
}

/**
 * No serving runtime socket was available: the work can wait for one to
 * connect.
 */
export function isRuntimeAbsentError(error: Error | null | undefined): boolean {
  let current: Error | null | undefined = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (isRuntimeRequiredError(current)) return true;
    current = current.cause instanceof Error ? current.cause : null;
  }
  return false;
}
