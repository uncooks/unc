import { CUSTOM_SERVER_ENTRY } from "./server-identity";

/**
 * The Playwright `webServer.command`.
 *
 * Playwright stops the web server with SIGKILL on the process group of the
 * shell it spawned, then waits until every holder of that shell's stdout and
 * stderr has exited. Every long-lived process in the server tree therefore has
 * to stay in that process group. `pnpm exec` starts its child in a new process
 * group, so a server launched through it survives the SIGKILL, keeps the
 * inherited pipes open, and Playwright never exits. Use the local bin shim
 * for the build harness and exec Node directly for the server.
 *
 * The headless Chrome that the production server launches for wireframe
 * capture exits on its own once the server dies and its CDP pipe closes.
 *
 * `ensure-build` and the server identity guard share one build-input
 * comparison. Its manifest catches deleted inputs, which a current-file mtime
 * sweep misses.
 */
export const LOCAL_TSX_BIN = "node_modules/.bin/tsx";

export const WEB_SERVER_COMMAND = `${LOCAL_TSX_BIN} e2e/harness/ensure-build.ts && NODE_ENV=production exec node --enable-source-maps ${CUSTOM_SERVER_ENTRY}`;
