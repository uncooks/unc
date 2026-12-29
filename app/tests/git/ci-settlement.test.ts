import {
  forgeFailureReason,
  publicFailureReason,
  pushFailureReason,
} from "@/server/engine/chat-failure-copy";
import { describe, expect, it } from "vitest";
import {
  gitHubCheckRunSettlement,
  gitHubWorkflowJobProgress,
  gitLabPipelineSettlement,
  type CiSettlement,
} from "@/server/git/ci-settlement";
import {
  ciCheckKey,
  isCurrentCiStatusRevision,
  deriveCiProgress,
  gitHubJobKey,
  mergeCiRun,
  normalizeCiTimestamp,
  withCiRunUpdate,
  type CiRun,
} from "@/lib/ci-status";

/** The gate part of a settlement, without its `ciRun` progress. */
function gate(settlement: CiSettlement | null): Omit<CiSettlement, "progress"> | null {
  if (!settlement) return null;
  return Object.fromEntries(
    Object.entries(settlement).filter(([key]) => key !== "progress"),
  ) as Omit<CiSettlement, "progress">;
}
import {
  GitProviderMergeRefusedError,
  GitProviderError,
  isTransientNetworkError,
} from "@/server/git/errors";
import { isTransientProviderError } from "@/server/external-failure/classify";
import { describeProviderMergeRefusal } from "@/server/git/merge-rejection";
import {
  inferGitProvider,
  parseGitHubRepoUrl,
  parseGitLabRepoUrl,
  repositoryIdentityKey,
  sameRepositoryUrl,
} from "@/server/git/repo-url";

