import { availableParallelism } from "node:os";

export function resolveMemoryWorkConcurrency(
  value = process.env.MEMORY_WORK_CONCURRENCY,
  cpus = availableParallelism(),
): number {
  const configured = Number(value);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : Math.max(1, Math.floor(cpus / 2));
}

/** One process-wide FIFO semaphore shared by graph refresh and memory application. */
export class MemoryWorkBudget {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(readonly concurrency: number) {
    if (!Number.isSafeInteger(concurrency) || concurrency <= 0) {
      throw new RangeError("memory work concurrency must be a positive integer");
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active < this.concurrency) this.active += 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active -= 1;
    }
  }
}

// The native server and Next.js bundles share the same process budget.
const globalBudget = globalThis as typeof globalThis & {
  __unc_memoryWorkBudget?: MemoryWorkBudget;
};
export const memoryWorkBudget = (globalBudget.__unc_memoryWorkBudget ??= new MemoryWorkBudget(
  resolveMemoryWorkConcurrency(),
));
export const withMemoryWorkPermit = <T>(work: () => Promise<T>): Promise<T> =>
  memoryWorkBudget.run(work);
