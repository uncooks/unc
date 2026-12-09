import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import type { AppDb } from "@/server/db/client";
import type { ResultDocumentPublicationRef } from "@/server/db/json-types";
import type { RoutingAuthorityFence } from "@/server/integrations/routing/access-fence";
import type { Tx } from "@/server/task-state/tx";

import { ResultDocumentPublicationError } from "./document-publication-error";

export type { ResultDocumentPublicationRef } from "@/server/db/json-types";

/** Constructed by an authenticated entrypoint, not parsed from an arbitrary request body. */
export type ResultDocumentPublicationSurface =
  | { kind: "web"; actorUserId: string }
  | {
      kind: "card";
      actorUserId: string;
      projectionId: string;
      generation: number;
      sourceChannelId: string;
      installationId: string;
    }
  | {
      kind: "embed";
      actorUserId: string;
      capabilityId: string;
      projectionId: string;
      generation: number;
    };
export interface ResultDocumentPublicationChoicesInput {
  taskId: string;
  resultId: string;
  attemptId: string;
  authenticatedSurface: ResultDocumentPublicationSurface;
  requestNonce: string;
}
export interface ResultDocumentPublicationChoice {
  documentPublication: ResultDocumentPublicationRef;
  label: string;
  confirmationCopyVersion: string;
  expiresAt: Date;
  requiresConfirmation: boolean;
  confirmationText: string;
  documents: readonly { documentId: string; title: string }[];
}
/** Trusted provider-owned participants; callers never supply an authority witness. */
export interface ResultDocumentPublicationParticipants {
  identity: string;
  beforeAuthority(tx: Tx): Promise<void>;
  afterAuthority(tx: Tx): Promise<void>;
}
export interface ResultDocumentPublicationPreparation {
  participants?: ResultDocumentPublicationParticipants;
  fingerprint: string;
  fences: readonly RoutingAuthorityFence[];
}
export interface ResultDocumentPublicationAdmissionPreparation extends ResultDocumentPublicationPreparation {
  phase: "first_admission" | "consumed_resume";
}
export interface ResultDocumentPublicationAdmission {
  taskId: string;
  resultId: string;
  attemptId: string;
  actorUserId: string;
  commandId: string;
  publication: ResultDocumentPublicationRef;
}
export interface ResultDocumentAppliedRevision {
  documentId: string;
  documentProjectId: string;
  revisionId: string;
}
export interface ResultDocumentPublicationManagementInput {
  taskId: string;
  actorUserId: string;
  publication: ResultDocumentPublicationRef;
}
export interface ResultDocumentPublicationControls {
  canRetry: boolean;
  failureReason: string | null;
}
export interface ResultDocumentPublicationProvider {
  provider: string;
  /** Read-only original-request ownership; independent of acceptance attribution. */
  readControls?(
    db: AppDb | Tx,
    input: ResultDocumentPublicationManagementInput,
  ): Promise<ResultDocumentPublicationControls>;
  /** Root-only retry of the same frozen intent, never a replacement selection. */
  retry?(
    db: AppDb,
    input: ResultDocumentPublicationManagementInput,
  ): Promise<{ requeuedDocuments: number }>;
  /**
   * The part of `readOptions` no member or destination changes: whether the
   * attempt's documents could be published at all. A shared surface (the
   * Slack card) offers Publish on it and leaves the rest to the press.
   */
  documentsPublishable(
    db: AppDb | Tx,
    input: { taskId: string; attemptId: string },
  ): Promise<boolean>;
  readOptions(
    db: AppDb | Tx,
    input: { taskId: string; attemptId: string; actorUserId: string; sourceChannelId?: string },
  ): Promise<{ key: string; label: string; requiresConfirmation: boolean }[]>;
  /** Read-only discovery; returned fences participate in the existing sorted owner prefix. */
  prepareChoices(
    db: AppDb | Tx,
    input: ResultDocumentPublicationChoicesInput,
  ): Promise<ResultDocumentPublicationPreparation>;
  /** Caller already holds the prepared authority and task prefix. Never open a root transaction. */
  createChoicesInTransaction(
    tx: Tx,
    input: ResultDocumentPublicationChoicesInput,
    preparedFingerprint: string,
  ): Promise<ResultDocumentPublicationChoice[]>;
  createChoices(
    db: AppDb,
    input: ResultDocumentPublicationChoicesInput,
  ): Promise<ResultDocumentPublicationChoice[]>;
  prepare(
    db: AppDb | Tx,
    input: ResultDocumentPublicationAdmission,
  ): Promise<ResultDocumentPublicationAdmissionPreparation>;
  authorizeAndConsume(
    tx: Tx,
    input: ResultDocumentPublicationAdmission & { fingerprint: string },
    // Only review.ts acceptance defers to its locked proposal gate before publication effects.
    options?: { deferBaseCheckToResultGate: true },
  ): Promise<void>;
  /** Append-only applied-revision demand; no earlier authority locks or remote I/O. */
  armApplied(
    tx: Tx,
    input: {
      taskId: string;
      attemptId: string;
      publication: ResultDocumentPublicationRef;
      revisions: readonly ResultDocumentAppliedRevision[];
    },
  ): Promise<void>;
}
const providers = new Map<string, ResultDocumentPublicationProvider>();
export function registerResultDocumentPublicationProvider(
  provider: ResultDocumentPublicationProvider,
): void {
  if (!provider.provider || providers.has(provider.provider))
    throw new Error("Duplicate or empty Result document publication provider");
  providers.set(provider.provider, provider);
}
export function getResultDocumentPublicationProvider(
  provider: string,
): ResultDocumentPublicationProvider {
  ensureRoutingProviders();
  const registered = providers.get(provider);
  if (!registered)
    throw new ResultDocumentPublicationError(
      `Result document publication provider ${provider} is not supported`,
    );
  return registered;
}
export function listResultDocumentPublicationProviders(): readonly ResultDocumentPublicationProvider[] {
  ensureRoutingProviders();
  return [...providers.values()];
}
export async function prepareResultDocumentPublicationChoices(
  db: AppDb,
  provider: string,
  input: ResultDocumentPublicationChoicesInput,
): Promise<ResultDocumentPublicationChoice[]> {
  return getResultDocumentPublicationProvider(provider).createChoices(db, input);
}

export async function readResultDocumentPublicationControls(
  db: AppDb | Tx,
  input: ResultDocumentPublicationManagementInput,
): Promise<ResultDocumentPublicationControls> {
  ensureRoutingProviders();
  const provider = providers.get(input.publication.provider);
  return (
    provider?.readControls?.(db, input) ?? {
      canRetry: false,
      failureReason: null,
    }
  );
}