describe("ci-settlement", () => {
  describe("gitLabPipelineSettlement", () => {
    const builds = [
      { id: 1, name: "lint", status: "success" },
      { id: 2, name: "test", status: "failed" },
      { id: 3, name: "deploy", status: "skipped" },
      { id: 4, name: "release", status: "manual" },
    ];

    it("partitions every build of a failed pipeline", () => {
      expect(gate(gitLabPipelineSettlement("failed", builds))).toEqual({
        kind: "completed",
        succeeded: ["lint"],
        failed: ["test"],
        failedJobs: [{ name: "test", id: "2" }],
        cleared: ["deploy", "release"],
      });
    });

    // https://docs.gitlab.com/ci/yaml/#allow_failure
    it.each([true, undefined])(
      "clears failed builds of a successful pipeline with allow_failure=%s",
      (allow_failure) => {
        const settlement = gitLabPipelineSettlement(
          "success",
          [{ id: 2, name: "optional", status: "failed", allow_failure }],
          41,
        );
        expect(settlement).toEqual({
          kind: "completed",
          succeeded: [],
          failed: [],
          failedJobs: [],
          cleared: ["optional"],
          progress: {
            pipelineId: 41,
            jobs: [{ key: "optional", id: 2, name: "optional", status: "cleared", final: true }],
          },
        });
      },
    );

    // https://docs.gitlab.com/api/jobs/#list-all-jobs-by-pipeline
    it("excludes allowed failures from a failed pipeline", () => {
      expect(
        gate(
          gitLabPipelineSettlement("failed", [
            ...builds,
            { id: 5, name: "optional", status: "failed", allow_failure: true },
          ]),
        ),
      ).toEqual({
        kind: "completed",
        succeeded: ["lint"],
        failed: ["test"],
        failedJobs: [{ name: "test", id: "2" }],
        cleared: ["deploy", "release", "optional"],
      });
    });

    it("records nothing for a terminal pipeline with no passed or failed build", () => {
      expect(
        gitLabPipelineSettlement("failed", [{ id: 3, name: "deploy", status: "skipped" }]),
      ).toBe(null);
    });

    it("reports running, pending and created builds of a running pipeline", () => {
      expect(
        gate(
          gitLabPipelineSettlement("running", [
            { id: 1, name: "lint", status: "success" },
            { id: 2, name: "test", status: "running" },
            { id: 3, name: "e2e", status: "pending" },
            { id: 4, name: "deploy", status: "created" },
          ]),
        ),
      ).toEqual({ kind: "running", running: ["test", "e2e", "deploy"] });
    });

    it.each(["canceled", "skipped"])("clears every build of a %s pipeline", (status) => {
      expect(gate(gitLabPipelineSettlement(status, builds))).toEqual({
        kind: "cleared",
        cleared: ["lint", "test", "deploy", "release"],
      });
    });

    it("ignores statuses it has no mapping for", () => {
      expect(gitLabPipelineSettlement("manual", builds)).toBe(null);
    });
  });

  describe("gitHubCheckRunSettlement", () => {
    it("maps a failure with its title, summary and job id", () => {
      expect(
        gate(
          gitHubCheckRunSettlement({
            id: 9,
            name: "test",
            status: "completed",
            conclusion: "failure",
            output: { title: "boom", summary: "details" },
          }),
        ),
      ).toEqual({
        kind: "completed",
        succeeded: [],
        failed: ["test"],
        failedJobs: [{ name: "test", id: "9" }],
        cleared: [],
        errorByCheck: { test: "boom" },
        outputSummary: "details",
      });
    });

    // https://docs.github.com/en/rest/checks/runs#update-a-check-run
    it.each(["timed_out", "action_required"])(
      "keeps %s as a failure in checks and workflow jobs",
      (conclusion) => {
        const run = { id: 9, name: "test", status: "completed", conclusion };
        expect(gitHubCheckRunSettlement(run)).toMatchObject({
          kind: "completed",
          failed: ["test"],
          failedJobs: [{ name: "test", id: "9" }],
          cleared: [],
          progress: { jobs: [{ key: "test", id: 9, name: "test", status: "failure" }] },
        });
        expect(gitHubWorkflowJobProgress({ ...run, run_id: 123 })).toEqual({
          jobs: [{ key: "123/test", id: 9, name: "test", status: "failure" }],
        });
      },
    );

    it("maps a success", () => {
      expect(
        gate(
          gitHubCheckRunSettlement({
            id: 9,
            name: "lint",
            status: "completed",
            conclusion: "success",
          }),
        ),
      ).toEqual({
        kind: "completed",
        succeeded: ["lint"],
        failed: [],
        failedJobs: [],
        cleared: [],
      });
    });

    it.each(["cancelled", "neutral", "skipped", "stale"])("clears a %s run", (conclusion) => {
      expect(
        gate(gitHubCheckRunSettlement({ id: 9, name: "lint", status: "completed", conclusion })),
      ).toEqual({ kind: "cleared", cleared: ["lint"] });
    });

    it("reports an unfinished run as running", () => {
      expect(
        gate(gitHubCheckRunSettlement({ id: 9, name: "lint", status: "queued", conclusion: null })),
      ).toEqual({ kind: "running", running: ["lint"] });
    });
  });

  describe("progress", () => {
    it("reports every GitLab build of a running pipeline with its pipeline id", () => {
      expect(
        gitLabPipelineSettlement(
          "running",
          [
            {
              id: 1,
              name: "lint",
              status: "success",
              started_at: "2026-10-18 08:00:00 UTC",
              finished_at: "2026-10-18 08:00:38 UTC",
            },
            { id: 2, name: "test", status: "failed" },
            { id: 3, name: "e2e", status: "running", started_at: "2026-10-18T08:01:00.250Z" },
            { id: 4, name: "deploy", status: "created" },
            { id: 5, name: "release", status: "manual" },
          ],
          8812,
        )?.progress,
      ).toEqual({
        pipelineId: 8812,
        jobs: [
          {
            key: "lint",
            id: 1,
            name: "lint",
            status: "success",
            startedAt: "2026-10-18T08:00:00Z",
            finishedAt: "2026-10-18T08:00:38Z",
          },
          { key: "test", id: 2, name: "test", status: "failure" },
          { key: "e2e", id: 3, name: "e2e", status: "running", startedAt: "2026-10-18T08:01:00Z" },
          { key: "deploy", id: 4, name: "deploy", status: "queued" },
          { key: "release", id: 5, name: "release", status: "cleared" },
        ],
      });
    });

    it("marks only clears that can never resume under the same id as final", () => {
      const builds = [
        { id: 1, name: "lint", status: "success" },
        { id: 2, name: "flaky", status: "failed" },
        { id: 3, name: "optional", status: "failed", allow_failure: true },
        { id: 4, name: "test", status: "canceled" },
        { id: 5, name: "deploy", status: "skipped" },
        { id: 6, name: "release", status: "manual" },
      ];
      const settlement = gitLabPipelineSettlement("success", builds, 900);
      expect(gate(settlement)).toEqual({
        kind: "completed",
        succeeded: ["lint"],
        failed: [],
        failedJobs: [],
        cleared: ["flaky", "optional", "test", "deploy", "release"],
      });
      const final = (update: { jobs: readonly { key: string; final?: true }[] } | undefined) =>
        Object.fromEntries((update?.jobs ?? []).map((job) => [job.key, job.final ?? false]));
      expect(final(settlement?.progress)).toEqual({
        lint: false,
        flaky: true,
        optional: true,
        test: true,
        deploy: false,
        release: false,
      });
      expect(final(gitLabPipelineSettlement("failed", builds, 900)?.progress)).toMatchObject({
        flaky: false,
        optional: true,
        test: true,
        deploy: false,
        release: false,
      });
      expect(
        final(
          gitHubCheckRunSettlement({
            id: 7,
            name: "docs",
            status: "completed",
            conclusion: "skipped",
          }).progress,
        ),
      ).toEqual({ docs: true });
      expect(
        final(
          gitHubWorkflowJobProgress({
            id: 8,
            run_id: 1,
            name: "docs",
            status: "completed",
            conclusion: "cancelled",
          }) ?? undefined,
        ),
      ).toEqual({ "1/docs": true });
    });

    it("keys an Actions check run and its workflow job by run, without a start while queued", () => {
      const run = gitHubCheckRunSettlement({
        id: 456,
        name: "test",
        status: "queued",
        details_url: "https://github.com/o/r/actions/runs/123/job/456",
        started_at: "2026-10-18T08:00:00Z",
        check_suite: { id: 77 },
      }).progress;
      const job = gitHubWorkflowJobProgress({
        id: 456,
        run_id: 123,
        name: "test",
        status: "in_progress",
        started_at: "2026-10-18T08:00:05Z",
        check_run_url: "https://api.github.com/repos/o/r/check-runs/456",
      });
      expect(run?.jobs).toEqual([{ key: "123/test", id: 456, name: "test", status: "queued" }]);
      expect(job?.jobs).toEqual([
        {
          key: "123/test",
          id: 456,
          name: "test",
          status: "running",
          startedAt: "2026-10-18T08:00:05Z",
        },
      ]);
    });

    it("scopes a non-Actions check run to its suite", () => {
      expect(
        gitHubJobKey("lint", { detailsUrl: "https://ci.example/build/1", checkSuiteId: 9 }),
      ).toBe("suite:9/lint");
    });

    it("normalizes hook and API timestamps to whole UTC seconds", () => {
      expect(normalizeCiTimestamp("2026-10-18 10:00:01 +0200")).toBe("2026-10-18T08:00:01Z");
      expect(normalizeCiTimestamp("2026-10-18T08:00:01.999Z")).toBe("2026-10-18T08:00:01Z");
      expect(normalizeCiTimestamp("not a date")).toBeUndefined();
    });
  });

  describe("mergeCiRun", () => {
    const pipeline = (pipelineId: number, jobs: CiRun["jobs"]): CiRun => ({ pipelineId, jobs });

    it("replaces the record for a newer pipeline on the same head", () => {
      const branch = pipeline(10, {
        lint: { id: 1, name: "lint", status: "success", startedAt: "2026-10-18T07:00:00Z" },
        docs: { id: 2, name: "docs", status: "success" },
      });
      expect(
        mergeCiRun(branch, {
          pipelineId: 11,
          jobs: [{ key: "lint", id: 5, name: "lint", status: "running" }],
        }),
      ).toEqual(pipeline(11, { lint: { id: 5, name: "lint", status: "running" } }));
    });

    it("ignores a late delivery for an older pipeline", () => {
      const current = pipeline(11, { lint: { id: 5, name: "lint", status: "running" } });
      expect(
        mergeCiRun(current, {
          pipelineId: 10,
          jobs: [{ key: "lint", id: 1, name: "lint", status: "success" }],
        }),
      ).toBe(current);
    });

    it("replaces a retried job and drops the old attempt's finish", () => {
      const current = pipeline(11, {
        test: {
          id: 5,
          name: "test",
          status: "failure",
          startedAt: "2026-10-18T08:00:00Z",
          finishedAt: "2026-10-18T08:02:00Z",
        },
      });
      expect(
        mergeCiRun(current, {
          pipelineId: 11,
          jobs: [
            {
              key: "test",
              id: 9,
              name: "test",
              status: "running",
              startedAt: "2026-10-18T08:05:00Z",
            },
          ],
        }),
      ).toEqual(
        pipeline(11, {
          test: { id: 9, name: "test", status: "running", startedAt: "2026-10-18T08:05:00Z" },
        }),
      );
    });

    it("ignores an older attempt and a lower status for the same job", () => {
      const current = pipeline(11, {
        test: { id: 9, name: "test", status: "success", startedAt: "2026-10-18T08:05:00Z" },
      });
      expect(
        mergeCiRun(current, {
          pipelineId: 11,
          jobs: [
            { key: "test", id: 5, name: "test", status: "failure" },
            { key: "test", id: 9, name: "test", status: "running" },
          ],
        }),
      ).toEqual(current);
    });

    it("moves a job forward and keeps its start", () => {
      expect(
        mergeCiRun(
          pipeline(11, {
            test: { id: 9, name: "test", status: "running", startedAt: "2026-10-18T08:05:00Z" },
          }),
          {
            pipelineId: 11,
            jobs: [
              {
                key: "test",
                id: 9,
                name: "test",
                status: "success",
                finishedAt: "2026-10-18T08:06:00Z",
              },
              { key: "e2e", id: 10, name: "e2e", status: "cleared" },
            ],
          },
        ),
      ).toEqual(
        pipeline(11, {
          test: {
            id: 9,
            name: "test",
            status: "success",
            startedAt: "2026-10-18T08:05:00Z",
            finishedAt: "2026-10-18T08:06:00Z",
          },
        }),
      );
    });

    it("keeps long matrix jobs that share a ci_ key apart", () => {
      const a = "integration-tests (ubuntu-latest, postgres-16)";
      const b = "integration-tests (ubuntu-latest, postgres-17)";
      expect(ciCheckKey(a)).toBe(ciCheckKey(b));
      const refData = withCiRunUpdate(
        {},
        {
          jobs: [
            { key: gitHubJobKey(a, { runId: 1 }), id: 101, name: a, status: "running" },
            { key: gitHubJobKey(b, { runId: 1 }), id: 102, name: b, status: "running" },
            { key: gitHubJobKey("build", { runId: 1 }), id: 103, name: "build", status: "success" },
            { key: gitHubJobKey("build", { runId: 2 }), id: 201, name: "build", status: "queued" },
          ],
        },
      );
      expect(deriveCiProgress(refData)).toMatchObject({
        total: 4,
        counts: { success: 1, failure: 0, running: 2, queued: 1 },
        active: true,
      });
    });
  });

  it("includes the names of succeeded, failed and cleared builds in the settlement", () => {
    expect(
      gitLabPipelineSettlement("failed", [
        { name: "a", status: "success" },
        { name: "b", status: "failed" },
        { name: "c", status: "skipped" },
      ]),
    ).toMatchObject({ kind: "completed", succeeded: ["a"], failed: ["b"], cleared: ["c"] });
  });
});

