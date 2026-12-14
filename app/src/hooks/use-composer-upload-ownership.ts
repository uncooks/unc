"use client";

import { useEffect, useMemo } from "react";
import { TRPCClientError } from "@trpc/client";
import { trpc } from "@/components/providers";
import { ComposerUploadOwnership, type OwnershipStorage } from "@/lib/composer-upload-ownership";

const browserStorage: OwnershipStorage = {
  get: (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key, value) => {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Without storage ownership lasts for this page only.
    }
  },
  remove: (key) => {
    try {
      localStorage.removeItem(key);
    } catch {
      // Nothing to remove.
    }
  },
};

const pageValues = new Map<string, string>();

/** Lives as long as the tab, like the in-memory drafts it guards. */
export const pageOwnershipStorage: OwnershipStorage = {
  get: (key) => pageValues.get(key) ?? null,
  set: (key, value) => {
    pageValues.set(key, value);
  },
  remove: (key) => {
    pageValues.delete(key);
  },
};

/**
 * The uploads one field or form created, keyed by `key`. `local` storage
 * survives a reload, for drafts that do (chat, setup); `page` storage lasts
 * as long as the tab, for drafts held in memory. Null until there is a key
 * (the manager chat before its task exists).
 */
export function useComposerUploadOwnership(
  key: string | null,
  options: { storage?: "local" | "page" } = {},
): ComposerUploadOwnership | null {
  const remove = trpc.upload.delete.useMutation();
  const utils = trpc.useUtils();
  const storage = options.storage === "page" ? pageOwnershipStorage : browserStorage;
  const ownership = useMemo(
    () =>
      key === null ? null : new ComposerUploadOwnership(key, storage, () => Promise.resolve([])),
    [key, storage],
  );
  useEffect(() => {
    ownership?.setDeleteUploads(async (ids) => {
      const deleted: string[] = [];
      for (const id of ids) {
        try {
          await remove.mutateAsync({ id });
          deleted.push(id);
        } catch (error) {
          // Already gone or provider-owned: nothing left to delete. Anything
          // else stays owned and the next settle retries it.
          if (error instanceof TRPCClientError) {
            const code = (error.data as { code?: string } | undefined)?.code;
            if (code === "NOT_FOUND" || code === "CONFLICT") deleted.push(id);
          }
        }
      }
      if (deleted.length > 0) void utils.upload.list.invalidate();
      return deleted;
    });
  });
  return ownership;
}
