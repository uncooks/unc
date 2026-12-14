import { getRequestTenant } from "@/server/routing/request-tenant";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import { Providers } from "@/components/providers";
import { TenantHostProvider } from "@/contexts/tenant-host";
import { EMBED_NONCE_HEADER } from "@/lib/embed-security";
import { getSessionCached, getViewerCached } from "@/server/auth/session";
import { DEFAULT_UI_PREFS, normalizeUiPrefs } from "@/lib/ui-theme";
import "./globals.css";

// Root layout reads the session + DB uiPrefs on every render, so opt out of
// static prerendering — otherwise `next build` tries to prerender
// `/_not-found` (which goes through this layout) at build time, before
// instrumentation.ts has attached the E2E in-memory DB, and getDb() throws.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "unc",
  description: "unc — agent orchestration system",
  // No app page belongs in search results: most sit behind sign-in, and the
  // rest (claim, invitations, password reset) carry single-use tokens. The
  // public pages, landing and docs, are static files served apart from the app.
  robots: { index: false, follow: false },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "unc",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#ffffff",
  // Fill edge-to-edge instead of letterboxing inside the safe area on notched
  // devices in landscape (also applies to the installed PWA). Elements that
  // touch the screen edges add `env(safe-area-inset-*)` padding themselves.
  viewportFit: "cover",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The Slack review embed runs without a session in a Slack iframe. The proxy
  // sets this header only on the embed path and strips it everywhere else, so
  // the embed gets a bare document: no cookie read, no app providers, and no
  // inline script that lacks the CSP nonce.
  if ((await headers()).get(EMBED_NONCE_HEADER)) {
    const defaults = normalizeUiPrefs(DEFAULT_UI_PREFS);
    return (
      <html lang="en" data-theme={defaults.theme} className="h-full">
        <body className="min-h-full flex flex-col">{children}</body>
      </html>
    );
  }

  // `<html>` only lives here (the root layout), so the theme/dark attributes
  // must be resolved and applied at this level for true no-flash SSR.
  // See the `ui-theme` design-token foundation.
  const session = await getSessionCached();
  const tenant = await getRequestTenant();
  const { theme, darkMode, chatVerbose } = session
    ? (await getViewerCached(session.user.id)).prefs
    : normalizeUiPrefs(DEFAULT_UI_PREFS);

  return (
    <html
      lang="en"
      suppressHydrationWarning
      data-theme={theme}
      // An explicit "true"/"false", never presence: the client reads this
      // before the first socket connects, and a missing attribute is
      // indistinguishable from "not yet stamped" — which would silently pin
      // every viewer to the default forever.
      data-chat-verbose={chatVerbose ? "true" : "false"}
      // Only hard-set `.dark` for an explicit dark preference. `light`/`system`
      // are left to next-themes' blocking script (seeded with `darkMode` below)
      // so it can resolve `system` before paint without a hydration mismatch.
      className={`h-full${darkMode === "dark" ? " dark" : ""}`}
    >
      {/* No `bg-background` utility here. globals.css's `@layer base { body }`
          paints body with the shorthand `background: var(--background)`, all
          three radial layers plus the flat `--shell` colour. The utility only
          sets `background-color` to `--shell`, which that rule already
          covers. */}
      <body className="min-h-full flex flex-col">
        {/* Hides the iOS 26+ top-edge blur in the installed app, see
            `.ios-top-edge` in globals.css. */}
        <div aria-hidden="true" className="ios-top-edge" />
        <TenantHostProvider {...tenant}>
          <Providers defaultDarkMode={darkMode} publicOrigin={tenant.policy.canonicalOrigin}>
            {children}
          </Providers>
        </TenantHostProvider>
      </body>
    </html>
  );
}