describe("merge-rejection", () => {
  const refusal = (status: number, providerMessage: string | null = null) =>
    new GitProviderMergeRefusedError(`HTTP ${String(status)}`, status, providerMessage);

  describe("describeProviderMergeRefusal", () => {
    it("names the publication's base branch when the pre-merge read saw conflicts", () => {
      expect(
        describeProviderMergeRefusal({
          provider: "github",
          error: refusal(405, "Pull Request is not mergeable"),
          baseBranch: "dev",
          mergeable: false,
        }),
      ).toBe("GitHub refused the merge: the pull request has conflicts with `dev`");
    });

    it("keeps the provider's message when mergeability does not explain the refusal", () => {
      expect(
        describeProviderMergeRefusal({
          provider: "gitlab",
          error: refusal(406, "Branch cannot be merged"),
          baseBranch: "main",
          mergeable: null,
        }),
      ).toBe("GitLab refused the merge: Branch cannot be merged");
    });

    it.each([
      [409, "the pull request head changed since this Result was submitted"],
      [401, "the access token is not allowed to merge this pull request"],
      [403, "the access token is not allowed to merge this pull request"],
      [404, "the pull request was not found"],
      [422, "HTTP 422"],
    ])("falls back by status %i without a provider message", (status, reason) => {
      expect(
        describeProviderMergeRefusal({
          provider: "github",
          error: refusal(status),
          baseBranch: "main",
          mergeable: null,
        }),
      ).toBe(`GitHub refused the merge: ${reason}`);
    });
  });
});

