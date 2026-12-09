import { vi } from "vitest";
import { ComposerUploadOwnership, type OwnershipStorage } from "@/lib/composer-upload-ownership";

export const UPLOAD_A = "11111111-1111-4111-8111-111111111111";
export const UPLOAD_B = "22222222-2222-4222-8222-222222222222";
export const UPLOAD_C = "33333333-3333-4333-8333-333333333333";

export const uploadPill = (id: string) => `[file](upload://${id})`;

/** Ownership over in-memory storage, with the delete call recorded. */
export function memoryOwnership(key = "owner") {
  const values = new Map<string, string>();
  const storage: OwnershipStorage = {
    get: (name) => values.get(name) ?? null,
    set: (name, value) => values.set(name, value),
    remove: (name) => values.delete(name),
  };
  const deleteUploads = vi.fn((ids: readonly string[]) => Promise.resolve(ids));
  const ownership = new ComposerUploadOwnership(key, storage, deleteUploads);
  const deleted = () => deleteUploads.mock.calls.flatMap(([ids]) => [...ids]);
  return { ownership, deleteUploads, deleted };
}

/** Lets every queued microtask, and the settle they chain, run. */
export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}
