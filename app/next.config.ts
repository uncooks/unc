import type { NextConfig } from "next";
import { GITHUB_APP_CALLBACK_PATHS } from "./src/server/git/github-app/paths";
import { APP_PAGE_FRAME_HEADERS, APP_PAGE_HEADER_SOURCE } from "./src/lib/embed-security";
import appPackage from "./package.json";

const nextConfig: NextConfig = {
  // Types are checked by `pnpm check` (tsgolint), not by the build. Next's own
  // in-process tsc pass needs over 4GB of heap on this tree, which the image
  // build ran out of. The build compiles against `tsconfig.build.json`, which
  // leaves out tests/ and e2e/.
  experimental: {
    // `forbidden()` renders `app/forbidden.tsx` with HTTP 403.
    authInterrupts: true,
    // Dev only. With the debug channel on, the first document load checks its
    // navigation timing for an HTTP-cache restore and calls `location.reload()`
    // when it finds no persisted debug data. That check misfires in Firefox for
    // the dev-server preview iframe, which then reloads and flashes white. Off,
    // React's dev debug info rides in the RSC payload and no reload happens.
    reactDebugChannel: false,
    // Page data collection and static generation start one worker per node CPU
    // by default, and each worker loads the server bundle (about 220 MiB of
    // anonymous memory). On a 48-CPU node the 47 workers took over 10 GiB and
    // pushed the shared 24Gi buildkitd to its limit. The build has a few dozen
    // routes, so 8 workers keep it fast and memory no longer grows with the node.
    cpus: 8,
    // The persistent build cache adds dependency tracking to the compile and
    // writes about 2 GB to .next/cache, which the image build deletes and
    // nothing else reads. Off, the compile ran 30s faster and the build's
    // memory peak dropped by about 3 GiB.
    turbopackFileSystemCacheForBuild: false,
    // The test-map schedule maps the behavior lane's server coverage back to
    // src/ through server source maps (scripts/test-map-server-coverage.mjs),
    // so that build emits them and leaves the server bundle unminified.
    ...(process.env.UNC_TEST_MAP_COVERAGE === "1"
      ? { serverSourceMaps: true, serverMinification: false }
      : {}),
  },
  typescript: { tsconfigPath: "tsconfig.build.json", ignoreBuildErrors: true },
  env: {
    // The built version: reported as the software version (`telemetryAppVersion`)
    // and folded into the persisted client cache buster (`lib/client-cache/policy.ts`),
    // so a change in its value discards persisted client caches. It comes from
    // package.json, which CI patches only for a `v*` tag, so a rolling deploy keeps
    // the warm cache. `NEXT_PUBLIC_APP_VERSION` at build time overrides it.
    NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION ?? appPackage.version,
  },
  // PGlite ships wasm + Emscripten Node glue that assumes native `import.meta.url` / `path`;
  // bundling breaks with ERR_INVALID_ARG_TYPE (URL vs string) during `exec`.
  //
  // OTel / HyperDX use dynamic requires and optional peer deps (Jaeger, winston, etc.).
  // Keeping them external avoids webpack "Critical dependency" / "Can't resolve" noise and
  // matches how Node loads these packages at runtime (`server/tracing/sdk.ts`).
  serverExternalPackages: [
    "redis",
    "@electric-sql/pglite",
    // pgvector for PGlite resolves its `vector.tar.gz` bundle from `import.meta.url`.
    "@electric-sql/pglite-pgvector",
    "@hyperdx/node-opentelemetry",
    "@opentelemetry/sdk-node",
    "@opentelemetry/sdk-trace-base",
    // bge-small embedding stack: ships a prebuilt onnxruntime-node native .so.
    // Must stay external so it's loaded from node_modules at runtime (via the
    // lazy dynamic import in server/engine/memory/embedding/embed.ts) instead of
    // being bundled — bundling the native binary breaks `next build`.
    "@huggingface/transformers",
    "onnxruntime-node",
    // Same reason as onnxruntime-node: `@resvg/resvg-js` resolves a prebuilt
    // `resvgjs.<platform>.node` through napi's platform-package indirection.
    // Webpack cannot follow that (it is a runtime `require` of a native binary),
    // and bundling it breaks `next build`. Loaded lazily by
    // `server/role-avatar-png.ts`, so it stays out of every other server path.
    "@resvg/resvg-js",
    // Chromium is launched by the server-side wireframe capture pool. Keep its
    // executable lookup and browser transport in the installed production
    // package rather than bundling them into a route chunk.
    "playwright",
  ],
  // Embed paths carry bearer capabilities. GitHub App and OAuth callbacks carry
  // single-use codes and state, so these paths stay out of the dev request log.
  logging: {
    incomingRequests: {
      ignore: [
        /^\/embed(?:\/|$)/,
        ...GITHUB_APP_CALLBACK_PATHS.map(
          (path) => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[/?#]|$)`),
        ),
        /^\/api\/auth\/callback(?:\/|$)/,
      ],
    },
  },
  // `/` has no page. The router answers with a 307 before any render or
  // session read.
  redirects() {
    return Promise.resolve([{ source: "/", destination: "/home", permanent: false }]);
  },
  headers() {
    // A later rule's header replaces an earlier one's, so the wireframe
    // capture keeps its own CSP below. `/embed` sets its headers in proxy.ts.
    return Promise.resolve([
      { source: APP_PAGE_HEADER_SOURCE, headers: [...APP_PAGE_FRAME_HEADERS] },
      {
        source: "/internal/wireframe-capture/:token",
        headers: [
          { key: "Cache-Control", value: "private, no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
          },
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          },
        ],
      },
    ]);
  },
};

export default nextConfig;
