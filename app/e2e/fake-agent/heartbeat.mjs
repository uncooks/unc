/// <reference types="node" />

export const HEARTBEAT_INTERVAL_MS = 5_000;

/**
 * @param {() => void} emit
 * @param {{ setInterval: (callback: () => void, ms: number) => NodeJS.Timeout, clearInterval: (timer: NodeJS.Timeout) => void }} [timers]
 */
export function startHeartbeat(emit, timers = { setInterval, clearInterval }) {
  const interval = timers.setInterval(emit, HEARTBEAT_INTERVAL_MS);
  interval.unref();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(interval);
  };
}