describe("transient-errors", () => {
  function named(name: string, message: string): Error {
    const error = new Error(message);
    error.name = name;
    return error;
  }

  describe("isTransientProviderError", () => {
    it.each([
      [408, true],
      [425, true],
      [429, true],
      [500, true],
      [502, true],
      [503, true],
      [504, true],
      [400, false],
      [401, false],
      [403, false],
      [404, false],
      [409, false],
      [422, false],
      [501, true],
    ])("classifies provider status %i as transient=%s", (status, transient) => {
      expect(isTransientProviderError(new GitProviderError(`HTTP ${String(status)}`, status))).toBe(
        transient,
      );
    });

    it.each([
      ["a provider network failure without a status", new GitProviderError("fetch failed"), true],
      ["a merge refusal", new GitProviderMergeRefusedError("refused", 409, null), false],
      [
        "an undici connect timeout",
        new Error("Connect Timeout Error (attempted address: gitlab.com:443, timeout: 10000ms)"),
        true,
      ],
      [
        "fetch failed with an ECONNRESET cause",
        new Error("fetch failed", { cause: new Error("read ECONNRESET") }),
        true,
      ],
      ["a refused connection", new Error("connect ECONNREFUSED 10.0.0.1:443"), true],
      ["an aborted request", named("AbortError", "This operation was aborted"), true],
      ["a timed-out signal", named("TimeoutError", "The operation timed out"), true],
      ["an unrelated error", new Error("kaboom"), false],
    ])("classifies %s", (_, error, transient) => {
      expect(isTransientProviderError(error)).toBe(transient);
    });

    it("stops at a cyclic cause chain", () => {
      const outer = new Error("outer");
      const inner = new Error("inner", { cause: outer });
      Object.assign(outer, { cause: inner });
      expect(isTransientNetworkError(outer)).toBe(false);
    });
  });
});

