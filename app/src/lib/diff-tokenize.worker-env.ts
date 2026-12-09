/**
 * The DOM a worker lacks, as far as the tokenizer's import graph needs it.
 *
 * refractor → parse-entities → decode-named-character-reference, and the
 * bundler resolves that last one through the client's `browser` condition to
 * its DOM build, which calls `document.createElement("i")` at import. In a
 * worker that throws before the first message is handled.
 *
 * The element echoes what it is given, which the DOM build reads as "not a
 * named reference": an entity in a Prism token attribute (the only place
 * refractor decodes one) stays literal instead of decoding wrongly.
 *
 * Imported FIRST by the worker entry: side-effect imports evaluate in order.
 */
if (typeof document === "undefined") {
  const element = { innerHTML: "", textContent: "" };
  Object.defineProperty(element, "textContent", { get: () => element.innerHTML });
  Object.defineProperty(globalThis, "document", {
    value: { createElement: () => element },
    configurable: true,
  });
}
