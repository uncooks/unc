import * as React from "react";

// useSyncExternalStore-based mounted flag: avoids `setState` inside `useEffect`,
// which trips the `react-hooks/set-state-in-effect` rule. Server snapshot is always
// `false`, client snapshot is always `true` (nothing to subscribe to — it only
// ever flips once, on hydration), so SSR and the client's first render agree,
// and the value flips to `true` right after hydration completes.
const subscribeNoop = () => () => undefined;
const getMountedSnapshot = () => true;
const getMountedServerSnapshot = () => false;

/** True only after the component has hydrated on the client. Use to gate a
 *  loading shell so SSR and the client's first render emit identical markup,
 *  avoiding a hydration mismatch when the real content depends on a
 *  client-only value (e.g. `authClient.useSession()`) that can already be
 *  resolved by the time the client's first render runs. */
export function useMounted(): boolean {
  return React.useSyncExternalStore(subscribeNoop, getMountedSnapshot, getMountedServerSnapshot);
}
