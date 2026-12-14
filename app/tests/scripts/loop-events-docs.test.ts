import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderLoopEventsDocs } from "../../scripts/loop-events-docs";

describe("loop events reference", () => {
  it("publishes the docs page byte-for-byte from the loop event registry", () => {
    expect(
      readFileSync(new URL("../../../docs/reference/loop-events.md", import.meta.url), "utf8"),
    ).toBe(renderLoopEventsDocs());
  });
});
