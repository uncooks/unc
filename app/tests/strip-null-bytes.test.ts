import { describe, expect, it } from "vitest";
import { stripNullBytes } from "@/server/engine/events";
import type { JsonValue } from "@/lib/json-value";

describe("stripNullBytes", () => {
  it("returns the same reference when no NUL is present", () => {
    const v: JsonValue = { a: "hello", b: ["c", 1, false, null], d: { e: "world" } };
    expect(stripNullBytes(v)).toBe(v);
  });

  it("strips NUL from a top-level string", () => {
    expect(stripNullBytes("hello\0world")).toBe("helloworld");
  });

  it("strips NUL from a nested string in an object", () => {
    const out = stripNullBytes({ msg: "ab\0cd", n: 1 }) as { msg: string; n: number };
    expect(out.msg).toBe("abcd");
    expect(out.n).toBe(1);
  });

  it("strips NUL from a string inside an array", () => {
    const out = stripNullBytes(["a", "b\0c", "d"]) as string[];
    expect(out).toEqual(["a", "bc", "d"]);
  });

  it("recurses through deep structures", () => {
    const v: JsonValue = {
      changedFiles: [
        { path: "a.txt", diff: "diff\0body" },
        { path: "b.txt", diff: "clean" },
      ],
    };
    const out = stripNullBytes(v) as {
      changedFiles: { path: string; diff: string }[];
    };
    expect(out.changedFiles[0]?.diff).toBe("diffbody");
    expect(out.changedFiles[1]?.diff).toBe("clean");
  });

  it("preserves primitives unchanged", () => {
    expect(stripNullBytes(42)).toBe(42);
    expect(stripNullBytes(true)).toBe(true);
    expect(stripNullBytes(null)).toBe(null);
  });
});
