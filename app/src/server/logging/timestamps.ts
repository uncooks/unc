import type { ConsoleArgs } from "@/server/logging/console-args";

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

let patched = false;

/**
 * Prepends ISO-8601 timestamps to every console call. Runs once; call as
 * early as possible in the Node startup path so later modules inherit it.
 */
export function patchConsoleWithTimestamps(): void {
  if (patched) return;
  patched = true;

  const methods: ConsoleMethod[] = ["log", "info", "warn", "error", "debug"];
  for (const m of methods) {
    const original = console[m].bind(console);
    console[m] = (...args: ConsoleArgs): void => {
      original(new Date().toISOString(), ...args);
    };
  }
}
