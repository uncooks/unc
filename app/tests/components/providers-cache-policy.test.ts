import { describe, expect, it } from "vitest";
import { CACHE_BUSTER, CACHE_SCHEMA_VERSION, isNonPersistedQuery } from "@/lib/client-cache/policy";
import { TASK_ENTITY_SHAPE_FINGERPRINT } from "@/lib/task-state/entity";

describe("persisted query cache compatibility", () => {
  it("pins the cache schema for persisted query shapes", () => {
    expect(CACHE_SCHEMA_VERSION).toBe("14");
  });

  it("folds the task entity shape into the buster, so a renamed field discards old rows", () => {
    expect(TASK_ENTITY_SHAPE_FINGERPRINT).toMatch(/^[0-9a-z]+$/);
    expect(CACHE_BUSTER.split(":").slice(0, 2)).toEqual([
      CACHE_SCHEMA_VERSION,
      TASK_ENTITY_SHAPE_FINGERPRINT,
    ]);
  });

  it.each(["get", "list", "futureRead"])("never persists document.%s queries", (procedure) => {
    expect(
      isNonPersistedQuery([
        ["document", procedure],
        { input: { projectId: "p-1" }, type: "query" },
      ]),
    ).toBe(true);
  });

  it("keeps project shell queries eligible for persistence", () => {
    expect(isNonPersistedQuery([["project", "get"], { input: { id: "p-1" }, type: "query" }])).toBe(
      false,
    );
  });
});
