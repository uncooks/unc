import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POPUP_REPAINT_SETTLE_MS, attachPopupLayerRepaint } from "@/lib/popup-layer-repaint";

interface FakeLayer {
  style: { willChange: string };
  offsetHeight: number;
  reads: number;
  willChangeLog: string[];
}

function fakeLayer(): FakeLayer {
  const layer: FakeLayer = {
    reads: 0,
    willChangeLog: [],
    style: { willChange: "" },
    offsetHeight: 0,
  };
  const style = { value: "" };
  Object.defineProperty(layer.style, "willChange", {
    get: () => style.value,
    set: (v: string) => {
      style.value = v;
      layer.willChangeLog.push(v);
    },
  });
  Object.defineProperty(layer, "offsetHeight", {
    get: () => {
      layer.reads += 1;
      return 100;
    },
  });
  return layer;
}

let observers: { callback: () => void; observed: Element[]; disconnected: boolean }[] = [];
let frames: Map<number, () => void>;
let nextFrame = 1;

beforeEach(() => {
  vi.useFakeTimers();
  observers = [];
  frames = new Map();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      entry: { callback: () => void; observed: Element[]; disconnected: boolean };
      constructor(callback: () => void) {
        this.entry = { callback, observed: [], disconnected: false };
        observers.push(this.entry);
      }
      observe(target: Element) {
        this.entry.observed.push(target);
        // Browsers deliver an initial callback after `observe`.
        queueMicrotask(() => {
          if (!this.entry.disconnected) this.entry.callback();
        });
      }
      disconnect() {
        this.entry.disconnected = true;
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    frames.delete(id);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function flushFrames() {
  const pending = [...frames.values()];
  frames.clear();
  for (const cb of pending) cb();
}

function setup() {
  const layer = fakeLayer();
  const popup = { parentElement: layer } as never as HTMLElement;
  const detach = attachPopupLayerRepaint(popup);
  return { layer, popup, detach };
}

describe("attachPopupLayerRepaint", () => {
  it("repaints the positioner once the open has settled", async () => {
    const { layer, popup } = setup();
    expect(observers[0]?.observed).toEqual([popup]);
    await vi.advanceTimersByTimeAsync(POPUP_REPAINT_SETTLE_MS - 1);
    expect(layer.willChangeLog).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(layer.willChangeLog).toEqual(["transform"]);
    expect(layer.reads).toBe(1);

    flushFrames();
    expect(layer.willChangeLog).toEqual(["transform", ""]);
  });

  it("repaints again after the popup resizes, once the size holds", async () => {
    const { layer } = setup();
    await vi.advanceTimersByTimeAsync(POPUP_REPAINT_SETTLE_MS);
    flushFrames();

    // Two resizes inside one settle window collapse into one repaint.
    observers[0]?.callback();
    await vi.advanceTimersByTimeAsync(50);
    observers[0]?.callback();
    await vi.advanceTimersByTimeAsync(POPUP_REPAINT_SETTLE_MS);
    flushFrames();

    expect(layer.reads).toBe(2);
    expect(layer.willChangeLog).toEqual(["transform", "", "transform", ""]);
  });

  it("does nothing after cleanup", async () => {
    const { layer, detach } = setup();
    detach();
    expect(observers[0]?.disconnected).toBe(true);
    await vi.advanceTimersByTimeAsync(POPUP_REPAINT_SETTLE_MS * 2);
    expect(layer.willChangeLog).toEqual([]);
  });

  it("cancels a pending frame on cleanup", async () => {
    const { layer, detach } = setup();
    await vi.advanceTimersByTimeAsync(POPUP_REPAINT_SETTLE_MS);
    expect(frames.size).toBe(1);
    detach();
    expect(frames.size).toBe(0);
    expect(layer.willChangeLog).toEqual(["transform"]);
  });

  it("is a no-op without ResizeObserver", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    const { layer, detach } = setup();
    detach();
    expect(layer.willChangeLog).toEqual([]);
  });
});
