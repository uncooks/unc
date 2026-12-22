"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  CancelledError,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { trpc } from "@/components/providers";
import { readRepositorySignal, useRepositorySignal } from "@/lib/repository-signal-generation";
import {
  repositoryReadHash,
  repositoryReadQueryKey,
  repositoryReadWitness,
} from "@/lib/repository-read-witness";
import type { RepositorySetup } from "@/lib/task-repository-pair";

/** A cancelled read is re-asked; a repeatedly cancelled one is an error. */
const CANCELLED_READ_ATTEMPTS = 3;

/**
 * A read that must reach the server: any request in flight started before
 * this call is cancelled first, and a cached answer is never reused.
 *
 * It counts only once the cache recorded a real answer for `queryKey` after
 * it started. A read canceled by another caller resolves with the cached data
 * and records none: it is asked again, joining the read in flight instead of
 * canceling it, and fails as canceled once the attempts are spent.
 */
export async function freshRead<T>(
  client: QueryClient,
  queryKey: QueryKey,
  cancel: () => Promise<void>,
  read: () => Promise<T>,
): Promise<T> {
  const witness = repositoryReadWitness(client);
  const hash = repositoryReadHash(queryKey);
  await cancel();
  const before = witness.successSeq(hash);
  for (let attempt = 1; ; attempt += 1) {
    try {
      const value = await read();
      if (witness.successSeq(hash) > before) return value;
    } catch (error) {
      if (!(error instanceof CancelledError)) throw error;
    }
    if (attempt >= CANCELLED_READ_ATTEMPTS) throw new CancelledError();
  }
}

interface ScopeState {
  scope: string;
  /** The last answer, shown unconfirmed while the setup is read again. */
  lastAnswer: RepositorySetup | undefined;
  failed: boolean;
  errorAt: number;
  dataAt: number;
}

/**
 * The task's repository setup and whether it is confirmed: loaded without
 * error, not behind the task card the page shows, and answered by a read
 * asked after the last repository signal for the project. An unconfirmed
 * setup still renders, but nothing scoped to it (branch checks, file trees,
 * file links) is trusted.
 *
 * Its local state is scoped to the task, so a caller that is not keyed by
 * task (the sidebar) never carries one task's answer or failure to another.
 */
