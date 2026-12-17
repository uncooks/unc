// MUST stay the first import: it loads `.env.local`/`.env` for the manual
// `register()` call below, which Next would otherwise only cover via
// `app.prepare()` — and that runs too late. See the module's own comment.
import "@/server/load-env";
// Next snapshots AsyncLocalStorage on first import; initialize its Node baseline
// before application modules can load next/server.
import "next/dist/server/node-environment-baseline";
// Before any import below loads `pg`: tracing patches it on first require.
import "@/server/tracing/boot";
import { maintenanceMode, maintenanceHttp, upgradeRun } from "@/server/runtime/maintenance";
import http from "node:http";
import { replicaTransport } from "@/server/replica";
import { startRuntimeReplicas } from "@/server/replica/runtime-start";
import { startBrowserPublications } from "@/server/replica/browser-start";
import type { Duplex } from "node:stream";
import next from "next";
import { stampPeerSource } from "@/server/runtime/source-admission";
import { attachRuntimeWebSocket } from "@/server/runtime/connection";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { tryHandleUiUpgrade } from "@/server/ui/connection";
import { tryHandleUserUpgrade } from "@/server/ui/user-connection";
import { controlPlaneShutdown, installShutdownHandlers } from "@/server/shutdown";
import { startScheduler } from "@/server/scheduler/runner";
import { startUpgradeVerification } from "@/server/git/upgrade-verify";
import { warnUnknownDialOutTokens } from "@/server/unc-cloud/access";
import { telemetryStartupMessage } from "@/server/telemetry/schedule";
import { parsePreviewHost } from "@/server/preview/host";
import { handlePreviewRequest, handlePreviewUpgrade } from "@/server/preview/proxy";
import { tunnelWss } from "@/server/preview/tunnel-registry";
import { previewCoordinator } from "@/server/preview";
import {
  tryHandlePreviewViewerUpgrade,
  closePreviewViewers,
} from "@/server/preview/viewer-connection";
import { verifyTunnelToken } from "@/server/preview/token";
import { tracer } from "@/server/tracing";
import {
  captureServerBuildId,
  captureServerCaFingerprint,
  shouldCaptureBuildId,
} from "@/server/e2e/server-identity";
import { getDb } from "@/server/db/client";
import { startUiMembershipInvalidationPoller } from "@/server/ui/membership-invalidation";
import { assertWireframeCaptureBrowserReady } from "@/server/wireframes/capture";

import { serverEnv } from "@/env/server";
import { assertAppSecretsKeyring } from "@/server/app-secrets";
import { getMcpJwtSecret } from "@/server/mcp/auth";
import { validatePublicOriginConfiguration } from "@/server/lib/public-origin";
import { getNextHostname } from "@/server/routing/next-hostname";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { isDisabledTenantHost } from "@/lib/tenant-host";
import { isNextImageOptimizerRequest } from "@/server/routing/next-image";
import { assertEmailBackend } from "@/server/email";
import { configuredTelemetryFlushBudgetMs, exitAfterFlush } from "@/server/tracing/flush";

validatePublicOriginConfiguration();
serverEnv();
const urlPolicy = getUrlPolicy();
warnUnknownDialOutTokens();
assertAppSecretsKeyring();
getMcpJwtSecret();
// Downstream builds register extra email backends (`registerEmailBackend`) above this line.
assertEmailBackend();

const dev = process.env.NODE_ENV !== "production";
const hostname = process.env.HOSTNAME ?? "0.0.0.0";
const port = Number.parseInt(process.env.PORT ?? "3000", 10);

// Record which build this process is about to serve, before it can answer
// anything. `/api/e2e/server-identity` reports it so a Playwright run can prove
// the server on its port is the build it just produced rather than a leftover
// one. E2E only (production never sets E2E_DB) and production-mode only — see
// shouldCaptureBuildId for why a dev server must not claim a build id.
if (shouldCaptureBuildId()) captureServerBuildId();
if (process.env.E2E_DB) captureServerCaFingerprint();

// Dev uses Turbopack (Next 16's default for a custom server). We previously
// forced webpack here because Turbopack's `next/font/google` loader failed to
// resolve its internal font module in this setup — but the redesign dropped
// `next/font/google` entirely (fonts are now system-font CSS stacks in
// globals.css), so the blocker is gone. Turbopack holds far less dev memory
// than webpack, whose in-process `CachedSource`/source-map buffers grew until
// the dev server OOMed. `serverExternalPackages` (PGlite/onnxruntime) is
// honored by both bundlers. Production serves prebuilt output and is
// bundler-agnostic at runtime; e2e still builds with `next build --webpack`
// (see playwright.config.ts).
const app = next({
  dev,
  hostname: urlPolicy.subdomains ? getNextHostname(hostname) : hostname,
  port,
});