describe("repo-url", () => {
  describe("parseGitHubRepoUrl", () => {
    it("parses https github.com owner/repo", () => {
      expect(parseGitHubRepoUrl("https://github.com/acme/widget")).toEqual({
        owner: "acme",
        repo: "widget",
      });
    });

    it("strips .git and www", () => {
      expect(parseGitHubRepoUrl("https://www.github.com/acme/widget.git")).toEqual({
        owner: "acme",
        repo: "widget",
      });
    });

    it("rejects non-github hosts", () => {
      expect(() => parseGitHubRepoUrl("https://gitlab.com/g/p")).toThrow(GitProviderError);
    });
  });

  describe("parseGitLabRepoUrl", () => {
    it("parses path and api base", () => {
      expect(parseGitLabRepoUrl("https://gitlab.com/group/sub/prj")).toEqual({
        apiBase: "https://gitlab.com/api/v4",
        projectPath: "group/sub/prj",
      });
    });

    it("supports self-hosted origin", () => {
      expect(parseGitLabRepoUrl("https://gl.example.org/a/b.git")).toEqual({
        apiBase: "https://gl.example.org/api/v4",
        projectPath: "a/b",
      });
    });
  });

  describe("inferGitProvider", () => {
    it("parses github.com URLs only as GitHub and other hosts as GitLab", () => {
      expect(inferGitProvider("https://www.github.com/acme/widget")).toBe("github");
      expect(() => inferGitProvider("https://github.com/acme")).toThrow(
        "GitHub repo URL must include owner and repository",
      );
      expect(() => inferGitProvider("https://github.com/")).toThrow(
        "GitHub repo URL must include owner and repository",
      );
      expect(inferGitProvider("https://gitlab.example.test/acme")).toBe("gitlab");
      expect(() => inferGitProvider("https://gitlab.example.test/")).toThrow(
        "GitLab repo URL must include a project path",
      );
    });
  });

  describe("sameRepositoryUrl", () => {
    it("treats project and forge web spellings of one repository as equal", () => {
      expect(
        sameRepositoryUrl(
          "https://git.ex.test/acme/unc.git",
          "https://git.ex.test/acme/unc",
          "gitlab",
        ),
      ).toBe(true);
      expect(
        sameRepositoryUrl(
          "https://GL.example.org:443/g/p/",
          "https://gl.example.org/g/p.git",
          "gitlab",
        ),
      ).toBe(true);
      expect(
        sameRepositoryUrl(
          "https://www.github.com/Acme/Widget.git",
          "https://github.com/acme/widget",
          "github",
        ),
      ).toBe(true);
      expect(repositoryIdentityKey("https://github.com/Acme/Widget.git/", "github")).toBe(
        "github.com/acme/widget",
      );
    });

    it("distinguishes repositories, GitLab path case and unparseable URLs", () => {
      expect(
        sameRepositoryUrl("https://gl.example.org/g/p", "https://gl.example.org/g/q", "gitlab"),
      ).toBe(false);
      expect(
        sameRepositoryUrl("https://gl.example.org/g/P", "https://gl.example.org/g/p", "gitlab"),
      ).toBe(false);
      expect(sameRepositoryUrl("https://a.example/g/p", "https://b.example/g/p", "gitlab")).toBe(
        false,
      );
      expect(sameRepositoryUrl("not a url", "not a url", "gitlab")).toBe(false);
      expect(repositoryIdentityKey("git@gl.example.org:g/p.git", "gitlab")).toBeNull();
    });
  });
});

