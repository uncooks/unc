import { registerExternalWorkKind } from "@/server/external-failure/registry";

// Preparation and once-only review admission have no durable work rows of their own.
for (const kind of ["forge_repository_id_repair", "forge_review_request"]) {
  registerExternalWorkKind(kind, {
    settleOutstanding: () => Promise.resolve(),
    unblock: () => Promise.resolve(),
    lockUnblockOwners: () => Promise.resolve({ locked: [], skipped: [] }),
  });
}
