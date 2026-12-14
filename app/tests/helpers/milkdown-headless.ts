/**
 * A Milkdown parser and serializer in the node test environment.
 *
 * `Editor.create()` needs a DOM only for the editor view, which starts after
 * the parser and serializer are ready. A few globals carry it that far: the
 * ctx timers dispatch events on `globalThis`, and `rootCtx` reads
 * `document.body`. The view plugin then throws on `document.createElement`,
 * which is expected and swallowed.
 */
import { Editor, parserCtx, schemaCtx, serializerCtx, SerializerReady } from "@milkdown/kit/core";
import type { TimerType, MilkdownPlugin } from "@milkdown/kit/ctx";
import type { Node as PMNode, Schema } from "@milkdown/kit/prose/model";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";

export interface HeadlessMilkdown {
  schema: Schema;
  parse: (markdown: string) => PMNode;
  serialize: (doc: PMNode) => string;
}

function installGlobals(): void {
  if (!Reflect.has(globalThis, "addEventListener")) {
    const target = new EventTarget();
    Reflect.set(globalThis, "addEventListener", target.addEventListener.bind(target));
    Reflect.set(globalThis, "removeEventListener", target.removeEventListener.bind(target));
    Reflect.set(globalThis, "dispatchEvent", target.dispatchEvent.bind(target));
  }
  if (!Reflect.has(globalThis, "document")) Reflect.set(globalThis, "document", { body: null });
}

/** Build commonmark + gfm + `plugins`, in the order the app registers them. */
export async function headlessMilkdown(
  plugins: MilkdownPlugin[],
  ready: TimerType = SerializerReady,
): Promise<HeadlessMilkdown> {
  installGlobals();
  const captured: { api?: HeadlessMilkdown } = {};
  const capture: MilkdownPlugin = (ctx) => async () => {
    await ctx.wait(ready);
    const parser = ctx.get(parserCtx);
    const serializer = ctx.get(serializerCtx);
    captured.api = {
      schema: ctx.get(schemaCtx),
      parse: (md) => parser(md),
      serialize: (doc) => serializer(doc),
    };
  };
  const editor = Editor.make().use(commonmark).use(plugins).use(gfm).use(capture);
  await editor.create().catch(() => undefined);
  if (!captured.api) throw new Error("headlessMilkdown: parser and serializer never became ready");
  return captured.api;
}