export function useTaskRepositorySetup(input: {
  projectId: string;
  taskId: string;
  /** The card revision the page shows; a newer one than the setup's refetches it. */
  cardVersion: number | null | undefined;
  /** False while there is no task to read (a caller mounted outside a task). */
  enabled?: boolean;
}) {
  const { projectId, taskId, cardVersion } = input;
  const enabled = input.enabled ?? true;
  const utils = trpc.useUtils();
  const client = useQueryClient();
  const witness = repositoryReadWitness(client);
  const key = useMemo(() => ({ projectId, taskId }), [projectId, taskId]);
  const scope = `${projectId}:${taskId}`;
  const queryKey = useMemo(() => repositoryReadQueryKey("task.repositorySetup", key), [key]);
  const hash = useMemo(() => repositoryReadHash(queryKey), [queryKey]);
  const query = trpc.task.repositorySetup.useQuery(key, {
    enabled,
    placeholderData: (previous: RepositorySetup | undefined, previousQuery) =>
      previousQuery?.queryHash === hash ? previous : undefined,
  });

  // A failed read, mounted or imperative, leaves the setup unverified until a
  // later read succeeds. A reset or a read still pending keeps it so: until
  // then the pair on screen is held, and nothing writes it. A reset clears
  // the cached answer while it is read again, and that read may fail: either
  // way the last answer stays on screen, unconfirmed, until a read succeeds.
  // Only the task shown now keeps a scope: another task starts afresh.
  const [scopes] = useState(() => new Map<string, ScopeState>());
  let seen = scopes.get(scope);
  if (!seen) {
    scopes.clear();
    seen = {
      scope,
      lastAnswer: undefined,
      failed: query.isError,
      errorAt: query.errorUpdatedAt,
      dataAt: query.dataUpdatedAt,
    };
    scopes.set(scope, seen);
  }
  if (query.data !== undefined && !query.isPlaceholderData) seen.lastAnswer = query.data;
  const data = query.data ?? seen.lastAnswer;
  const [, setVerified] = useState(0);
  if (seen.errorAt !== query.errorUpdatedAt || seen.dataAt !== query.dataUpdatedAt) {
    const failedNow = seen.errorAt !== query.errorUpdatedAt && query.isError;
    const answeredNow =
      seen.dataAt !== query.dataUpdatedAt &&
      query.data !== undefined &&
      !query.isPlaceholderData &&
      !query.isError;
    seen.errorAt = query.errorUpdatedAt;
    seen.dataAt = query.dataUpdatedAt;
    if (answeredNow) seen.failed = false;
    else if (failedNow) seen.failed = true;
  }
  const failed = seen.failed;
  const fetching = query.fetchStatus === "fetching";

  const signal = useRepositorySignal(projectId);
  // The generation a real answer was asked under, for every consumer of the
  // cache: the realtime reset refetches after a signal, this hook never does.
  const confirmedGen = useSyncExternalStore(
    witness.subscribe,
    () => witness.confirmedGen(hash),
    () => -1,
  );

  const cardBehind = data !== undefined && cardVersion != null && cardVersion > data.cardChangeSeq;
  const liveCard = useRef(cardVersion);
  useLayoutEffect(() => {
    liveCard.current = cardVersion;
  }, [cardVersion]);
  /** Whether the card the page shows now is newer than a setup's revision. */
  const cardAhead = useCallback(
    (cardChangeSeq: number) => liveCard.current != null && liveCard.current > cardChangeSeq,
    [],
  );
  useEffect(() => {
    // One refetch per query and card revision, by the first consumer to see it.
    if (!enabled || !cardBehind || witness.requestedCard(hash) === cardVersion) return;
    witness.requestCard(hash, projectId, cardVersion);
    void utils.task.repositorySetup.invalidate(key);
  }, [enabled, cardBehind, cardVersion, hash, key, projectId, utils, witness]);

  // Read after the last repository signal, without error: the project's mode
  // and remotes are current. Confirmed also needs the task's own revision.
  // A failed refetch keeps the last answer on screen, but not editable.
  const current =
    enabled &&
    query.data !== undefined &&
    !query.isPlaceholderData &&
    !query.isError &&
    !failed &&
    confirmedGen >= signal;
  const confirmed = current && !cardBehind;
  // Held: the setup on screen is unverified, or was read before the latest
  // repository signal, from the signal itself on (the cache may still hold
  // the older answer for a moment).
  const held = failed || (data !== undefined && confirmedGen < signal);

  /** Read the setup from the server now, for a write or for Go. */
  const fetchFresh = useCallback(async () => {
    const latch = (failedNow: boolean) => {
      // A read finishing after the caller moved to another task says nothing
      // about the task shown now.
      const asked = scopes.get(scope);
      if (!asked) return;
      asked.failed = failedNow;
      setVerified((count) => count + 1);
    };
    try {
      const setup = await freshRead(
        client,
        queryKey,
        () => utils.task.repositorySetup.cancel(key),
        () => utils.task.repositorySetup.fetch(key, { staleTime: 0 }),
      );
      latch(false);
      return setup;
    } catch (error) {
      latch(true);
      throw error;
    }
  }, [client, key, queryKey, scope, scopes, utils, setVerified]);
  /** Read the setup again after a failure; true once a read succeeded. */
  const retry = useCallback(
    () =>
      fetchFresh().then(
        () => true,
        () => false,
      ),
    [fetchFresh],
  );
  /** Whether the setup is held now, before a render shows it. */
  const isHeld = useCallback(
    () =>
      scopes.get(scope)?.failed === true ||
      readRepositorySignal(projectId) > witness.confirmedGen(hash),
    [hash, projectId, scope, scopes, witness],
  );
  const readSignal = useCallback(() => readRepositorySignal(projectId), [projectId]);
  /** The setup in the cache now, which a render may not show yet. */
  const readCached = useCallback(() => utils.task.repositorySetup.getData(key), [key, utils]);
  // A conflict refresh invalidates only local readiness. Check the exact
  // cached answer at activation too, before React updates the editor.
  const fileLinkCurrent = useCallback(() => {
    const state = client.getQueryState(queryKey);
    return (
      !isHeld() &&
      state?.status === "success" &&
      !state.isInvalidated &&
      state.fetchStatus === "idle" &&
      state.data === data
    );
  }, [client, queryKey, isHeld, data]);

  return {
    fileLinkCurrent,
    data,
    current,
    confirmed,
    failed,
    held,
    isHeld,
    fetching,
    /** Read the setup again after a failure, without waiting for Go. */
    retry,
    cardAhead,
    fetchFresh,
    readCached,
    readSignal,
  };
}
