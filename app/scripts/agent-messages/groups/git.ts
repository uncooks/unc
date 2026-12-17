import {
  formatBrowserGitSyncInstruction,
  formatCiCancelledSummary,
  formatCiFailureNotice,
  formatCiFailureHeader,
  formatMergeConflictMessage,
  formatPublicationConflictMessage,
  formatRebaseInstruction,
} from "@/server/engine/messages";
import { TARGET_BRANCH } from "../fixtures";
import type { Group } from "../types";

const CI_SHA = "84ebf49cc";
const SHARDS = ["test-app 1/4", "test-app 2/4", "test-app 3/4", "test-app 4/4"];
const MANY_SHARDS = Array.from({ length: 12 }, (_, i) => `e2e ${String(i + 1)}/12`);
const uploadId = (index: number) =>
  `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
const OVERFLOW_FILES = {
  checkOutput: {
    filename: "ci-check-output.txt",
    uploadId: "22222222-2222-4222-8222-222222222222",
  },
  tests: { filename: "ci-failed-tests.txt", uploadId: "33333333-3333-4333-8333-333333333333" },
  annotations: { filename: "ci-annotations.txt", uploadId: "44444444-4444-4444-8444-444444444444" },
};

const FAILED_TEST = {
  suite: "test-app",
  name: "dispatch > admits both message twins without calling the legacy router or Slack",
  file: "tests/integrations/slack-processor.test.ts",
  message:
    "AssertionError: expected 500 to be 200 // Object.is equality\n❯ receive tests/integrations/slack-processor.test.ts:1006:27",
};

export const GIT_GROUP: Group = {
  slug: "git-ci-and-pr-events",
  title: "Git, CI and PR events",
  blurb:
    "Provider and publication notices about the branch. Finite-task conflicts carry the shared rebase instruction. Goal conflicts direct the goalie to merge through a child and preserve merge commits.",
  entries: [
    {
      symbol: "formatRebaseInstruction",
      module: "webhooks.ts",
      onBarrel: true,
      what: "The canonical rebase block. Ends on `submit_result` rather than on a push, because nobody in a task can push: workers have no credentials, and a coordinator's branch reaches the remote only when its Result is published.",
      senders: ["embedded by event-driven notices"],
      recipient: "embedded in other messages",
      trigger: "any message telling the coordinator to rebase",
      branches: [],
      variants: [
        {
          label: "Rebase block",
          when: "always",
          covers: [],
          text: formatRebaseInstruction(TARGET_BRANCH),
        },
      ],
    },
    {
      symbol: "formatBrowserGitSyncInstruction",
      module: "webhooks.ts",
      onBarrel: true,
      what: "A browser sync sends this instruction as user chat and queues the same text for the coordinator. A goal child syncing against its local goal branch uses a heads ref, not an origin ref.",
      senders: ["server/engine/git-sync-action.ts"],
      recipient: "the coordinator",
      trigger: "the user presses rebase or merge in the task UI",
      branches: [
        { id: "B1", when: "`merge` or `rebase`", source: "#formatBrowserGitSyncInstruction" },
        {
          id: "B2",
          when: "local goal branch or origin",
          source: "#formatBrowserGitSyncInstruction",
        },
      ],
      variants: (["rebase", "merge"] as const).flatMap((mode) =>
        [false, true].map((localGoal) => ({
          label: `${mode === "merge" ? "Merge" : "Rebase"} from ${localGoal ? "the local goal" : "origin"}`,
          when: `${mode} against ${localGoal ? "the local goal branch" : "a remote branch"}`,
          covers: ["B1", "B2"],
          text: formatBrowserGitSyncInstruction(
            mode,
            localGoal ? "unc/goal/release" : TARGET_BRANCH,
            localGoal,
          ),
        })),
      ),
    },
    {
      symbol: "formatCiFailureHeader",
      module: "webhooks.ts",
      onBarrel: true,
      what: "A short Markdown summary names the failing checks and jobs once. It also opens the detailed notice.",
      senders: [
        "server/integrations/forge/ci-pinned-settle.ts",
        "server/engine/messages/webhooks.ts",
      ],
      recipient: "the coordinator through a CI loop",
      trigger: "CI fails on the pinned head without a detailed log summary",
      branches: [
        { id: "B1", when: "cancelled checks accompany failures", source: "#formatCiFailureHeader" },
      ],
      variants: [
        {
          label: "Failed jobs",
          when: "only failures",
          covers: [],
          text: formatCiFailureHeader({ headSha: CI_SHA, failedNames: [...SHARDS, ...SHARDS] }),
        },
        {
          label: "Failed and cancelled jobs",
          when: "another check was cancelled",
          covers: ["B1"],
          text: formatCiFailureHeader({
            headSha: CI_SHA,
            failedNames: SHARDS,
            cancelledNames: ["deploy [preview]"],
          }),
        },
      ],
    },
    {
      symbol: "formatCiFailureNotice",
      module: "webhooks.ts",
      onBarrel: true,
      what: "The CI failure notice, from provider data only: failed jobs with links to their attached logs and to a zip of their CI artifacts, check output, the provider's failed tests, check annotations and the artifacts left out. Each test, annotation and left-out artifact prints once, merged by content, naming every job it came from. Nothing is parsed from the logs, which are attached. The artifact zip is the provider's artifacts repacked by the runtime, with secrets redacted and anything it couldn't inspect listed in `_unc-omitted.txt`.",
      senders: [
        "server/integrations/forge/ci-diagnostics.ts",
        "server/integrations/forge/ci-settle.ts",
      ],
      recipient: "the coordinator through the CI failure follow-up, or the task a CI loop creates",
      trigger: "a settled CI read of a head fails",
      branches: [
        {
          id: "B1",
          when: "a job with an empty log, or none (a check run that isn't an Actions job): `no log`",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B2",
          when: "more failed jobs than the 10 listed: the `… N more failed jobs` line",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B3",
          when: "every test shares one set of jobs: the attribution moves to the heading; `may have failed in any of` when the provider can't say which job",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B4",
          when: "tests or annotations from different jobs: each names its own",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B5",
          when: "check output title/summary, and the provider cutting annotations short",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B6",
          when: "more entries than the limit or the budget: the `… N more — full list` line linking the attached complete list",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B7",
          when: "the jobs have CI artifacts: each job line links its scope's zip (a GitHub run's, shared by its jobs, or a GitLab job's); `Artifacts not attached:` names each expired, too large, failed, partially omitted or uninspected artifact and the artifacts beyond the provider's listing bound",
          source: "#formatCiFailureNotice",
        },
        {
          id: "B8",
          when: "cancelled checks accompany the failures: the header names only the failures and a `Cancelled:` line names the cancelled checks",
          source: "#formatCiFailureNotice",
        },
      ],
      notes: [
        "Only the header line is always present, followed by the `Cancelled:` line when cancelled checks accompany the failures; each other section appears when it has entries. `server/integrations/forge/ci-diagnostics.ts#createCiFailureNotice` merges provider facts. The text is final markdown: provider strings outside code blocks are escaped by the formatter, and each failed test's message sits verbatim in a fenced code block longer than its own backtick runs. Lines are costed on that final text, within 10,000 characters. CI settlement marks the summary `failureSummaryFormat: markdown`, so a loop template inserts it without escaping it again, still as external data.",
        "Artifact zips are bounded to 100 MiB per scope and 200 MiB per notice. `Artifacts not attached:` has no complete list: what doesn't fit ends with `… N more`.",
      ],
      variants: [
        {
          label: "Parallel shards sharing one suite, plus a job without a test report",
          byteEncoding: "json",
          when: "GitLab reports the shared suite's failures for every shard",
          covers: ["B3"],
          text: formatCiFailureNotice(
            {
              headSha: CI_SHA,
              failedNames: [...SHARDS, "test-runtime"],
              jobs: [...SHARDS, "test-runtime"].map((name, index) => ({
                name,
                log: {
                  filename: `ci-${name.replace(/[ /]/g, "-")}-${String(24210 + index)}.log`,
                  uploadId: uploadId(index),
                },
              })),
              checkOutputs: [],
              tests: [{ ...FAILED_TEST, jobs: SHARDS, shared: true }],
              annotations: [],
              annotationsTruncated: [],
            },
            { overflowFiles: OVERFLOW_FILES },
          ).text,
        },
        {
          label: "Failures beside cancelled jobs",
          byteEncoding: "json",
          when: "one shard fails and GitLab cancels the shards still running",
          covers: ["B8"],
          text: formatCiFailureNotice(
            {
              headSha: CI_SHA,
              failedNames: ["test-app 1/4"],
              cancelledNames: ["test-app 2/4", "test-app 3/4", "test-app 4/4"],
              jobs: [
                {
                  name: "test-app 1/4",
                  log: { filename: "ci-test-app-1-4-24210.log", uploadId: uploadId(0) },
                },
              ],
              checkOutputs: [],
              tests: [],
              annotations: [],
              annotationsTruncated: [],
            },
            { overflowFiles: OVERFLOW_FILES },
          ).text,
        },
        {
          label: "Check output and annotations",
          byteEncoding: "json",
          when: "a coverage check reports output, CodeQL reports annotations without a log",
          covers: ["B1", "B4", "B5"],
          text: formatCiFailureNotice(
            {
              headSha: CI_SHA,
              failedNames: ["build", "CodeQL", "coverage"],
              jobs: [
                { name: "build", log: { filename: "ci-build-4410.log", uploadId: uploadId(1) } },
                { name: "CodeQL", log: null },
              ],
              checkOutputs: [
                {
                  checks: ["coverage"],
                  title: "Coverage policy failed",
                  summary: "Coverage decreased by 12 percent: minimum required coverage 90 percent",
                },
              ],
              tests: [],
              annotations: [
                {
                  path: "src/api/user.ts",
                  line: 42,
                  message: "Type 'string | undefined' is not assignable to type 'string'.",
                  jobs: ["build"],
                },
                {
                  path: "src/db/query.ts",
                  line: 118,
                  message: "Database query built from user-controlled sources",
                  jobs: ["CodeQL"],
                },
              ],
              annotationsTruncated: ["CodeQL"],
            },
            { overflowFiles: OVERFLOW_FILES },
          ).text,
        },
        {
          label: "CI artifacts attached and left out",
          byteEncoding: "json",
          when: "two jobs of one GitHub run share its artifact zip; some artifacts expired, are too large or were cut",
          covers: ["B7"],
          text: formatCiFailureNotice(
            {
              headSha: CI_SHA,
              failedNames: ["e2e", "unit"],
              jobs: ["e2e", "unit"].map((name, index) => ({
                name,
                log: {
                  filename: `ci-${name}-${String(4410 + index)}.log`,
                  uploadId: uploadId(index),
                },
                artifacts: { filename: "ci-artifacts-run-881.zip", uploadId: uploadId(9) },
              })),
              checkOutputs: [],
              tests: [],
              annotations: [],
              annotationsTruncated: [],
              artifactGaps: [
                { name: "coverage-html", jobs: ["e2e", "unit"], reason: "expired" },
                {
                  name: "playwright-videos",
                  jobs: ["e2e", "unit"],
                  reason: "too_large",
                  sizeBytes: 412 * 1024 * 1024,
                },
                { name: "playwright-traces", jobs: ["e2e", "unit"], reason: "partial" },
              ],
              unlistedArtifacts: [{ runId: "881", count: 3 }],
            },
            { overflowFiles: OVERFLOW_FILES },
          ).text,
        },
        {
          label: "More failures than the notice holds",
          byteEncoding: "json",
          when: "12 failed shards and 14 distinct failed tests",
          covers: ["B2", "B3", "B6"],
          text: formatCiFailureNotice(
            {
              headSha: CI_SHA,
              failedNames: MANY_SHARDS,
              jobs: MANY_SHARDS.map((name, index) => ({
                name,
                log:
                  index < 10
                    ? {
                        filename: `ci-e2e-${String(index + 1)}-${String(900 + index)}.log`,
                        uploadId: uploadId(index),
                      }
                    : null,
              })),
              checkOutputs: [],
              tests: Array.from({ length: 14 }, (_, i) => ({
                suite: "e2e",
                name: `case ${String(i + 1)}`,
                message: "AssertionError: expected false to be true",
                jobs: MANY_SHARDS,
                shared: true,
              })),
              annotations: [],
              annotationsTruncated: [],
            },
            { overflowFiles: OVERFLOW_FILES },
          ).text,
        },
      ],
    },
    {
      symbol: "formatCiCancelledSummary",
      module: "webhooks.ts",
      onBarrel: true,
      what: "The `failureSummary` of a CI outcome that only cancellations kept from passing. It names the cancelled checks and carries no logs or failure detail. The outcome is `cancelled`, so the default CI follow-up loop, which matches `failed`, never delivers it; only a custom loop matching `cancelled` does.",
      senders: ["server/integrations/forge/ci-settle.ts"],
      recipient:
        "the coordinator or task a custom loop matching `payload.outcome = cancelled` routes it to",
      trigger: "a settled CI read of a head completes with cancelled checks and no failure",
      branches: [],
      variants: [
        {
          label: "Cancelled pipeline",
          when: "a GitLab merge request pipeline and all its jobs were cancelled",
          covers: [],
          text: formatCiCancelledSummary(CI_SHA, ["refs/merge-requests/1614/head", ...SHARDS]),
        },
      ],
    },
    {
      symbol: "formatPublicationConflictMessage",
      module: "webhooks.ts",
      onBarrel: true,
      what: "The runtime refused the frozen Result publication push because its head conflicts with the base. The attempt receives a system changes request. The notice includes the runtime refusal and conflict paths.",
      senders: ["server/engine/results/publication.ts"],
      recipient: "the coordinator or goalie",
      trigger:
        "a current submitted Result publication push settles with error class `conflict` while the task assesses that attempt",
      branches: [
        {
          id: "B1",
          when: "`opts.goal` selects child merge guidance",
          source: "#formatPublicationConflictMessage",
        },
      ],
      variants: [
        {
          label: "Finite-task publication conflict",
          when: "the task is finite",
          covers: [],
          text: formatPublicationConflictMessage(
            "coordinator-branch",
            TARGET_BRANCH,
            "branch coordinator-branch conflicts with origin/main in 1 path: README; push refused",
          ),
        },
        {
          label: "Goal publication conflict",
          when: "the task is a goal",
          covers: ["B1"],
          text: formatPublicationConflictMessage(
            "goal-branch",
            TARGET_BRANCH,
            "branch goal-branch conflicts with origin/main in 1 path: README; push refused",
            { goal: true },
          ),
        },
      ],
    },
    {
      symbol: "formatMergeConflictMessage",
      module: "webhooks.ts",
      onBarrel: true,
      what: "The PR cannot merge. The base branch has already been fetched. A finite-task coordinator rebases; a goalie creates a child to merge the base branch, reviews and accepts that child, then resubmits the goal Result.",
      senders: ["server/integrations/forge/artifact-state.ts"],
      recipient: "the coordinator",
      trigger: "the provider reports the PR as conflicted",
      branches: [
        {
          id: "B1",
          when: "`opts.goal` selects child merge guidance",
          source: "#formatMergeConflictMessage",
        },
      ],
      variants: [
        {
          label: "Finite-task merge conflict",
          when: "the task is finite",
          covers: [],
          text: formatMergeConflictMessage("PR #418", TARGET_BRANCH),
        },
        {
          label: "Goal merge conflict",
          when: "the task is a goal",
          covers: ["B1"],
          text: formatMergeConflictMessage("MR !418", TARGET_BRANCH, { goal: true }),
        },
      ],
    },
  ],
};
