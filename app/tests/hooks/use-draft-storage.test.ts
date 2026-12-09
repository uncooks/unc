import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DRAFT_SAVE_DEBOUNCE_MS, DraftWriter, createDraftStore } from "@/hooks/use-draft-storage";

const KEY = "unc.taskChatDraft.t1";

function stubStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  });
  return items;
}

describe("DraftWriter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("persists a live capture equal to a delivered but unsaved value", () => {
    // Navigation unmounts the composer after the erase reached the store and
    // before the debounced write: the editor equals the store, storage does not.
    const items = stubStorage({ [KEY]: "hello" });
    const store = createDraftStore("hello");
    const writer = new DraftWriter(KEY, store);
    writer.schedule("");
    expect(store.getSnapshot()).toBe("");
    expect(items.get(KEY)).toBe("hello");

    writer.capture("");
    expect(items.has(KEY)).toBe(false);
    vi.advanceTimersByTime(DRAFT_SAVE_DEBOUNCE_MS);
    expect(items.has(KEY)).toBe(false);
  });

  it("persists a live capture the store has not received", () => {
    // A reload inside the editor's own change debounce: the erase never
    // reached setDraft.
    const items = stubStorage({ [KEY]: "hello" });
    const store = createDraftStore("hello");
    new DraftWriter(KEY, store).capture("");
    expect(items.has(KEY)).toBe(false);
    expect(store.getSnapshot()).toBe("");
  });

  it("an untouched capture keeps a newer draft another tab saved", () => {
    // This tab loaded with an empty draft; another tab then saved one under
    // the same key. Closing or reloading this tab must not erase it.
    const store = createDraftStore("");
    const items = stubStorage({ [KEY]: "from the other tab" });
    new DraftWriter(KEY, store).capture("");
    expect(items.get(KEY)).toBe("from the other tab");
  });

  it("flush writes the pending value once and cancels its timer", () => {
    const items = stubStorage();
    const setItem = vi.spyOn(localStorage, "setItem");
    const writer = new DraftWriter(KEY, createDraftStore(""));
    writer.schedule("typed");
    writer.flush();
    expect(items.get(KEY)).toBe("typed");
    vi.advanceTimersByTime(DRAFT_SAVE_DEBOUNCE_MS);
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("an immediate write cancels an older pending value", () => {
    const items = stubStorage();
    const writer = new DraftWriter(KEY, createDraftStore(""));
    writer.schedule("older");
    writer.writeNow("newer");
    vi.advanceTimersByTime(DRAFT_SAVE_DEBOUNCE_MS);
    writer.flush();
    expect(items.get(KEY)).toBe("newer");
  });

  it("flush without a pending value writes nothing", () => {
    const items = stubStorage({ [KEY]: "kept" });
    const setItem = vi.spyOn(localStorage, "setItem");
    const removeItem = vi.spyOn(localStorage, "removeItem");
    const writer = new DraftWriter(KEY, createDraftStore("kept"));
    writer.flush();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(items.get(KEY)).toBe("kept");
  });
});
