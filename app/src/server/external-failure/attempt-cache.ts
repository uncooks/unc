import type { ExternalAdmission, ExternalCauseKey, ExternalWorkOwner } from "./types";
import { externalCauseKeyIdentity } from "./predicates";

export interface ExternalAttemptIdentity {
  key: ExternalCauseKey;
  owner?: ExternalWorkOwner;
  leaseToken: string;
  generation?: string | number;
  credentialFingerprint: string;
  intent?: string;
}
export interface ExternalAttemptCache {
  readonly entries: Map<string, Promise<ExternalAdmission>>;
}
const invalidators = Symbol.for("unc.external-failure.admission-invalidators");
type CachedAdmission = ExternalAdmission & { [invalidators]?: Set<() => void> };
export function createExternalAttemptCache(): ExternalAttemptCache {
  return { entries: new Map() };
}
function identityKey(identity: ExternalAttemptIdentity): string {
  return JSON.stringify([
    externalCauseKeyIdentity(identity.key),
    identity.owner?.workKind,
    identity.owner?.workId,
    identity.owner?.taskId,
    identity.owner?.projectId,
    identity.intent,
    identity.leaseToken,
    identity.generation,
    identity.credentialFingerprint,
  ]);
}
export function invalidateExternalAttempt(
  cache: ExternalAttemptCache,
  identity: ExternalAttemptIdentity,
): void {
  cache.entries.delete(identityKey(identity));
}
/** Invalidation metadata lives on the attempt-owned object; there is no global admission cache. */
export function invalidateExternalAdmission(admission: ExternalAdmission): void {
  const callbacks = (admission as CachedAdmission)[invalidators];
  for (const invalidate of callbacks ?? []) invalidate();
  callbacks?.clear();
}
export function acquireExternalAdmission(
  cache: ExternalAttemptCache,
  identity: ExternalAttemptIdentity,
  load: () => Promise<ExternalAdmission>,
): Promise<ExternalAdmission> {
  const key = identityKey(identity);
  const existing = cache.entries.get(key);
  if (existing) return existing;
  const pending = Promise.resolve()
    .then(load)
    .then((admission) => {
      if (externalCauseKeyIdentity(admission.key) !== externalCauseKeyIdentity(identity.key)) {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
        throw new Error("External attempt credential identity changed");
      }
      const tagged = admission as CachedAdmission;
      if (!tagged[invalidators])
        Object.defineProperty(tagged, invalidators, { value: new Set<() => void>() });
      tagged[invalidators]?.add(() => {
        if (cache.entries.get(key) === pending) cache.entries.delete(key);
      });
      return admission;
    })
    .catch((error) => {
      if (cache.entries.get(key) === pending) cache.entries.delete(key);
      throw error;
    });
  cache.entries.set(key, pending);
  return pending;
}
