"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CancelledError, keepPreviousData } from "@tanstack/react-query";
import { trpc } from "@/components/providers";
import { readRepositorySignal, useRepositorySignal } from "@/lib/repository-signal-generation";

/** A cancelled read is re-asked; a repeatedly cancelled one is an error. */
const CANCELLED_READ_ATTEMPTS = 3;

/**
 * A read that must reach the server: any request in flight started before
 * this call is cancelled first, and a cached answer is never reused.
 */
export async function freshRead<T>(
  cancel: () => Promise<void>,
  read: () => Promise<T>,
): Promise<T> {
  await cancel();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof CancelledError) || attempt >= CANCELLED_READ_ATTEMPTS) throw error;
    }
  }
}

/**
 * The task's repository setup and whether it is confirmed: loaded without
 * error, not behind the task card the page shows, and read after the last
 * repository signal for the project. An unconfirmed setup still renders, but
 * nothing scoped to it (branch checks, file trees, file links) is trusted.
 * Mount it once per task (key the caller by task).
 */
export function useTaskRepositorySetup(input: {
  projectId: string;
  taskId: string;
  /** The card revision the page shows; a newer one than the setup's refetches it. */
  cardVersion: number | null | undefined;
}) {
  const { projectId, taskId, cardVersion } = input;
  const utils = trpc.useUtils();
  const key = useMemo(() => ({ projectId, taskId }), [projectId, taskId]);
  // A realtime reset must not unmount an open editor: the last answer stays on
  // screen, unconfirmed, until the new one arrives. Callers mount this hook
  // per task, so the previous answer is always this task's.
  const query = trpc.task.repositorySetup.useQuery(key, { placeholderData: keepPreviousData });
  // A reset (reconnect, repository change) clears the cached answer while it
  // is read again, and that read may fail: either way the last answer stays
  // on screen, unconfirmed, until a read succeeds.
  const lastAnswer = useRef(query.data);
  if (query.data !== undefined) lastAnswer.current = query.data;
  const data = query.data ?? lastAnswer.current;
  const signal = useRepositorySignal(projectId);
  // The signal generation the cached answer was read under. A mounted cache
  // entry is current: every signal resets it. The ref is the same value for
  // write paths that cannot wait for a render.
  const [confirmedSignal, setConfirmedSignal] = useState(signal);
  const confirmedRef = useRef(signal);
  const confirmSignal = useCallback((asked: number) => {
    if (asked <= confirmedRef.current) return;
    confirmedRef.current = asked;
    setConfirmedSignal((current) => Math.max(current, asked));
  }, []);
  const pendingSignal = useRef<{ signal: number; mark: number } | null>(null);
  const dataUpdatedAt = query.dataUpdatedAt;
  const fetching = query.fetchStatus === "fetching";

  // A failed read, mounted or imperative, leaves the setup unverified until a
  // later read succeeds. A reset or a read still pending keeps it so: until
  // then the pair on screen is held, and nothing writes it.
  const verification = useRef({
    failed: query.isError,
    errorAt: query.errorUpdatedAt,
    dataAt: query.dataUpdatedAt,
  });
  const [, setVerified] = useState(0);
  const seen = verification.current;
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

  useEffect(() => {
    if (signal <= confirmedSignal) return;
    // A refetch cancels the request in flight, so the next answer to arrive
    // was asked after this signal.
    pendingSignal.current = { signal, mark: dataUpdatedAt };
    void utils.task.repositorySetup.invalidate(key);
    // Only a new signal starts this; answers are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signal]);
  useEffect(() => {
    const pending = pendingSignal.current;
    if (!pending || fetching || dataUpdatedAt <= pending.mark) return;
    pendingSignal.current = null;
    confirmSignal(pending.signal);
  }, [dataUpdatedAt, fetching, confirmSignal]);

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
  const requestedCard = useRef<number | null>(null);
  useEffect(() => {
    if (!cardBehind || requestedCard.current === cardVersion) return;
    requestedCard.current = cardVersion;
    void utils.task.repositorySetup.invalidate(key);
  }, [cardBehind, cardVersion, key, utils]);

  // Read after the last repository signal, without error: the project's mode
  // and remotes are current. Confirmed also needs the task's own revision.
  // A failed refetch keeps the last answer on screen, but not editable.
  const current =
    query.data !== undefined &&
    !query.isPlaceholderData &&
    !query.isError &&
    !failed &&
    confirmedSignal >= signal;
  const confirmed = current && !cardBehind;
  // Held: the setup on screen is unverified, or was read before the latest
  // repository signal, from the signal itself on (the cache may still hold
  // the older answer for a moment).
  const held = failed || (data !== undefined && confirmedSignal < signal);

  /** Read the setup from the server now, for a write or for Go. */
  const fetchFresh = useCallback(async () => {
    const asked = readRepositorySignal(projectId);
    try {
      const setup = await freshRead(
        () => utils.task.repositorySetup.cancel(key),
        () => utils.task.repositorySetup.fetch(key, { staleTime: 0 }),
      );
      verification.current.failed = false;
      confirmSignal(asked);
      setVerified((count) => count + 1);
      return setup;
    } catch (error) {
      verification.current.failed = true;
      setVerified((count) => count + 1);
      throw error;
    }
  }, [key, utils, projectId, confirmSignal]);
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
    () => verification.current.failed || readRepositorySignal(projectId) > confirmedRef.current,
    [projectId],
  );
  const readSignal = useCallback(() => readRepositorySignal(projectId), [projectId]);
  /** The setup in the cache now, which a render may not show yet. */
  const readCached = useCallback(() => utils.task.repositorySetup.getData(key), [key, utils]);

  return {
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
