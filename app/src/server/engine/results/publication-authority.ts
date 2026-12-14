import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  lockRoutingAuthorityFences,
  type RoutingAuthorityFence,
} from "@/server/integrations/routing/access-fence";
import {
  getResultDocumentPublicationProvider,
  type ResultDocumentPublicationAdmission,
  type ResultDocumentPublicationParticipants,
} from "./document-publication";
import { ResultReviewPreparationStaleError } from "../validation-cancellation-errors";

export interface PreparedResultPublicationAuthority {
  admission: ResultDocumentPublicationAdmission;
  phase: "first_admission" | "consumed_resume";
  fingerprint: string;
  participants?: ResultDocumentPublicationParticipants;
}
const held = new WeakMap<Tx, Set<string>>();
const key = (input: PreparedResultPublicationAuthority) =>
  hashTaskStatePayload({ ...input, participants: input.participants?.identity });
export async function prepareResultPublicationAuthority(
  db: AppDb | Tx,
  admission: ResultDocumentPublicationAdmission,
): Promise<PreparedResultPublicationAuthority> {
  const prepared = await getResultDocumentPublicationProvider(
    admission.publication.provider,
  ).prepare(db, admission);
  return {
    admission,
    fingerprint: prepared.fingerprint,
    phase: prepared.phase,
    ...(prepared.participants ? { participants: prepared.participants } : {}),
  };
}
/** Dispatcher preparation contributes this complete prefix before cancellation/task owners. */
export async function resultPublicationAuthorityFences(
  db: AppDb | Tx,
  input: PreparedResultPublicationAuthority,
): Promise<RoutingAuthorityFence[]> {
  const prepared = await getResultDocumentPublicationProvider(
    input.admission.publication.provider,
  ).prepare(db, input.admission);
  if (prepared.phase !== input.phase)
    throw new ResultReviewPreparationStaleError(
      `Result publication moved from ${input.phase} to ${prepared.phase} since it was prepared`,
    );
  if (prepared.fingerprint !== input.fingerprint)
    throw new ResultReviewPreparationStaleError(
      "Result publication content changed since it was prepared",
    );
  if (prepared.participants?.identity !== input.participants?.identity)
    throw new ResultReviewPreparationStaleError(
      "Result publication participants changed since it was prepared",
    );
  const identity = key(input);
  return [
    ...prepared.fences,
    {
      identity: { authorityKind: "~~result_publication_ready", lockOwner: identity, projectId: "" },
      acquire(tx) {
        const keys = held.get(tx) ?? new Set<string>();
        keys.add(identity);
        held.set(tx, keys);
        return Promise.resolve();
      },
    },
  ];
}
export async function prelockResultPublicationAuthority(
  tx: Tx,
  input: PreparedResultPublicationAuthority,
): Promise<void> {
  await prelockResultPublicationParticipants(tx, input);
  if (!held.get(tx)?.has(key(input)))
    await lockRoutingAuthorityFences(tx, await resultPublicationAuthorityFences(tx, input));
}
/** Root-only, before account/provider ownership. */
export async function prelockResultPublicationParticipants(
  tx: Tx,
  input: PreparedResultPublicationAuthority,
): Promise<void> {
  await input.participants?.beforeAuthority(tx);
}

/** Extra source owners are acquired without waiting after the canonical host prefix. */
export async function recheckResultPublicationParticipants(
  tx: Tx,
  input: PreparedResultPublicationAuthority,
): Promise<void> {
  await input.participants?.afterAuthority(tx);
}

export function assertResultPublicationAuthorityHeld(
  tx: Tx,
  input: PreparedResultPublicationAuthority,
): void {
  if (!held.get(tx)?.has(key(input)))
    throw new ResultReviewPreparationStaleError(
      `This transaction does not hold the ${input.admission.publication.provider} Result publication lock; retry`,
    );
}
