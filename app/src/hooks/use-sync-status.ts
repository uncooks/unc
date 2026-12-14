"use client";

import { useSyncExternalStore } from "react";
import { getServerSyncStatus, getSyncStatus, subscribeSyncStatus } from "@/lib/sync-status";

export function useSyncStatus() {
  return useSyncExternalStore(subscribeSyncStatus, getSyncStatus, getServerSyncStatus);
}
