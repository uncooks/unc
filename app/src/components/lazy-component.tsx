"use client";

import { useEffect, useState, type ComponentType, type ReactNode } from "react";

export interface LazyComponentOptions<P> {
  /** Rendered in the component's place until its module arrives. Defaults to nothing. */
  fallback?: (props: P) => ReactNode;
}

export type LazyComponent<P> = ComponentType<P> & {
  /** Starts the load. Once it resolves, the next mount renders the component on its first frame. */
  preload: () => Promise<ComponentType<P>>;
};

/**
 * A client component whose module loads on its first render or on `preload()`.
 *
 * It renders `fallback(props)` until the module arrives, then the component
 * directly. It never suspends and has no Suspense boundary of its own.
 * `next/dynamic` does one or the other. Without `ssr: false` or `loading` it
 * suspends on first render, and the nearest boundary is usually the route's
 * `loading.tsx`, so the whole page flips to its skeleton. With either option it
 * wraps the part in a boundary that also catches any lazy part nested inside
 * it, so a drawer or pane vanishes and drops focus until that inner part loads.
 *
 * A failed load keeps the fallback; the next mount or `preload()` retries.
 */
export function lazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options: LazyComponentOptions<P> = {},
): LazyComponent<P> {
  const { fallback } = options;
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;

  function preload(): Promise<ComponentType<P>> {
    pending ??= load()
      .then((component) => (loaded = component))
      .finally(() => {
        if (!loaded) pending = null;
      });
    return pending;
  }

  function Lazy(props: P) {
    const [Loaded, setLoaded] = useState<ComponentType<P> | null>(() => loaded);
    useEffect(() => {
      if (Loaded) return;
      let active = true;
      preload().then(
        (component) => {
          if (active) setLoaded(() => component);
        },
        () => {
          /* the fallback stays; the next mount retries */
        },
      );
      return () => {
        active = false;
      };
    }, [Loaded]);
    if (Loaded) return <Loaded {...props} />;
    return fallback ? fallback(props) : null;
  }

  return Object.assign(Lazy, { preload });
}
