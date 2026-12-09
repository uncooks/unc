"use client";

import { useEffect, useState } from "react";
import { reachabilityFetch, subscribeOnline } from "@/lib/server-reachability";

/**
 * The server's own view of its public origin, which no tRPC procedure carries:
 * every Slack callback URL and the manifest that holds them are built from it,
 * and a browser-derived origin would silently produce URLs Slack can never
 * reach. Read from `/api/health` on mount and on online recovery until a
 * valid response arrives; `null` means artifact controls are unavailable.
 */
export interface ServerHealth {
  status: "ok";
  externalPublicOrigin: string | null;
  externalPublicOriginConfigured: boolean;
}

export function useServerHealth(): ServerHealth | null {
  const [health, setHealth] = useState<ServerHealth | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let resolved = false;
    function read() {
      if (resolved || controller.signal.aborted) return;
      void reachabilityFetch("/api/health", { cache: "no-store", signal: controller.signal })
        .then(async (response) =>
          response.ok ? (response.json() as Promise<Partial<ServerHealth> | null>) : null,
        )
        .then((value) => {
          if (
            !controller.signal.aborted &&
            !resolved &&
            typeof value === "object" &&
            value !== null &&
            "status" in value &&
            value.status === "ok" &&
            "externalPublicOrigin" in value &&
            (typeof value.externalPublicOrigin === "string" ||
              value.externalPublicOrigin === null) &&
            "externalPublicOriginConfigured" in value &&
            typeof value.externalPublicOriginConfigured === "boolean"
          ) {
            resolved = true;
            setHealth({
              status: "ok",
              externalPublicOrigin: value.externalPublicOrigin,
              externalPublicOriginConfigured: value.externalPublicOriginConfigured,
            });
          }
        })
        .catch(() => undefined);
    }
    const unsubscribe = subscribeOnline(read);
    read();
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, []);

  return health;
}