type NextUpgradeHandler = (
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => Promise<void>;

/**
 * In dev, `next dev` compiles each route on its first request. A cold compile
 * can exceed the preview gateway's ~30s response timeout, so the first visitor
 * (the reviewing user reaching the server through `run_dev_server`) sees a 502.
 * Proactively request the primary routes once on boot so Next precompiles them
 * before anyone clicks. Best-effort: failures are swallowed, and it never runs
 * in production (routes are prebuilt). This keeps warm-up a concern of the dev
 * script rather than the agent prompt.
 */
const DEV_ROUTE_WARMUP_TIMEOUT_MS = 60_000;

async function warmUpDevRoutes(boundPort: number): Promise<void> {
  const base = `http://127.0.0.1:${String(boundPort)}`;
  const routes = ["/", "/login"];
  await Promise.all(
    routes.map(async (route) => {
      try {
        await fetch(`${base}${route}`, {
          redirect: "manual",
          signal: AbortSignal.timeout(DEV_ROUTE_WARMUP_TIMEOUT_MS),
        });
      } catch (error) {
        console.warn(`[dev-warmup] fetch ${route} failed`, error);
      }
    }),
  );
  console.log(`> Warmed up dev routes: ${routes.join(", ")}`);
}

// Next runs the `instrumentation.ts` hook inside `app.prepare()`, too late for the
// replica transport below, which needs PGlite E2E and tracing in place. Call it here
// first; `registerNode()` makes Next's later call a no-op (see src/instrumentation.ts).
void (async () => {
  try {
    const { register } = await import("@/instrumentation");
    await register();
    await replicaTransport().start();
    await app.prepare();
    const browserPublications = await startBrowserPublications();
    const runtimeReplicas = await startRuntimeReplicas();
    const previews = previewCoordinator();
    previews.start();
    // A production container is not ready unless its pinned Chromium can
    // launch. Keep the browser warm for the first wireframe capture.
    if (!dev) await assertWireframeCaptureBrowserReady();
    const handle = app.getRequestHandler();
    // NOT `app.getUpgradeHandler()`: on the custom-server wrapper that resolves to
    // `NextServer.handleUpgrade`, an empty stub ("the web server does not support
    // web sockets, it's only used for HMR in development" — next-server.ts). The
    // handler that actually serves dev HMR (`/_next/webpack-hmr`, Turbopack) is the
    // router server's, which Next otherwise only ever reaches through the duplicate
    // `'upgrade'` listener we refuse below — so take it off the wrapper directly.
    // `app.prepare()` has run, so the init result backing this getter exists.
    const upgradeHandler = (app as { upgradeHandler?: NextUpgradeHandler }).upgradeHandler;
    if (typeof upgradeHandler !== "function") {
      throw new Error("Next's router-server upgrade handler is missing — dev HMR would break");
    }

    const server = http.createServer((req, res) => {
      if (
        maintenanceMode() &&
        (!maintenanceHttp(req.method, req.url, req.socket.remoteAddress) ||
          parsePreviewHost(req.headers.host ?? ""))
      ) {
        res.writeHead(503).end();
        return;
      }
      stampPeerSource(req, serverEnv().UNC_TRUSTED_PROXY_CIDRS);
      // Preview subdomain routing — must come before Next.js handler.
      const host = req.headers.host ?? "";
      if (parsePreviewHost(host)) {
        void handlePreviewRequest(req, res);
        return;
      }
      if (isDisabledTenantHost(host, urlPolicy)) {
        res.writeHead(404).end();
        return;
      }
      if (isNextImageOptimizerRequest(req.url)) {
        res.writeHead(404).end();
        return;
      }
      // Next parses `req.url` itself; a pre-parsed third argument is only
      // formatted back into `req.url`.
      void handle(req, res);
    });

    const dispatchAppUpgrade = (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const host = req.headers.host ?? "";

      // Preview subdomain WS upgrade (browser WebSocket to preview subdomain).
      if (parsePreviewHost(host)) {
        handlePreviewUpgrade(req, socket, head);
        return;
      }
      if (isDisabledTenantHost(host, urlPolicy)) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      // The runtime dials back to open a preview tunnel on the control plane.
      const url = new URL(req.url ?? "/", `http://${host}`);
      if (url.pathname === "/ws/preview-tunnel") {
        void (async () => {
          const span = tracer.startSpan("preview.tunnel.dialback");
          const fail = (status: string, reason: string) => {
            span.addEvent("rejected", { reason });
            span.end();
            socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
            socket.destroy();
          };
          const tunnelId = url.searchParams.get("tunnelId");
          const token = url.searchParams.get("token");
          if (!tunnelId || !token) {
            fail("400 Bad Request", "missing tunnelId/token");
            return;
          }
          span.setAttribute("preview.tunnel_id", tunnelId);
          let admission: import("@/server/preview/state").PreviewRecord | null;
          try {
            const payload = await verifyTunnelToken(token);
            if (payload.tunnelId !== tunnelId) {
              fail("401 Unauthorized", "tunnelId mismatch");
              return;
            }
            admission = await previews.state.admit(payload);
            if (!admission) {
              fail("409 Conflict", "preview attempt expired or superseded");
              return;
            }
          } catch {
            fail("401 Unauthorized", "token verify failed");
            return;
          }
          span.setAttribute("preview.agent_id", admission.agentId);
          span.setAttribute("preview.service", admission.service);
          const owner = admission;
          try {
            tunnelWss.handleUpgrade(req, socket, head, (ws) => {
              void previews
                .install(owner, ws)
                .then((ready) => {
                  span.addEvent(ready ? "connected" : "superseded");
                  span.end();
                })
                .catch(() => {
                  ws.terminate();
                  span.end();
                });
            });
          } catch {
            await previews.state.cancel(owner);
            fail("409 Conflict", "preview upgrade failed");
          }
        })();
        return;
      }

      if (tryHandlePreviewViewerUpgrade(req, socket, head)) return;
      if (tryHandleUiUpgrade(req, socket, head)) {
        return;
      }
      if (tryHandleUserUpgrade(req, socket, head)) {
        return;
      }
      void Promise.resolve(upgradeHandler(req, socket, head)).catch(() => {
        socket.destroy();
      });
    };
    attachRuntimeWebSocket(server, runtimeWebSocketDeps, dispatchAppUpgrade, {
      rejectRuntimeHost: (host) => isDisabledTenantHost(host, urlPolicy),
    });

    // `attachRuntimeWebSocket` above installed the ONE `'upgrade'` listener that
    // fully owns upgrade routing (/ws/runtime, /ws/preview-tunnel, preview
    // subdomains, /ws/ui, /ws/user, and — via the router server's `upgradeHandler`
    // above — anything else incl. dev HMR). But Next 16's custom-server request
    // handler lazily
    // attaches its OWN `'upgrade'` listener on the first request that reaches
    // `handle()` (`NextCustomServer.setupWebSocketHandler`, via
    // `req.socket.server`). Node fires EVERY `'upgrade'` listener, so Next's
    // then re-runs `upgradeHandler` and routes the same upgrade a second time.
    // Once the task URL scheme added the top-level `[accountSlug]/[projectSlug]`
    // catch-all, `/ws/ui`, `/ws/user`, `/ws/runtime` all resolve to a real
    // route, so Next's handler claims the upgrade and destroys the socket right
    // AFTER our handler already wrote the `101` — the browser gets 0 frames and
    // a 1006 abort. Refuse any further `'upgrade'` listener so ours stays the
    // sole authority. (Guarding `on`/`addListener`/`prependListener` covers
    // however Next attaches it.)
    type ListenerFn = (...args: never[]) => void;
    type AddListener = (event: string, listener: ListenerFn) => typeof server;
    for (const m of ["on", "addListener", "prependListener"] as const) {
      const original = server[m].bind(server) as AddListener;
      server[m] = ((event: string, listener: ListenerFn) => {
        if (event === "upgrade") return server;
        return original(event, listener);
      }) as (typeof server)[typeof m];
    }

    const signedPolicyDirectory = process.env.UNC_SIGNED_POLICY_ACTIVATION_DIR;
    if (signedPolicyDirectory !== undefined) {
      if (replicaTransport().enabled) {
        throw new Error(
          "Local signed-policy activation requires a single app without replica transport",
        );
      }
      const { installSignedPolicyActivationSignal } =
        await import("@/server/git/signed-policy-activation-signal");
      const removeActivationSignal = await installSignedPolicyActivationSignal(
        getDb(),
        signedPolicyDirectory,
      );
      server.once("close", removeActivationSignal);
      console.log(
        `[signed-policy] activation enabled: send SIGUSR2 to app PID ${String(process.pid)} only under the ingress hold`,
      );
    }

    server.listen(port, hostname, () => {
      console.log(
        `> Ready on http://${hostname}:${String(port)} (Next + /ws/ui + /ws/user + /ws/runtime + /ws/preview-tunnel)`,
      );
      console.log(telemetryStartupMessage());
      if (upgradeRun()) server.once("close", startUpgradeVerification(getDb()));
      const scheduler = startScheduler();
      const uiMembershipInvalidations = startUiMembershipInvalidationPoller(getDb());
      installShutdownHandlers(
        server,
        controlPlaneShutdown({
          uiMembershipInvalidations,
          scheduler,
          closePreviewViewers,
          previews,
          runtimeReplicas,
          browserPublications,
          transport: replicaTransport(),
        }),
      );
      if (dev) {
        void warmUpDevRoutes(port);
      }
    });
  } catch (err) {
    console.error(err instanceof Error ? err : new Error("Server startup failed"));
    await exitAfterFlush(1, configuredTelemetryFlushBudgetMs());
  }
})();