import {
  aggregateCiOutcome,
  CI_FAILED_FINGERPRINT_PREFIX,
  ciGenerationFingerprint,
  ciInventoryFingerprint,
  isCurrentCiRead,
  nextCiGeneration,
} from "@/server/integrations/forge/ci-aggregate";
import type { CommitChecks } from "@/server/git/provider-types";
type InventoryItem = Extract<CommitChecks, { status: "ok" }>["items"][number];
const inventoryItem = (patch: Partial<InventoryItem> = {}): InventoryItem => ({
  kind: "run",
  id: "1",
  attempt: 1,
  name: "test",
  status: "completed",
  conclusion: "success",
  ...patch,
});
describe("authoritative CI aggregate", () => {
  it("does not settle partial, pending, or empty inventories", () => {
    expect(aggregateCiOutcome([])).toBe("unknown");
    expect(aggregateCiOutcome([inventoryItem({ status: "unknown" })])).toBe("unknown");
    expect(
      aggregateCiOutcome([
        inventoryItem({ conclusion: "failure" }),
        inventoryItem({ id: "2", status: "in_progress", conclusion: null }),
      ]),
    ).toBe("pending");
    expect(aggregateCiOutcome([inventoryItem({ conclusion: "unknown" })])).toBe("unknown");
  });
  it.each(["failure", "timed_out", "action_required"] as const)(
    "settles %s red only after every item completes",
    (conclusion) => {
      expect(aggregateCiOutcome([inventoryItem({ conclusion })])).toBe("failed");
    },
  );
  it("settles cancellations without a failure as cancelled, never as red", () => {
    expect(
      aggregateCiOutcome([
        inventoryItem({ kind: "pipeline", conclusion: "cancelled" }),
        inventoryItem({ id: "2", conclusion: "cancelled" }),
        inventoryItem({ id: "3", conclusion: "success" }),
      ]),
    ).toBe("cancelled");
    expect(
      aggregateCiOutcome([
        inventoryItem({ conclusion: "cancelled" }),
        inventoryItem({ id: "2", conclusion: "failure" }),
      ]),
    ).toBe("failed");
  });
  it.each(["success", "neutral", "skipped"] as const)("settles %s green", (conclusion) => {
    expect(aggregateCiOutcome([inventoryItem({ conclusion })])).toBe("passed");
  });
  it("fingerprints identities and attempts independently of enumeration order and labels", () => {
    const items = [
      inventoryItem(),
      inventoryItem({ kind: "status", id: "status:lint", attempt: 42 }),
    ];
    expect(ciInventoryFingerprint(items)).toBe(ciInventoryFingerprint([...items].reverse()));
    expect(ciInventoryFingerprint(items)).toBe(
      ciInventoryFingerprint(items.map((item) => ({ ...item, name: "renamed" }))),
    );
    expect(ciInventoryFingerprint(items)).not.toBe(
      ciInventoryFingerprint([
        inventoryItem({ attempt: 2 }),
        inventoryItem({ kind: "status", id: "status:lint", attempt: 42 }),
      ]),
    );
  });
  it("includes the unambiguous branch in settled generation input", () => {
    const items = [inventoryItem()];
    const unknown = ciInventoryFingerprint(items);
    const main = ciInventoryFingerprint(items, "main");
    expect(main).not.toBe(unknown);
    const current = { generation: 1, lastOutcome: "failed" as const, lastFingerprint: unknown };
    expect(nextCiGeneration(current, "failed", main)).toBe(2);
    expect(
      nextCiGeneration({ ...current, generation: 2, lastFingerprint: main }, "failed", main),
    ).toBe(2);
    expect(ciInventoryFingerprint(items, null)).toBe(unknown);
  });
  it("identifies a failed generation by its failing items, not other pipelines or the branch", () => {
    const failing = inventoryItem({ id: "47429", conclusion: "failure" });
    const passing = inventoryItem({ id: "50000", conclusion: "success" });
    const failed = ciGenerationFingerprint("failed", [failing], "dev");
    expect(failed.startsWith(CI_FAILED_FINGERPRINT_PREFIX)).toBe(true);
    expect(ciGenerationFingerprint("failed", [passing, failing], null)).toBe(failed);
    expect(
      ciGenerationFingerprint("failed", [
        failing,
        inventoryItem({ id: "50001", status: "in_progress", conclusion: null }),
      ]),
    ).toBe(failed);
    expect(ciGenerationFingerprint("failed", [{ ...failing, id: "47430" }], "dev")).not.toBe(
      failed,
    );
    expect(ciGenerationFingerprint("failed", [{ ...failing, attempt: 2 }], "dev")).not.toBe(failed);
    expect(
      ciGenerationFingerprint("failed", [failing, { ...passing, conclusion: "timed_out" }], "dev"),
    ).not.toBe(failed);
    for (const outcome of ["passed", "cancelled"] as const)
      expect(ciGenerationFingerprint(outcome, [passing], "dev")).toBe(
        ciInventoryFingerprint([passing], "dev"),
      );
  });
  it("advances exactly once per changed settled inventory/outcome", () => {
    const current = { generation: 4, lastOutcome: "failed" as const, lastFingerprint: "same" };
    expect(nextCiGeneration(current, "failed", "same")).toBe(4);
    expect(nextCiGeneration(current, "passed", "same")).toBe(5);
    expect(nextCiGeneration(current, "failed", "new attempt")).toBe(5);
  });
  it("rejects stale reads for token, live lease, demand, and recovery observation", () => {
    const row = {
      claimToken: "one",
      claimUntil: new Date(200),
      demandRevision: 3,
      observationRevision: 5,
    };
    expect(isCurrentCiRead(row, row, new Date(199))).toBe(true);
    expect(isCurrentCiRead(row, row, new Date(200))).toBe(false);
    expect(isCurrentCiRead(row, { ...row, claimToken: "old" }, new Date(199))).toBe(false);
    expect(isCurrentCiRead(row, { ...row, demandRevision: 2 }, new Date(199))).toBe(false);
    expect(isCurrentCiRead(row, { ...row, observationRevision: 4 }, new Date(199))).toBe(false);
  });
});

