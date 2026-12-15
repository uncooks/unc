/**
 * Which query results are allowed into the cross-session IndexedDB cache.
 *
 * The predicate mixes two matching rules: an exact-match `Set` and a handful of
 * `startsWith` prefixes. A path put in the wrong one does nothing at all and
 * says nothing about it — `NON_PERSISTED_QUERY_PATHS.has("diff.")` is false for
 * every real key, so an exclusion written that way would look present in the
 * source and be absent at runtime.
 */

import { describe, expect, it } from "vitest";
import { isNonPersistedQuery } from "@/components/providers";

/** A tRPC query key: `[[...path], { input, type }]`. */
function key(path: string, input?: Record<string, string>) {
  return [path.split("."), { input, type: "query" }];
}

describe("isNonPersistedQuery", () => {
  it("keeps authoritative notification snapshots out of the persisted cache", () => {
    expect(isNonPersistedQuery(key("notifications.list"))).toBe(true);
  });

  it("keeps invitation redeem tokens out of the persisted cache", () => {
    expect(isNonPersistedQuery(key("invitation.list", { accountId: "a-1" }))).toBe(true);
  });

  it("does not persist the viewer-filtered channel roster", () => {
    expect(isNonPersistedQuery(key("task.channels.list", { taskId: "t-1" }))).toBe(true);
  });

  it("does not persist viewer-authorized Slack names", () => {
    expect(
      isNonPersistedQuery(key("task.slackMentionNames", { taskId: "t-1", channelId: "c-1" })),
    ).toBe(true);
  });

  it("keeps staged memory bodies out of the persisted cache", () => {
    expect(isNonPersistedQuery(key("memory.getStage", { projectId: "p-1", stageId: "s-1" }))).toBe(
      true,
    );
  });

  it("keeps every diff read out of the persisted cache", () => {
    // Snapshot patches and file contents belong to the review drawer, not shell storage.
    expect(isNonPersistedQuery(key("diff.getScopeDiff", { scope: "uncommitted" }))).toBe(true);
    expect(isNonPersistedQuery(key("diff.getFileDiff", { path: "a.ts" }))).toBe(true);
    expect(
      isNonPersistedQuery(key("diff.getSnapshotContent", { snapshotId: "snapshot", path: "a.ts" })),
    ).toBe(true);
  });

  it("keeps repository setup and cutover capability reads out of the persisted cache", () => {
    expect(isNonPersistedQuery(key("projectRemotes.get", { projectId: "p" }))).toBe(true);
    expect(isNonPersistedQuery(key("projectRemotes.coverage", { repoUrl: "https://x/y" }))).toBe(
      true,
    );
    expect(isNonPersistedQuery(key("remoteCutover.surfaces"))).toBe(true);
  });

  it("keeps shell queries in kv and memberships in the entity checkpoint", () => {
    expect(isNonPersistedQuery(key("task.list"))).toBe(true);
    expect(isNonPersistedQuery(key("task.listDone"))).toBe(true);
    expect(isNonPersistedQuery(key("project.get"))).toBe(false);
    expect(isNonPersistedQuery(key("user.getSelf"))).toBe(false);
  });

  it("keeps every task-detail slice out of shell-query storage", () => {
    // Versioned detail rows have separate storage and freshness tracking.
    for (const path of [
      "task.actions",
      "task.planSlice",
      "task.todoSlice",
      "task.resultSlice",
      "task.artifactSlice",
      "task.agentSlice",
      "task.validationSlice",
      "task.taskMetaSlice",
      "task.runtimeSlice",
      "task.goalSlice",
      "task.documentsSlice",
      "task.getValidationTarget",
      "task.projectSetupSlice",
      "task.repositorySetup",
      "project.listRepoFiles",
      "project.checkBranchExists",
      "task.childrenSlice",
    ]) {
      expect(isNonPersistedQuery(key(path, { taskId: "t-1" }))).toBe(true);
    }
  });

  it("keeps the exact-match exclusions working", () => {
    expect(isNonPersistedQuery(key("task.snapshot"))).toBe(true);
    expect(isNonPersistedQuery(key("task.getArtifact"))).toBe(true);
    expect(isNonPersistedQuery(key("analytics.anything"))).toBe(true);
    expect(isNonPersistedQuery(key("document.get"))).toBe(true);
  });

  it("ignores a flat key from another library rather than throwing on it", () => {
    expect(isNonPersistedQuery(["some-other-lib", "thing"])).toBe(false);
  });
});
