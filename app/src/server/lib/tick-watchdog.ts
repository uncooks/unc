/** No outbound call without a timeout; coalescing external-I/O loops need a tick watchdog. */
export const BACKGROUND_SWEEP_WATCHDOG_MS = 60_000;

export class TickWatchdogExpiredError extends Error {
  constructor(name: string, deadlineMs: number) {
    super(`${name} exceeded ${String(deadlineMs)}ms`);
    this.name = "TickWatchdogExpiredError";
  }
}

/** Bounds guard ownership, not detached work; callers must fence result application. */
export async function runWithTickWatchdog<T>(
  options: { name: string; deadlineMs: number },
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(() => fn(controller.signal));
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true;
      const error = new TickWatchdogExpiredError(options.name, options.deadlineMs);
      console.error(
        `[tick-watchdog] ${options.name} exceeded ${String(options.deadlineMs)}ms; releasing guard`,
      );
      controller.abort(error);
      reject(error);
    }, options.deadlineMs);
    timer.unref();
  });
  void work.then(
    () => {
      if (expired) console.error(`[tick-watchdog] ${options.name} settled after expiry`);
    },
    () => {
      if (expired) console.error(`[tick-watchdog] ${options.name} rejected after expiry`);
    },
  );
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
