"use client";

import { createContext, useContext, type ReactNode } from "react";

/** The signed-in user, as resolved on the server for this request. */
export interface Viewer {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

const ViewerContext = createContext<Viewer | null>(null);

/**
 * Publishes the signed-in user to the `(app)` tree.
 *
 * The alternative — `authClient.useSession()` in each consumer — costs a
 * `/api/auth/get-session` round-trip that cannot even begin until the bundle has
 * downloaded and hydrated, to re-learn what the `(app)` layout already resolved
 * during SSR. Seeding it from the server instead means the name is correct in
 * the first painted frame, with no request at all.
 *
 * The layout resolves this per request with no session cookie cache in play, so
 * the values are read fresh from the DB and a rename shows up on the next
 * server render — `ProfileSection` already triggers one.
 */
export function ViewerProvider({ value, children }: { value: Viewer; children: ReactNode }) {
  return <ViewerContext.Provider value={value}>{children}</ViewerContext.Provider>;
}

/**
 * The signed-in user. `null` outside `(app)` — every route inside it is behind
 * the layout's session redirect, so a `null` there means the provider is
 * missing, not that the viewer is signed out.
 */
export function useViewer(): Viewer | null {
  return useContext(ViewerContext);
}
