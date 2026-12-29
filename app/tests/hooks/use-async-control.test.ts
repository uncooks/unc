import { Check } from "lucide-react";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Spinner } from "@/components/ui/spinner";
import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import {
  Children,
  isValidElement,
  type EffectCallback,
  type ReactNode,
  type SetStateAction,
} from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InlineEdit } from "@/components/ui/inline-edit";
import { INLINE_SAVE_GUTTER, InlineSaveCheck } from "@/components/ui/inline-save-check";
import { PillsInput } from "@/components/pills-input";
import { useAsyncControl, useAsyncWrite } from "@/hooks/use-async-control";
import { ASYNC_SAVED_MS } from "@/lib/async-feedback-timing";
import { ASYNC_ERROR_MS } from "@/lib/async-feedback-timing";
import { confirmAsyncQuery, type AsyncValueSource } from "@/lib/async-value-core";
import { AsyncWriteQueue } from "@/lib/async-write-queue";
import { jsxNodes } from "../helpers/shallow-component";
import { must } from "../helpers/assert";

// eslint-disable-next-line typescript/no-restricted-types -- Hook slots hold heterogeneous state, narrowed by slot position.
type SlotValue = unknown;

const hooks = vi.hoisted(() => ({
  cursor: 0,
  slots: new Map<number, SlotValue>(),
  effects: [] as (() => void)[],
  cleanups: new Map<number, () => void>(),
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: hooks.toast }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useId: () => "inline-field",
  useCallback: <T>(fn: T) => fn,
  useSyncExternalStore: <T>(_subscribe: () => void, snapshot: () => T) => snapshot(),
  useMemo: memoSlot,
  useEffect: (effect: EffectCallback, deps: readonly object[]) => {
    const slot = hooks.cursor;
    memoSlot(() => {
      hooks.effects.push(() => {
        hooks.cleanups.get(slot)?.();
        const cleanup = effect();
        if (cleanup) hooks.cleanups.set(slot, cleanup);
        else hooks.cleanups.delete(slot);
      });
    }, deps);
  },
  useRef: <T>(initial: T) => memoSlot(() => ({ current: initial }), []),
  useState: <T>(initial?: T) => {
    const slot = hooks.cursor++;
    if (!hooks.slots.has(slot)) hooks.slots.set(slot, initial);
    return [
      hooks.slots.get(slot) as T,
      (next: SetStateAction<T>) => {
        hooks.slots.set(
          slot,
          typeof next === "function" ? (next as (prev: T) => T)(hooks.slots.get(slot) as T) : next,
        );
      },
    ];
  },
}));

function memoSlot<T>(factory: () => T, deps: readonly SlotValue[]): T {
  const slot = hooks.cursor++;
  const prev = hooks.slots.get(slot) as { deps: readonly SlotValue[]; value: T } | undefined;
  if (
    prev &&
    prev.deps.length === deps.length &&
    deps.every((dep, i) => Object.is(dep, prev.deps[i]))
  ) {
    return prev.value;
  }
  const value = factory();
  hooks.slots.set(slot, { deps, value });
  return value;
}

// The node harness calls component handlers and explicitly rerenders; the
// browser lane owns native focus/blur and event ordering.
function render<T>(read: () => T): T {
  hooks.cursor = 0;
  const result = read();
  for (const effect of hooks.effects.splice(0)) effect();
  return result;
}