describe("commit status effect revision", () => {
  it("requires the current context revision for a delayed settlement effect", () => {
    const current = {
      ciRun: {
        jobs: { "status:external": { id: 42, name: "status:external", status: "failure" } },
      },
    };
    expect(isCurrentCiStatusRevision(current, 42, ["status:external"])).toBe(true);
    expect(isCurrentCiStatusRevision(current, 41, ["status:external"])).toBe(false);
    expect(isCurrentCiStatusRevision(current, 42, ["external"])).toBe(false);
    expect(isCurrentCiStatusRevision(current, 42, [])).toBe(false);
    expect(isCurrentCiStatusRevision(current, undefined, undefined)).toBe(true);
  });
});

describe("public forge failure copy", () => {
  const context = { provider: "github", operation: "read CI details for logs" } as const;
  const fixed = publicFailureReason("permission_denied");
  it.each([
    [
      { cause: "permission_denied", httpStatus: 403, providerMessage: "No workflow scope" },
      `${fixed}. GitHub said (HTTP 403): No workflow scope`,
    ],
    [{ cause: "permission_denied", httpStatus: 403 }, `${fixed}. GitHub returned HTTP 403`],
    [
      { cause: "permission_denied", providerMessage: "No workflow scope" },
      `${fixed}. GitHub said: No workflow scope`,
    ],
    [{ cause: "permission_denied" }, fixed],
    [
      { cause: "unknown", httpStatus: 406, providerMessage: "Refused" },
      "GitHub returned HTTP 406: Refused",
    ],
    [
      { cause: "unknown", providerMessage: "Refused" },
      "GitHub rejected read CI details for logs: Refused",
    ],
    [
      { cause: "unknown", httpStatus: 503, errorClass: "transient" },
      "GitHub returned HTTP 503 for read CI details for logs (transient)",
    ],
    [
      { cause: "unknown", errorClass: "invalid" },
      "GitHub read CI details for logs failed (invalid)",
    ],
    [{ cause: "unknown" }, "Could not read CI details for logs from GitHub"],
    [{ cause: "unknown", errorClass: "merge_refused" }, publicFailureReason("merge_refused")],
  ] as const)("formats %j", (fields, expected) => {
    expect(forgeFailureReason({ ...context, ...fields })).toBe(expected);
  });

  it("strips URLs and credentials, folds whitespace, and bounds detail", () => {
    const reason = forgeFailureReason({
      ...context,
      cause: "unknown",
      httpStatus: 405,
      providerMessage: `before https://secret:password@example.test/path
  token=really-private ${"x".repeat(350)}`,
    });
    const detail = reason.slice("GitHub returned HTTP 405: ".length);
    expect(detail).toHaveLength(300);
    expect(detail).toMatch(/^before token=\[REDACTED\] x/);
    expect(detail).not.toMatch(/https|example|really-private/);
  });

  it("adds neutral push details only for distinct text", () => {
    expect(pushFailureReason(fixed, " \n ")).toBe(fixed);
    expect(pushFailureReason(fixed, publicFailureReason("access_missing"))).toBe(fixed);
    expect(pushFailureReason(fixed, "Refused at https://user:pass@example.test\n  use a PR")).toBe(
      `${fixed}. Details: Refused at use a PR`,
    );
  });
});
