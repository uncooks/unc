/**
 * Process-wide sources (the client-cache reset, repository signals) outlive
 * any one QueryClient, and a server render builds a QueryClient per request.
 * A source therefore holds its listener, never the owner: the listener reaches
 * the owner through a weak reference and is removed once the owner is
 * collected, so a per-request cache leaves nothing behind.
 */
const unsubscribers = new FinalizationRegistry<() => void>((unsubscribe) => {
  unsubscribe();
});

/**
 * Calls `listener(owner)` on every `subscribe` event while `owner` lives.
 * Returns a disposer for an owner that stops earlier.
 */
export function subscribeWhileAlive<T extends object>(
  owner: T,
  subscribe: (listener: () => void) => () => void,
  listener: (owner: T) => void,
): () => void {
  if (typeof window === "undefined") return () => undefined;
  const ref = new WeakRef(owner);
  const unsubscribe = subscribe(() => {
    const current = ref.deref();
    if (current) listener(current);
  });
  const token = {};
  unsubscribers.register(owner, unsubscribe, token);
  return () => {
    unsubscribers.unregister(token);
    unsubscribe();
  };
}
