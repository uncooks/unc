export class ExternalAdmissionSupersededError extends Error {
  constructor(readonly reason: "owner" | "credential" | "key") {
    super(`External admission superseded: ${reason}`);
    this.name = "ExternalAdmissionSupersededError";
  }
}

import type { JsonObject } from "@/lib/json-value";
export type ExternalSystem =
  | "github"
  | "gitlab"
  | "slack"
  | "outgoing_webhook"
  | "email"
  | "web_push"
  | "mcp"
  | "git"
  | "storage";
export type ExternalDisposition =
  | "access"
  | "unit"
  | "transient"
  | "ambiguous"
  | "wait"
  | "unknown";
export interface ExternalCauseKey {
  /** NULL denotes instance-level storage, email or push-origin work. */
  accountId: string | null;
  system: ExternalSystem;
  scopeKey: string;
  /** Registered audit work kind followed by the exact external operation. */
  workKind: string;
  credentialKey: string;
}
export interface ClassifiedExternalFailure {
  disposition: ExternalDisposition;
  errorClass: string;
  httpStatus: number | null;
  /** Fixed policy text, never provider-owned request/response content. */
  message: string;
  hint: string | null;
}
/** Captured repository identity; slow URL canonicalization must verify this provenance. */
export interface ExternalRepositoryScope {
  projectId: string;
  remoteId: string;
  accountId: string;
  provider: "github" | "gitlab";
  canonicalUrl: string;
  remoteScopeGeneration: string;
  forgeRepoId: string | null;
}
export interface ExternalClearResult {
  outcome: "healthy_noop" | "cleared" | "stale";
}
export interface ExternalAdmission {
  key: ExternalCauseKey;
  causeId: string | null;
  observedFailure: boolean;
  now: Date;
  pendingUnblock: boolean;
  /** Owner metadata captured by the same fresh admission statement. */
  rowContext?: JsonObject;
  rowFirstFailedAt?: Date | null;
  repositoryScope?: ExternalRepositoryScope;
  /** Ordered matching remote identities; an empty URL witness is valid. */
  repositoryWitness?: readonly ExternalRepositoryScope[];
  projectId?: string | null;
  integrationId?: string | null;
  credentialEpoch: number;
  episode: number;
  failureRevision: number;
  firstFailedAt: Date | null;
  blockedAt: Date | null;
  resetAt: Date | null;
  blocked: boolean;
}
export interface ExternalFailureReport {
  admission: ExternalAdmission;
  failure: ClassifiedExternalFailure;
}
export type ExternalSuccess = ExternalAdmission;
export interface ExternalWorkOwner {
  /** Persisted owner table name (for example task_effects), not the cause operation. */
  workKind: string;
  workId: string;
  taskId?: string | null;
  projectId?: string | null;
}