const cleanupQueries: (() => void)[] = [];
const tick = () => vi.advanceTimersByTimeAsync(0);
const done = () => Promise.resolve();
function hold() {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  return {
    promise,
    resolve: () => {
      resolve(undefined);
    },
    reject,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  onlineManager.setOnline(true);
});
afterEach(() => {
  for (const cleanup of hooks.cleanups.values()) cleanup();
  hooks.cleanups.clear();
  hooks.slots.clear();
  for (const cleanup of cleanupQueries.splice(0)) cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function querySource<T>(initial: T) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const queryKey = ["project-a", "settings"] as const;
  const reads: ReturnType<typeof Promise.withResolvers<{ value: T }>>[] = [];
  const observer = new QueryObserver(queryClient, {
    queryKey,
    initialData: { value: initial },
    refetchOnMount: false,
    queryFn: () => {
      const read = Promise.withResolvers<{ value: T }>();
      reads.push(read);
      return read.promise;
    },
  });
  const unsubscribe = observer.subscribe(() => undefined);
  cleanupQueries.push(() => {
    unsubscribe();
    queryClient.clear();
  });
  const patch = (value: T) => queryClient.setQueryData(queryKey, { value });
  const source: AsyncValueSource<T> = {
    queryClient,
    queryKey,
    read: () => queryClient.getQueryData<{ value: T }>(queryKey)?.value,
  };
  const confirm = vi.fn(() => confirmAsyncQuery(queryClient, queryKey));
  function readAt(index: number) {
    const read = reads[index];
    if (!read) throw new Error(`Expected network read ${index}`);
    return read;
  }
  return { observer, patch, source, confirm, reads, readAt };
}

describe("useAsyncControl", () => {
  it.each(["A", "unrelated stale value"])(
    "ignores a pre-ack read of %s after the RPC, and displays third-party data only after a fresh read",
    async (stale) => {
      const q = querySource("A");
      const oldRead = q.observer.refetch();
      const rpc = hold();
      const allowConfirm = hold();
      const confirm = vi.fn(async () => {
        await allowConfirm.promise;
        await q.confirm();
      });
      // Keep the observer prop stale even after the cache confirms.
      const view = () =>
        render(() =>
          useAsyncControl({
            key: "value",
            value: "A",
            commit: () => rpc.promise,
            source: q.source,
            confirm,
          }),
        );
      const write = view().set("B");
      expect(view().value).toBe("B");
      rpc.resolve();
      await expect(write).resolves.toEqual({ ok: true });
      expect(confirm).toHaveBeenCalledTimes(1);

      q.readAt(0).resolve({ value: stale });
      await oldRead;
      expect(q.source.read()).toBe(stale);
      expect(view()).toMatchObject({ value: "B", state: "saved" });

      allowConfirm.resolve();
      await tick();
      expect(q.reads).toHaveLength(2);
      // Manual cache writes, including exact-key patches while a real read
      // is fetching, are not proof of confirmation.
      q.patch("optimistic patch");
      expect(view().value).toBe("B");
      q.readAt(1).resolve({ value: "written by another client" });
      await tick();
      expect(view().value).toBe("written by another client");
    },
  );

  it("never exposes B after A→B→A even when B's read is still running at A's ack", async () => {
    const q = querySource("A");
    const first = hold();
    const second = hold();
    const commit = vi.fn((value: string) => (value === "B" ? first.promise : second.promise));
    const view = () =>
      render(() =>
        useAsyncControl({
          key: "value",
          value: "A",
          commit,
          source: q.source,
          confirm: q.confirm,
        }),
      );

    expect(view().value).toBe("A");
    const b = view().set("B");
    expect(view().value).toBe("B");
    first.resolve();
    await b;
    await tick();
    expect(q.reads).toHaveLength(1);
    const a = view().set("A");
    expect(view().value).toBe("A");
    second.resolve();
    await a;
    expect(commit.mock.calls).toEqual([["B"], ["A"]]);
    expect(view().value).toBe("A");
    await tick();
    expect(q.reads).toHaveLength(2);

    q.readAt(0).resolve({ value: "B" });
    await tick();
    expect(view().value).toBe("A");
    q.readAt(1).resolve({ value: "A" });
    await tick();
    expect(view().value).toBe("A");
  });

  it("uses null as both the display and the acknowledged value", async () => {
    const q = querySource<string | null>("label");
    const rpc = hold();
    const commit = vi.fn((_value: string | null) => rpc.promise);
    const view = () =>
      render(() =>
        useAsyncControl<string | null>({
          key: "label",
          value: "label",
          commit,
          source: q.source,
          confirm: q.confirm,
        }),
      );
    const result = view().set(null);
    expect(view().value).toBeNull();
    expect(view().getAcknowledged()).toBe("label");
    rpc.resolve();
    await result;
    expect(commit).toHaveBeenCalledExactlyOnceWith(null);
    expect(view().value).toBeNull();
    expect(view().getAcknowledged()).toBeNull();
    q.readAt(0).resolve({ value: null });
    await tick();
    expect(view().value).toBeNull();
    expect(view().getAcknowledged()).toBeNull();
  });

  it("rolls C back to acknowledged B and fences a new read for B", async () => {
    const q = querySource("A");
    const b = hold();
    const c = hold();
    const commit = vi.fn((value: string) => (value === "B" ? b.promise : c.promise));
    const view = () =>
      render(() =>
        useAsyncControl({
          key: "value",
          value: "A",
          commit,
          source: q.source,
          confirm: q.confirm,
        }),
      );

    const first = view().set("B");
    const last = view().set("C");
    expect(view().value).toBe("C");
    expect(commit.mock.calls).toEqual([["B"]]);
    b.resolve();
    await first;
    await tick();
    expect(view().getAcknowledged()).toBe("B");
    expect(q.confirm).not.toHaveBeenCalled();
    c.reject(new Error("C refused"));
    await expect(last).resolves.toMatchObject({ ok: false });
    expect(view()).toMatchObject({ value: "B", state: "error" });
    expect(q.confirm).toHaveBeenCalledTimes(1);
    expect(toastError()).toEqual([["C refused"]]);
    q.patch("old read");
    expect(view().value).toBe("B");
    q.readAt(0).resolve({ value: "B on server" });
    await tick();
    expect(view().value).toBe("B on server");
  });

  it("keeps the newer queued value and saving state when the in-flight write rejects", async () => {
    const b = hold();
    const c = hold();
    const commit = vi.fn((value: string) => (value === "B" ? b.promise : c.promise));
    const confirm = vi.fn(() => new Promise<void>(() => undefined));
    const view = () => render(() => useAsyncControl({ key: "value", value: "A", commit, confirm }));
    const first = view().set("B");
    const last = view().set("C");
    b.reject(new Error("B refused"));
    await expect(first).resolves.toMatchObject({ ok: false });
    await tick();
    expect(commit.mock.calls).toEqual([["B"], ["C"]]);
    expect(view()).toMatchObject({ value: "C", state: "saving" });
    expect(toastError()).toEqual([["B refused"]]);
    c.resolve();
    await expect(last).resolves.toEqual({ ok: true });
    expect(view()).toMatchObject({ value: "C", state: "saved" });
  });

  it("rolls a terminal failure back to server, toasts once and times its red edge", async () => {
    const confirm = vi.fn(done);
    const view = () =>
      render(() =>
        useAsyncControl({
          key: "value",
          value: "A",
          commit: () => Promise.reject(new Error("refused")),
          confirm,
          errorMessage: (error) => `Save: ${error.message}`,
        }),
      );
    await expect(view().set("B")).resolves.toMatchObject({ ok: false });
    expect(view()).toMatchObject({
      value: "A",
      state: "error",
      asyncProps: { "data-async": "error" },
    });
    expect(toastError()).toEqual([["Save: refused"]]);
    expect(confirm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(ASYNC_ERROR_MS - 1);
    expect(view().state).toBe("error");
    vi.advanceTimersByTime(1);
    expect(view().state).toBe("idle");
  });

  it("times saved → idle independently of a still-held confirmation, without a success toast", async () => {
    const confirm = hold();
    const view = () =>
      render(() =>
        useAsyncControl({
          key: "value",
          value: "A",
          commit: done,
          confirm: () => confirm.promise,
        }),
      );
    await expect(view().set("B")).resolves.toEqual({ ok: true });
    expect(view()).toMatchObject({ state: "saved", asyncProps: { "data-async": "saved" } });
    vi.advanceTimersByTime(ASYNC_SAVED_MS - 1);
    expect(view().state).toBe("saved");
    vi.advanceTimersByTime(1);
    expect(view()).toMatchObject({ state: "idle", value: "B" });
    expect(hooks.toast.success).not.toHaveBeenCalled();
    confirm.resolve();
  });

  it("keeps the acknowledged value after a failed confirmation until a later successful read", async () => {
    const q = querySource("A");
    const view = () =>
      render(() =>
        useAsyncControl({
          key: "value",
          value: "A",
          commit: done,
          source: q.source,
          confirm: q.confirm,
        }),
      );
    await view().set("B");
    q.readAt(0).reject(new Error("read failed"));
    await tick();
    expect(q.observer.getCurrentResult().isError).toBe(true);
    expect(view().value).toBe("B");
    expect(toastError()).toEqual([]);

    const later = q.observer.refetch();
    q.patch("manual update");
    expect(view().value).toBe("B");
    q.readAt(1).resolve({ value: "later read" });
    await later;
    expect(view().value).toBe("later read");
  });

  it.each(["offline at ack", "offline during confirmation"] as const)(
    "retains the acknowledgement and retries a fresh read on reconnect (%s)",
    async (outage) => {
      const q = querySource("A");
      const rpc = hold();
      const confirm = vi.fn(() => {
        const pending = q.confirm();
        if (outage === "offline during confirmation" && q.confirm.mock.calls.length === 1) {
          // Lose connectivity while confirmAsyncQuery awaits cancellation,
          // so the subsequent invalidation starts a genuinely paused fetch.
          onlineManager.setOnline(false);
        }
        return pending;
      });
      const view = () =>
        render(() =>
          useAsyncControl({
            key: "value",
            value: "A",
            commit: () => rpc.promise,
            source: q.source,
            confirm,
          }),
        );
      const write = view().set("B");
      if (outage === "offline at ack") onlineManager.setOnline(false);
      rpc.resolve();
      await write;
      await tick();
      expect(q.observer.getCurrentResult().fetchStatus).toBe(
        outage === "offline at ack" ? "idle" : "paused",
      );
      expect(q.reads).toHaveLength(0);
      expect(view()).toMatchObject({ value: "B", state: "saved" });

      onlineManager.setOnline(true);
      await tick();
      expect(q.confirm).toHaveBeenCalledTimes(outage === "offline at ack" ? 1 : 2);
      expect(view().value).toBe("B");
      q.readAt(0).resolve({ value: "after reconnect" });
      await tick();
      expect(view().value).toBe("after reconnect");
    },
  );

  it("resets on entity key change and ignores a late old-entity rejection", async () => {
    const b = hold();
    const confirm = vi.fn(done);
    const view = (key: string, value: string) =>
      render(() =>
        useAsyncControl({
          key,
          value,
          commit: () => b.promise,
          confirm,
        }),
      );
    const old = view("project-1", "A").set("B");
    expect(view("project-1", "A")).toMatchObject({ value: "B", state: "saving" });
    expect(view("project-2", "X")).toMatchObject({ value: "X", state: "idle" });
    b.reject(new Error("stale project"));
    await expect(old).resolves.toMatchObject({ ok: false });
    expect(view("project-2", "X")).toMatchObject({ value: "X", state: "idle" });
    expect(toastError()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });
});

const toastError = () => hooks.toast.error.mock.calls;

describe("useAsyncWrite and its queue", () => {
  it("serializes and coalesces feature edits, then persists the latest revert to main", async () => {
    const first = hold();
    const last = hold();
    let stored = "main";
    const write = vi.fn(async (branch: string) => {
      await (branch === "feature" ? first.promise : last.promise);
      stored = branch;
    });
    const view = () => render(() => useAsyncWrite({ key: "base", write }));
    const feature = view().submit("feature");
    const replaced = view().submit("other-branch");
    const main = view().submit("main");
    const settled = vi.fn();
    const barrier = view().settled().then(settled);
    expect(view().asyncProps).toEqual({ "data-async": "saving" });
    expect(write.mock.calls).toEqual([["feature"]]);
    first.resolve();
    await feature;
    await tick();
    expect(stored).toBe("feature");
    expect(write.mock.calls).toEqual([["feature"], ["main"]]);
    expect(view().state).toBe("saving");
    expect(settled).not.toHaveBeenCalled();
    last.resolve();
    await expect(Promise.all([replaced, main])).resolves.toEqual([{ ok: true }, { ok: true }]);
    await barrier;
    expect(settled).toHaveBeenCalledExactlyOnceWith({ ok: true });
    expect(view().state).toBe("saved");
    expect(stored).toBe("main");
  });

  it("holds cross-key click order and keeps an unrelated key's failure visible to settled()", async () => {
    const queue = new AsyncWriteQueue();
    const held = hold();
    const a = vi.fn(() => held.promise);
    const superseded = vi.fn(done);
    const b = vi.fn(() => Promise.reject(new Error("type refused")));
    const c = vi.fn(done);
    const first = queue.enqueue("workflow", a);
    const replaced = queue.enqueue("workflow", superseded);
    const other = queue.enqueue("type", b);
    const last = queue.enqueue("workflow", c);
    const barrier = queue.settled();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
    held.resolve();
    await expect(Promise.all([first, replaced, last])).resolves.toEqual([
      { ok: true },
      { ok: true },
      { ok: true },
    ]);
    await expect(other).resolves.toMatchObject({ ok: false });
    expect(superseded).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledBefore(c);
    await expect(barrier).resolves.toEqual({ ok: false });
    await expect(queue.settled("workflow")).resolves.toEqual({ ok: true });
    await expect(queue.enqueue("type", done)).resolves.toEqual({ ok: true });
    await expect(queue.settled()).resolves.toEqual({ ok: true });
  });

  it("reports external writer failures to the barrier without duplicating their toast", async () => {
    const view = () => render(() => useAsyncWrite({ key: "brief", write: done }));
    const rpc = Promise.withResolvers<{ ok: false }>();
    const submission = view().track(rpc.promise);
    const barrier = view().settled();
    expect(view().state).toBe("saving");
    rpc.resolve({ ok: false });
    await expect(submission).resolves.toEqual({ ok: false });
    await expect(barrier).resolves.toEqual({ ok: false });
    expect(view().state).toBe("error");
    expect(toastError()).toEqual([]);
    await expect(view().track(Promise.resolve({ ok: true }))).resolves.toEqual({ ok: true });
    await expect(view().settled()).resolves.toEqual({ ok: true });
  });
});

interface Overrides {
  model: string;
  effort: string;
  validator: string;
}
const initialOverrides: Overrides = { model: "A", effort: "default", validator: "default" };

function intentWriter() {
  const queue = new AsyncWriteQueue();
  let acked = initialOverrides;
  let stored = initialOverrides;
  const conflict = Object.assign(new Error("Conflict"), { code: "CONFLICT" });
  const sends: { expected: Overrides; next: Overrides }[] = [];
  const requests: ReturnType<typeof hold>[] = [];
  const recoverRead = Promise.withResolvers<Overrides>();
  const options = {
    write: async (intents: readonly Partial<Overrides>[]) => {
      const expected = acked;
      const next = intents.reduce<Overrides>((map, intent) => ({ ...map, ...intent }), expected);
      sends.push({ expected, next });
      const request = hold();
      requests.push(request);
      await request.promise;
      if (expected !== stored) throw conflict;
      stored = acked = next;
    },
    recover: vi.fn(async (error: Error) => {
      if (error !== conflict) return false;
      acked = await recoverRead.promise;
      return true;
    }),
  };
  function requestAt(index: number) {
    const request = requests[index];
    if (!request) throw new Error(`Expected override request ${index}`);
    return request;
  }
  return {
    queue,
    conflict,
    sends,
    requestAt,
    recover: options.recover,
    recoverRead,
    submit: (intent: Partial<Overrides>) =>
      queue.enqueueIntent("worker-overrides", intent, options),
    setStored: (value: Overrides) => {
      stored = value;
    },
    getStored: () => stored,
  };
}

describe("AsyncWriteQueue intent writes", () => {
  it.each([true, false])(
    "merges C+D onto the last acknowledged map when B succeeds=%s",
    async (acceptB) => {
      const writer = intentWriter();
      const b = writer.submit({ model: "B" });
      const c = writer.submit({ effort: "C" });
      const d = writer.submit({ validator: "D" });
      const next = { ...initialOverrides, model: "B" };
      expect(writer.sends).toEqual([{ expected: initialOverrides, next }]);
      if (acceptB) writer.requestAt(0).resolve();
      else writer.requestAt(0).reject(new Error("B refused"));
      await expect(b).resolves.toMatchObject({ ok: acceptB });
      await tick();
      const baseline = acceptB ? next : initialOverrides;
      const merged = { ...baseline, effort: "C", validator: "D" };
      expect(writer.sends).toEqual([
        { expected: initialOverrides, next },
        { expected: baseline, next: merged },
      ]);

      writer.requestAt(1).resolve();
      await expect(Promise.all([c, d])).resolves.toEqual([{ ok: true }, { ok: true }]);
      expect(writer.getStored()).toEqual(merged);
      await expect(writer.queue.settled()).resolves.toEqual({ ok: true });
    },
  );

  it.each([false, true])(
    "recovers CONFLICT and retries the merged intents once; second conflict=%s",
    async (conflictsAgain) => {
      const writer = intentWriter();
      const view = () =>
        render(() =>
          useAsyncWrite({
            key: "worker-overrides",
            queue: writer.queue,
            write: done,
            errorMessage: "Overrides changed elsewhere — reapply your edit",
          }),
        );
      const b = view().track(writer.submit({ model: "B" }));
      const fresh = { ...initialOverrides, validator: "other client's change" };
      writer.setStored(fresh);
      writer.requestAt(0).resolve();
      await tick();
      expect(writer.recover).toHaveBeenCalledExactlyOnceWith(writer.conflict);
      const c = view().track(writer.submit({ effort: "C" }));
      const barrier = view().settled();
      expect(view().state).toBe("saving");
      expect(writer.sends).toHaveLength(1);
      expect(toastError()).toEqual([]);
      writer.recoverRead.resolve(fresh);
      await tick();

      const merged = { ...fresh, model: "B", effort: "C" };
      expect(writer.sends).toEqual([
        { expected: initialOverrides, next: { ...initialOverrides, model: "B" } },
        { expected: fresh, next: merged },
      ]);
      if (conflictsAgain) writer.requestAt(1).reject(writer.conflict);
      else writer.requestAt(1).resolve();
      await expect(Promise.all([b, c])).resolves.toMatchObject([
        { ok: !conflictsAgain },
        { ok: !conflictsAgain },
      ]);
      await expect(barrier).resolves.toEqual({ ok: !conflictsAgain });
      expect(writer.getStored()).toEqual(conflictsAgain ? fresh : merged);
      expect(writer.recover).toHaveBeenCalledTimes(1);
      expect(writer.sends).toHaveLength(2);
      expect(view().state).toBe(conflictsAgain ? "error" : "saved");
      expect(toastError()).toEqual(
        conflictsAgain ? [["Overrides changed elsewhere — reapply your edit"]] : [],
      );
    },
  );
});

type InlineProps = Parameters<typeof InlineEdit>[0];
interface FieldProps {
  children?: ReactNode;
  value?: string;
  "data-async"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  role?: string;
  id?: string;
  inputMode?: string;
  disabled?: boolean;
  ref?: { current: { blur: () => void } | null };
  onSave?: () => void;
  onChange?: (event: { target: { value: string } }) => void;
  onKeyDown?: (event: {
    key: string;
    preventDefault: () => void;
    stopPropagation?: () => void;
  }) => void;
  onBlur?: (event: { relatedTarget: { blur: () => void } | null }) => void;
}

const placeholder = "Repository alias";

function inlineView(props: InlineProps) {
  return inlineField(render(() => InlineEdit(props)));
}

function inlineField(field: ReactNode) {
  const elements = jsxNodes<FieldProps>(field);
  const input = elements.find((element) => element.type === "input");
  if (!input?.props.onChange || !input.props.onKeyDown)
    throw new Error("Expected InlineEdit input");
  const box = elements.find((element) => element.type === "div" && element.props["data-async"]);
  const check = elements.find((element) => element.type === InlineSaveCheck)?.props;
  return {
    value: input.props.value,
    state: box?.props["data-async"],
    dirty: !!check,
    input: input.props,
    check,
    alert: elements.find((element) => element.props.role === "alert")?.props,
    type: (value: string) => input.props.onChange?.({ target: { value } }),
    submit: () => {
      const preventDefault = vi.fn();
      input.props.onKeyDown?.({ key: "Enter", preventDefault });
      expect(preventDefault).toHaveBeenCalledTimes(1);
    },
  };
}

describe("InlineEdit", () => {
  it("holds the submitted value during saving and confirmation, without dropping newer typing", async () => {
    const write = hold();
    const q = querySource("A");
    const save = vi.fn((_value: string) => write.promise);
    const view = () =>
      inlineView({ placeholder, value: "A", save, source: q.source, confirm: q.confirm });
    expect(view()).toMatchObject({ value: "A", state: "idle", dirty: false });
    view().type("  B  ");
    expect(view().dirty).toBe(true);
    view().submit();
    expect(save).toHaveBeenCalledExactlyOnceWith("B");
    expect(view()).toMatchObject({ value: "B", state: "saving", dirty: false });
    view().type("newer draft");
    expect(view()).toMatchObject({ value: "newer draft", state: "saving", dirty: true });
    write.resolve();
    await tick();
    expect(view()).toMatchObject({ value: "newer draft", state: "saved", dirty: true });
    q.readAt(0).resolve({ value: "B" });
    await tick();
    expect(view()).toMatchObject({ value: "newer draft", state: "saved", dirty: true });
  });

  it("holds A after submitting A→B→A and does not dispatch the revert before B resolves", async () => {
    const b = hold();
    const a = hold();
    const q = querySource("A");
    const save = vi.fn((value: string) => (value === "B" ? b.promise : a.promise));
    const view = () =>
      inlineView({ placeholder, value: "A", save, source: q.source, confirm: q.confirm });
    expect(view().value).toBe("A");
    view().type("B");
    view().submit();
    expect(view()).toMatchObject({ value: "B", state: "saving" });
    view().type("A");
    view().submit();
    expect(view()).toMatchObject({ value: "A", state: "saving" });
    expect(save.mock.calls).toEqual([["B"]]);

    b.resolve();
    await tick();
    q.patch("B");
    expect(save.mock.calls).toEqual([["B"], ["A"]]);
    expect(view()).toMatchObject({ value: "A", state: "saving" });
    a.resolve();
    await tick();
    expect(view()).toMatchObject({ value: "A", state: "saved" });
    expect(q.confirm).toHaveBeenCalledTimes(1);
    q.readAt(0).resolve({ value: "A" });
    await tick();
    expect(view()).toMatchObject({ value: "A", state: "saved", dirty: false });
  });

  it("keeps a failed draft dirty and can retry it with Enter", async () => {
    const q = querySource("A");
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("write refused"))
      .mockResolvedValueOnce(undefined);
    const view = () =>
      inlineView({ placeholder, value: "A", save, source: q.source, confirm: q.confirm });
    view().type("B");
    view().submit();
    await tick();
    expect(view()).toMatchObject({ value: "B", state: "error", dirty: true });
    expect(view().alert).toBeUndefined();
    expect(view().check?.disabled).toBe(false);
    expect(view().input["aria-invalid"]).toBeUndefined();
    expect(toastError()).toEqual([["write refused"]]);
    expect(q.confirm).not.toHaveBeenCalled();

    view().submit();
    await tick();
    expect(save.mock.calls).toEqual([["B"], ["B"]]);
    expect(view()).toMatchObject({ value: "B", state: "saved", dirty: false });
    q.readAt(0).resolve({ value: "B" });
    await tick();
  });

  it("reports a draft from the first edit until it saves or is discarded, however focus moves", async () => {
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("write refused"))
      .mockResolvedValueOnce(undefined);
    const onDraftChange = vi.fn();
    const view = () => inlineView({ placeholder, value: "A", save, confirm: done, onDraftChange });
    view();
    expect(onDraftChange.mock.calls).toEqual([[false]]);
    view().type("B");
    view().type("BC");
    expect(onDraftChange.mock.calls).toEqual([[false], [true]]);

    // Tabbing to the Save check keeps the draft, and so does a failed save.
    const field = view();
    const check = { blur: vi.fn() };
    must(field.check?.ref, "save check ref").current = check;
    field.input.onBlur?.({ relatedTarget: check });
    view().submit();
    await tick();
    expect(view()).toMatchObject({ value: "BC", state: "error", dirty: true });
    view().input.onBlur?.({ relatedTarget: null });
    expect(view().value).toBe("BC");
    expect(onDraftChange.mock.calls).toEqual([[false], [true]]);

    // Saving ends it; a new edit starts another, and Escape ends that one.
    view().submit();
    await tick();
    expect(view()).toMatchObject({ state: "saved", dirty: false });
    expect(save.mock.calls).toEqual([["BC"], ["BC"]]);
    expect(onDraftChange.mock.calls).toEqual([[false], [true], [false]]);
    view().type("D");
    view().input.onKeyDown?.({ key: "Escape", preventDefault: vi.fn(), stopPropagation: vi.fn() });
    view();
    expect(onDraftChange.mock.calls).toEqual([[false], [true], [false], [true], [false]]);
  });

  it.each(["Enter", "check"] as const)(
    "refuses an invalid raw draft without losing focus, then saves the corrected value via %s",
    async (activation) => {
      const save = vi.fn((_value: string) => done());
      const validate = vi.fn((raw: string) =>
        /^\d+$/.test(raw) && Number(raw) >= 3 ? null : "Enter an integer of at least 3",
      );
      const view = () =>
        inlineView({
          placeholder,
          value: "6",
          save,
          confirm: done,
          validate,
          inputMode: "numeric",
        });
      const focused = { blur: vi.fn() };
      const document = { activeElement: focused };
      vi.stubGlobal("document", document);
      const clean = view();
      must(clean.input.ref, "input ref").current = focused;
      expect(clean.input.inputMode).toBe("numeric");
      expect(clean.alert).toBeUndefined();
      expect(clean.check).toBeUndefined();
      expect(validate).not.toHaveBeenCalled();

      // Validation receives raw typing, even when normalization could trim it.
      view().type(" 7 ");
      const invalid = view();
      expect(validate).toHaveBeenLastCalledWith(" 7 ");
      expect(invalid.alert).toMatchObject({ children: "Enter an integer of at least 3" });
      expect(invalid.alert?.id).toBeTruthy();
      expect(invalid.input["aria-invalid"]).toBe(true);
      expect(invalid.input["aria-describedby"]).toBe(invalid.alert?.id);
      expect(invalid.check?.disabled).toBe(true);
      invalid.submit();
      expect(save).not.toHaveBeenCalled();
      expect(focused.blur).not.toHaveBeenCalled();
      expect(view()).toMatchObject({ value: " 7 ", dirty: true, state: "idle" });

      view().type("7");
      const valid = view();
      expect(valid.alert).toBeUndefined();
      expect(valid.input["aria-invalid"]).toBeUndefined();
      expect(valid.input["aria-describedby"]).toBeUndefined();
      expect(valid.check?.disabled).toBe(false);
      if (activation === "Enter") valid.submit();
      else must(valid.check?.onSave, "inline check save")();
      expect(save).toHaveBeenCalledExactlyOnceWith("7");
      expect(focused.blur).toHaveBeenCalledOnce();
      await tick();
      expect(view().check).toBeUndefined();
    },
  );

  it("revalidates a refused draft as the sibling's constraint changes", async () => {
    const save = vi
      .fn<(value: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("write refused"))
      .mockResolvedValueOnce(undefined);
    const view = (limit: number) =>
      inlineView({
        placeholder,
        value: "6",
        save,
        confirm: done,
        validate: (raw) => (Number(raw) >= limit ? `Must be below ${limit}` : null),
      });
    view(10).type("8");
    view(10).submit();
    await tick();
    expect(view(10)).toMatchObject({ value: "8", state: "error", dirty: true });
    expect(view(10).alert).toBeUndefined();

    expect(view(8).alert?.children).toBe("Must be below 8");
    expect(view(7).alert?.children).toBe("Must be below 7");
    expect(view(7).check?.disabled).toBe(true);
    view(7).submit();
    expect(save).toHaveBeenCalledExactlyOnceWith("8");
    expect(view(7).value).toBe("8");

    expect(view(9).alert).toBeUndefined();
    expect(view(9).check?.disabled).toBe(false);
    view(9).submit();
    await tick();
    expect(save.mock.calls).toEqual([["8"], ["8"]]);
    expect(view(9).dirty).toBe(false);
  });

  it.each(["text", "switch"] as const)(
    "dispatches a shared queue in submission order when the %s submits first",
    async (first) => {
      const held = hold();
      const queue = new AsyncWriteQueue();
      const save = vi.fn((_value: string) => (first === "text" ? held.promise : done()));
      const commit = vi.fn((_value: boolean) => (first === "switch" ? held.promise : done()));
      const view = () =>
        render(() => ({
          field: inlineField(InlineEdit({ placeholder, value: "A", save, confirm: done, queue })),
          toggle: useAsyncControl({ key: "switch", value: false, commit, confirm: done, queue }),
        }));
      view().field.type("B");
      if (first === "text") {
        view().field.submit();
        void view().toggle.set(true);
        expect(save).toHaveBeenCalledExactlyOnceWith("B");
        expect(commit).not.toHaveBeenCalled();
      } else {
        void view().toggle.set(true);
        view().field.submit();
        expect(commit).toHaveBeenCalledExactlyOnceWith(true);
        expect(save).not.toHaveBeenCalled();
      }
      expect(view().field.state).toBe("saving");
      expect(view().toggle.state).toBe("saving");
      held.resolve();
      await tick();
      expect(save).toHaveBeenCalledExactlyOnceWith("B");
      expect(commit).toHaveBeenCalledExactlyOnceWith(true);
      if (first === "text") expect(save).toHaveBeenCalledBefore(commit);
      else expect(commit).toHaveBeenCalledBefore(save);
      expect(view().field.state).toBe("saved");
      expect(view().toggle.state).toBe("saved");
    },
  );

  it("calls legacy void onSave with the unnormalized draft and falls back to the prop", () => {
    const onSave = vi.fn<NonNullable<InlineProps["onSave"]>>();
    const view = (value: string) => inlineView({ placeholder, value, onSave });
    view("A").type("  B  ");
    view("A").submit();
    expect(onSave).toHaveBeenCalledExactlyOnceWith("  B  ");
    expect(view("A")).toMatchObject({ value: "A", state: undefined, dirty: false });
    view("A").submit();
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});

describe("PillsInput", () => {
  function setup(buffer: string, trailing?: ReactNode) {
    const events: string[][] = [];
    const onAdd = vi.fn((names: string[]) => {
      events.push(["add", ...names]);
    });
    const onInputValueChange = vi.fn((value: string) => {
      buffer = value;
      events.push(["buffer", value]);
    });
    const onSubmit = vi.fn((raw: string) => {
      events.push(["submit", raw]);
    });
    const tree = render(() =>
      PillsInput({
        items: [],
        inputValue: buffer,
        onInputValueChange,
        onAdd,
        onRemove: vi.fn(),
        onSubmit,
        trailing,
        ariaLabel: "Names",
      }),
    );
    const nodes = jsxNodes<{
      children?: ReactNode;
      onKeyDown?: (event: {
        key: string;
        nativeEvent: { isComposing: boolean };
        preventDefault: () => void;
      }) => void;
    }>(tree);
    const keyDown = must(nodes.find(({ type }) => type === "input")?.props.onKeyDown, "pill input");
    return {
      tree,
      events,
      press: (key: string, isComposing = false) => {
        const preventDefault = vi.fn();
        keyDown({ key, nativeEvent: { isComposing }, preventDefault });
        return preventDefault;
      },
    };
  }

  it("commits and clears the local buffer before submitting its original raw value on Enter", () => {
    const raw = "  alpha, beta  ";
    const view = setup(raw);
    expect(view.press("Enter")).toHaveBeenCalledOnce();
    expect(view.events).toEqual([
      ["add", "alpha", "beta"],
      ["buffer", ""],
      ["submit", raw],
    ]);
  });

  it("does not commit or submit while Enter is composing", () => {
    const view = setup("alpha");
    expect(view.press("Enter", true)).not.toHaveBeenCalled();
    expect(view.events).toEqual([]);
  });

  it("commits a comma without submitting the setting", () => {
    const view = setup(" alpha ");
    expect(view.press(",")).toHaveBeenCalledOnce();
    expect(view.events).toEqual([
      ["add", "alpha"],
      ["buffer", ""],
    ]);
  });

  it("renders a trailing save check inside the relative pills box with its own gutter", () => {
    const onSave = vi.fn();
    const trailing = InlineSaveCheck({ onSave });
    const { tree } = setup("alpha", trailing);
    if (!isValidElement<{ children?: ReactNode; className: string }>(tree))
      throw new Error("Expected pills box");
    expect(tree.props.className.split(" ")).toEqual(
      expect.arrayContaining(["relative", INLINE_SAVE_GUTTER]),
    );
    const children = Children.toArray(tree.props.children).filter(isValidElement);
    expect(children.map(({ type }) => type)).toContain("input");
    expect(children.some(({ props }) => props === trailing.props)).toBe(true);
    const clean = setup("").tree;
    if (!isValidElement<{ className: string }>(clean)) throw new Error("Expected clean pills box");
    expect(clean.props.className.split(" ")).not.toContain(INLINE_SAVE_GUTTER);
  });
});

describe("PendingIcon", () => {
  it("swaps the icon and spinner in the same size slot", () => {
    const ready = PendingIcon({ pending: false, icon: Check, className: "size-5" });
    const pending = PendingIcon({ pending: true, icon: Check, className: "size-5" });
    expect(ready.type).toBe(Check);
    expect(pending.type).toBe(Spinner);
    expect(ready.props).toMatchObject({ className: "size-5" });
    expect(pending.props).toMatchObject({ className: "size-5" });
  });
});
