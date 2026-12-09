import { installEarlyTerminationFlush } from "@/server/tracing/flush";
import { startTracingSdk } from "@/server/tracing/sdk";

/**
 * Side-effect module: start tracing when imported. `server.ts` imports it right
 * after `load-env` so the SDK is running before any module requires `pg`. The
 * custom server owns termination: until its shutdown handlers are installed, a
 * SIGTERM or SIGINT flushes telemetry and exits.
 */
startTracingSdk({ ownsTermination: true });
installEarlyTerminationFlush();
