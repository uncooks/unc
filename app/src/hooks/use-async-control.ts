"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore, type SetStateAction } from "react";
import { toast } from "sonner";
import { AsyncValueCore, type AsyncValueSource } from "@/lib/async-value-core";
import { AsyncWriteQueue, type AsyncWriteResult } from "@/lib/async-write-queue";

import { ASYNC_ERROR_MS, ASYNC_SAVED_MS } from "@/lib/async-feedback-timing";

export { ASYNC_ERROR_MS, ASYNC_SAVED_MS };

export type AsyncState = "idle" | "saving" | "saved" | "error";
type ErrorMessage = string | ((error: Error) => string);

class WriteFeedback {
  private revision = 0;
  private firstRevision = 1;
  private externalWork: Promise<AsyncWriteResult> | undefined;
  private state: AsyncState = "idle";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();
  private live = true;

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  activate(): void {
    this.live = true;
  }

  dispose(): void {
    this.live = false;
    this.firstRevision = ++this.revision + 1;
    this.externalWork = undefined;
    clearTimeout(this.timer);
    this.publish("idle");
  }

  trackExternal(promise: Promise<AsyncWriteResult>, errorMessage?: ErrorMessage) {
    const work = this.track(() => promise, errorMessage);
    this.externalWork = work;
    return work;
  }

  async whenExternalSettled(): Promise<AsyncWriteResult> {
    while (this.externalWork) {
      const latest = this.externalWork;
      const result = await latest;
      if (latest === this.externalWork) return result;
    }
    return { ok: true };
  }

  async track(
    work: () => Promise<AsyncWriteResult>,
    errorMessage?: ErrorMessage,
  ): Promise<AsyncWriteResult> {
    const revision = ++this.revision;
    clearTimeout(this.timer);
    this.publish("saving");
    let result: AsyncWriteResult;
    try {
      result = await work();
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error : new Error("Could not save", { cause: error }),
      };
    }
    if (!this.live || revision < this.firstRevision) return result;
    if (!result.ok && result.error) {
      toast.error(
        typeof errorMessage === "function"
          ? errorMessage(result.error)
          : (errorMessage ?? result.error.message),
      );
    }
    if (revision === this.revision) {
      this.publish(result.ok ? "saved" : "error");
      this.timer = setTimeout(
        () => {
          this.publish("idle");
        },
        result.ok ? ASYNC_SAVED_MS : ASYNC_ERROR_MS,
      );
    }
    return result;
  }

  private publish(state: AsyncState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

const idle = (): AsyncState => "idle";

interface WriteOptions<V, R> {
  key: string;
  write: (value: V) => Promise<R>;
  queue?: AsyncWriteQueue;
  errorMessage?: ErrorMessage;
}

/** A serial write lane with feedback for a caller-owned value. */
// eslint-disable-next-line typescript/no-restricted-types -- The write result is intentionally opaque.
export function useAsyncWrite<V, R = unknown>({
  key,
  write,
  queue,
  errorMessage,
}: WriteOptions<V, R>) {
  const { lane, feedback } = useMemo(
    () => ({ key, lane: queue ?? new AsyncWriteQueue(), feedback: new WriteFeedback() }),
    [key, queue],
  );
  useEffect(() => {
    feedback.activate();
    return () => {
      feedback.dispose();
    };
  }, [feedback]);
  const state = useSyncExternalStore(feedback.subscribe, feedback.getSnapshot, idle);

  const submit = useCallback(
    (value: V) => feedback.track(() => lane.enqueue(key, () => write(value)), errorMessage),
    [errorMessage, feedback, key, lane, write],
  );
  const settled = useCallback(async (): Promise<AsyncWriteResult> => {
    const [queued, external] = await Promise.all([
      lane.settled(key),
      feedback.whenExternalSettled(),
    ]);
    return { ok: queued.ok && external.ok };
  }, [feedback, key, lane]);
  // The external writer owns ordering and any error it has already reported.
  // Include error in a failed outcome to delegate the toast to this hook.
  const track = useCallback(
    (promise: Promise<AsyncWriteResult>) => feedback.trackExternal(promise, errorMessage),
    [errorMessage, feedback],
  );
  return { state, submit, settled, track, asyncProps: { "data-async": state } };
}

interface ControlOptions<T, R> {
  key: string;
  value: T;
  commit: (value: T) => Promise<R>;
  confirm: () => Promise<void>;
  equals?: (a: T, b: T) => boolean;
  normalize?: (value: T) => T;
  queue?: AsyncWriteQueue;
  source?: AsyncValueSource<T>;
  errorMessage?: ErrorMessage;
}

interface Submission<T> {
  revision: number;
  value: T;
}

/** A discrete value with a write overlay and a read-fenced acknowledgement. */
// eslint-disable-next-line typescript/no-restricted-types -- The commit result is intentionally opaque.
export function useAsyncControl<T, R = unknown>({
  key,
  value,
  commit,
  confirm,
  equals = Object.is,
  normalize,
  queue,
  source,
  errorMessage,
}: ControlOptions<T, R>) {
  const { core } = useMemo(() => ({ key, queue, core: new AsyncValueCore<T>() }), [key, queue]);
  useEffect(() => {
    core.activate();
    return () => {
      core.dispose();
    };
  }, [core]);
  const snapshot = useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot);
  // A read event can release the overlay before a TanStack observer delivers
  // props. Read the exact same source to avoid rendering that old prop.
  const readSource = () => {
    const current = source?.read();
    if (current === undefined) return value;
    return current;
  };
  const options = { confirm, source };
  const write = async (submission: Submission<T>) => {
    try {
      await commit(submission.value);
    } catch (error) {
      core.reject(submission.revision, options);
      throw error;
    }
    core.acknowledge(submission.revision, submission.value, options);
  };
  const { submit, state, asyncProps } = useAsyncWrite({ key, queue, write, errorMessage });
  const set = (next: SetStateAction<T>) => {
    const { overlay } = core.getSnapshot();
    const displayed = overlay.has ? overlay.value : readSource();
    const candidate = typeof next === "function" ? (next as (value: T) => T)(displayed) : next;
    const normalized = normalize ? normalize(candidate) : candidate;
    if (equals(normalized, displayed)) return Promise.resolve({ ok: true } as const);
    return submit({ revision: core.begin(normalized), value: normalized });
  };
  const getAcknowledged = () => {
    const acked = core.getSnapshot().acked;
    return acked ? acked.value : readSource();
  };
  return {
    value: snapshot.overlay.has ? snapshot.overlay.value : readSource(),
    /** A choice is written or awaiting its read-back. */
    pending: snapshot.overlay.has,
    state,
    set,
    asyncProps,
    getAcknowledged,
  };
}
