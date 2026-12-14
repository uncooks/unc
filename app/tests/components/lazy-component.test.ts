/**
 * `lazyComponent` renders its fallback until the module arrives and the
 * component itself afterwards, without suspending. The vitest environment has
 * no DOM, so effects never run here: these cases cover the first render and
 * `preload()`, which decide what a mount shows on its first frame.
 */

import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { lazyComponent } from "@/components/lazy-component";

interface Props {
  label: string;
}

function Real({ label }: Props) {
  return createElement("b", null, label);
}

function render(Component: ComponentType<Props>, label = "body") {
  return renderToStaticMarkup(createElement(Component, { label }));
}

describe("lazyComponent", () => {
  it("renders the fallback with the props before the module arrives", () => {
    const Lazy = lazyComponent(() => Promise.resolve(Real), {
      fallback: ({ label }) => createElement("i", null, label),
    });
    expect(render(Lazy)).toBe("<i>body</i>");
  });

  it("renders nothing before the module arrives when there is no fallback", () => {
    const Lazy = lazyComponent(() => Promise.resolve(Real));
    expect(render(Lazy)).toBe("");
  });

  it("renders the component on the first frame once preload resolved", async () => {
    const Lazy = lazyComponent(() => Promise.resolve(Real), {
      fallback: () => createElement("i", null, "wait"),
    });
    await Lazy.preload();
    expect(render(Lazy)).toBe("<b>body</b>");
  });

  it("loads the module once across preload calls", async () => {
    const load = vi.fn(() => Promise.resolve(Real));
    const Lazy = lazyComponent(load);
    await Promise.all([Lazy.preload(), Lazy.preload()]);
    await Lazy.preload();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps the fallback after a failed load and retries on the next preload", async () => {
    const load = vi
      .fn<() => Promise<ComponentType<Props>>>()
      .mockRejectedValueOnce(new Error("chunk failed"))
      .mockResolvedValueOnce(Real);
    const Lazy = lazyComponent(load, { fallback: () => createElement("i", null, "wait") });
    await expect(Lazy.preload()).rejects.toThrow("chunk failed");
    expect(render(Lazy)).toBe("<i>wait</i>");
    await Lazy.preload();
    expect(load).toHaveBeenCalledTimes(2);
    expect(render(Lazy)).toBe("<b>body</b>");
  });
});
