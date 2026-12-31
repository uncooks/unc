import type { EffectCallback, SetStateAction } from "react";

// eslint-disable-next-line typescript/no-restricted-types -- Each React hook slot has its own type.
type Slot = unknown;
type Deps = readonly Slot[];

interface Instance {
  cursor: number;
  slots: Map<number, Slot>;
  commits: (() => void)[];
  cleanups: Map<number, () => void>;
}

/** Await the `vi.hoisted` dynamic import of this helper before declaring `vi.mock` calls.
 * An in-flight import can race Vitest's mock registration and bind real React hooks. */
export function shallowHooks() {
  let active: Instance | undefined;
  const instances = new Set<Instance>();
  function current(): Instance {
    if (!active) throw new Error("Hook called outside the shallow render");
    return active;
  }
  function slot<T>(value: () => T, deps: Deps | undefined) {
    const frame = current();
    const index = frame.cursor++;
    const prev = frame.slots.get(index) as { deps: Deps | undefined; value: T } | undefined;
    if (
      prev?.deps &&
      deps &&
      prev.deps.length === deps.length &&
      deps.every((d, i) => Object.is(d, prev.deps?.[i]))
    ) {
      return prev.value;
    }
    const next = value();
    frame.slots.set(index, { deps, value: next });
    return next;
  }

  function useEffect(effect: EffectCallback, deps?: Deps) {
    const frame = current();
    const index = frame.cursor;
    slot(() => {
      frame.commits.push(() => {
        frame.cleanups.get(index)?.();
        const cleanup = effect();
        if (cleanup) frame.cleanups.set(index, cleanup);
        else frame.cleanups.delete(index);
      });
    }, deps);
  }

  return {
    hooks: {
      useMemo: slot,
      useCallback: <T>(fn: T, deps: Deps) => slot(() => fn, deps),
      useEffect,
      // Same commit order: a shallow render has no passive phase.
      useLayoutEffect: useEffect,
      useRef: <T>(initial: T) => slot(() => ({ current: initial }), []),
      /** Calls whatever the latest render passed, like React's effect event. */
      useEffectEvent: <A extends Slot[], R>(callback: (...args: A) => R) => {
        const latest = slot(() => ({ current: callback }), []);
        latest.current = callback;
        return (...args: A): R => latest.current(...args);
      },
      useState: <T>(initial?: T | (() => T)) => {
        const storage = slot(
          () => ({
            value: typeof initial === "function" ? (initial as () => T)() : (initial as T),
          }),
          [],
        );
        return [
          storage.value,
          (next: SetStateAction<T>) => {
            storage.value =
              typeof next === "function" ? (next as (value: T) => T)(storage.value) : next;
          },
        ] as const;
      },
      useSyncExternalStore: <T>(_subscribe: () => void, read: () => T) => read(),
    },
    mount() {
      const instance: Instance = { cursor: 0, slots: new Map(), commits: [], cleanups: new Map() };
      instances.add(instance);
      const render = <T>(render: () => T): T => {
        active = instance;
        instance.cursor = 0;
        let value: T;
        try {
          value = render();
        } finally {
          active = undefined;
        }
        for (const commit of instance.commits.splice(0)) commit();
        return value;
      };
      return Object.assign(render, {
        /** Unmount: run the instance's effect cleanups and forget it. */
        unmount() {
          for (const cleanup of instance.cleanups.values()) cleanup();
          instance.cleanups.clear();
          instances.delete(instance);
        },
      });
    },
    dispose() {
      for (const instance of instances) {
        for (const cleanup of instance.cleanups.values()) cleanup();
      }
      instances.clear();
    },
  };
}
