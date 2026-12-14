"use client";

import { createAuthClient } from "better-auth/react";

export const authClient = createAuthClient({
  baseURL: typeof window === "undefined" ? undefined : window.location.origin,
  basePath: "/api/auth",
  plugins: [],
});

/** Password sign-in completes cache cleanup and return-path navigation in the form. */
export const passwordAuthClient = createAuthClient({
  baseURL: typeof window === "undefined" ? undefined : window.location.origin,
  basePath: "/api/auth",
  disableDefaultFetchPlugins: true,
  plugins: [],
});
