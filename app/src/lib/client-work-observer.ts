/** Optional observation installed by the browser test harness before navigation. */
export function observeClientWork<T>(work: T): T {
  if (typeof window !== "undefined") {
    const observer = (
      window as Window & {
        __uncObserveClientWork?: (work: Promise<void>) => void;
      }
    ).__uncObserveClientWork;
    observer?.(Promise.resolve(work).then(() => undefined));
  }
  return work;
}
