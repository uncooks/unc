import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CI_LOG_EXCERPT_MAX_CHARS,
  CI_LOG_EXCERPT_MAX_LINES,
  excerptCiLog,
  splitCiLog,
} from "@/server/git/log-sanitize";

/**
 * Real failed CI job logs (see fixtures/ci-logs/sources.json and
 * scripts/fetch-ci-log-fixtures.mjs). Each one goes through the same path a
 * failure notice takes: split out the failed step, then excerpt it.
 */
const DIR = path.resolve(import.meta.dirname, "fixtures/ci-logs");

interface CorpusCase {
  file: string;
  command: string | null;
  mustContain: string[];
}

const CASES: CorpusCase[] = [
  {
    file: "unc-gitlab-e2e-playwright.log",
    command: "cd app && pnpm test:e2e behavioral-runtime.spec.ts behavioral-runtime-errors.spec.ts",
    mustContain: [
      "1) [chromium] › e2e/behavioral-runtime.spec.ts:128:7",
      '"state": "pending"',
      "waiting for push",
      "1 failed",
    ],
  },
  {
    file: "unc-gitlab-vitest.log",
    command: "cd app && pnpm test --shard=${CI_NODE_INDEX}/${CI_NODE_TOTAL}",
    mustContain: [
      "FAIL  tests/contracts/task-page-query-channels.test.ts",
      "FAIL  tests/contracts/task-state-legacy-inventory.test.ts",
      '"src/components/mention-rows.tsx:task.status"',
      "Tests  2 failed",
    ],
  },
  {
    file: "unc-gitlab-vitest-postgres.log",
    command: "cd app && pnpm test:postgres-concurrency",
    mustContain: [
      "FAIL  tests/concurrency/goal-memory-finalization.postgres.test.ts",
      'session "goal-memory-mcp-writer" (pid 119) was not blocked on any lock',
      "Tests  1 failed",
    ],
  },
  {
    file: "gitlab-ase-pytest-17005723964.log",
    command:
      "cd $CI_PROJECT_DIR && pytest $COVERAGE_OPTS ase/test -n 8 --calculators asap,ff,lj,morse,tip3p,tip4p",
    mustContain: [
      "test_complete",
      "E               ValueError: Please update ase/cli/complete.py",
      "1 failed",
    ],
  },
  {
    file: "gitlab-ase-pytest-16811405882.log",
    command:
      "cd $CI_PROJECT_DIR && pytest $COVERAGE_OPTS ase/test -n 8 --calculators asap,ff,lj,morse,tip3p,tip4p",
    mustContain: [
      "E           TypeError: get_symmetry_dataset() got an unexpected keyword argument 'atommap_maxerr'",
      "71 failed",
    ],
  },
  {
    file: "gitlab-ase-pip-17026979905.log",
    command: "pip install --no-deps --editable .",
    mustContain: [
      "ERROR: Exception:",
      "tomllib.TOMLDecodeError: Unclosed array (at line 154, column 5)",
    ],
  },
  {
    file: "gitlab-runner-gotest-17021399454.log",
    command:
      "splitic test -flaky .flaky-tests.txt -junit-report .splitic/junit_${WINDOWS_VERSION}_${CI_NODE_INDEX}.xml -quarantined ci/.test-failures.${WINDOWS_VERSION}.txt -cover-report .splitic/cover_windows_${CI_NODE_INDEX}.profile -cover -coverpkg gitlab.com/gitlab-org/gitlab-runner/... -env-passthrough ./scripts/envs/allowlist_common.env -env-passthrough ./scripts/envs/allowlist_windows.env -fail-exit-code 99 ./... -- -timeout 30m",
    mustContain: [
      "--- FAIL: TestServe/with_context_being_canceled_from_the_outside",
      "exit status 0xc0000142",
      "error running tests: failures/errors occurred during tests",
    ],
  },
  {
    file: "gitlab-vscode-jest-16718178042.log",
    command: "npm run test:unit -- --coverage",
    mustContain: [
      "src/common/supported_languages_package_json.test.ts:16:13",
      "Tests:       1 failed",
    ],
  },
  {
    file: "gnome-librsvg-cargo-7104250.log",
    command: "cargo test --workspace --exclude pixbufloader-svg --exclude 'librsvg-rebind*'",
    mustContain: [
      "---- tests::svg1_1_text_text_03_b_svg stdout ----",
      "surfaces are too different",
      "test result: FAILED. 751 passed; 1 failed",
    ],
  },
  {
    file: "gitlab-rspec-17025192936.log",
    command:
      'rspec_section rspec_parallelized_job "--fail-fast=${RSPEC_FAIL_FAST_THRESHOLD} ${RSPEC_TAGS}"',
    mustContain: [
      "Failure/Error: expect(current_structure).to eq(expected_structure)",
      "7 examples, 7 failures",
      "rspec ./spec/features/projects/navbar_spec.rb:40",
    ],
  },
  {
    file: "gitlab-webide-playwright-14987945311.log",
    command: "yarn test:integration",
    mustContain: [
      "[chromium] › tests/integration/web-ide-duo-chat.test.ts:53:5",
      "Test timeout of 60000ms exceeded",
      "23 failed",
    ],
  },
  {
    file: "gitlab-htmlvalidate-eslint-16901637032.log",
    command: "npm run eslint -- --max-warnings 0",
    mustContain: [
      "156:11  error  Unsafe assignment of an error typed value",
      "✖ 5 problems (5 errors, 0 warnings)",
    ],
  },
  {
    file: "gitlab-htmlvalidate-npm-16761622726.log",
    command:
      "npm install -w tests/vitest --include-workspace-root $(npx -y npm-min-peer vitest --major ${VERSION} --with-name)",
    mustContain: ["npm error Cannot read properties of null (reading 'edgesOut')"],
  },
  {
    file: "github-pytest-112277341669.log",
    command: "tox run -e py310-xdist --installpkg `find dist/*.tar.gz`",
    mustContain: [
      "FAILED testing/test_debugging.py::TestPDB::test_pdb_unittest_postmortem",
      "1 failed, 4638 passed",
    ],
  },
  {
    file: "github-vitest-112794531708.log",
    command: "pnpm run test:ci:e2e",
    mustContain: [
      "FAIL   main  test/config/browser-configs.test.ts:1346 > allows correct custom html",
      "Error: Test timed out in 60000ms.",
      "Tests  1 failed",
    ],
  },
  {
    file: "github-jest-112786637300.log",
    command: null,
    mustContain: [
      "FAIL  e2e/__tests__/detectLeaksSourceMaps.test.ts",
      "e2e/__tests__/detectLeaksSourceMaps.test.ts:50:18",
      "Final attempt failed",
    ],
  },
  {
    file: "github-prometheus-gotest-112890736267.log",
    command: "go test --tags=dedupelabels ./...",
    mustContain: [
      "FAIL\tgithub.com/prometheus/prometheus/cmd/prometheus [setup failed]",
      'k8s.io/client-go@v0.37.1: read "https://proxy.golang.org/k8s.io/client-go/@v/v0.37.1.mod": stream error',
    ],
  },
  {
    file: "github-playwright-113121818162.log",
    command:
      'if [[ "$(uname)" == "Linux" ]]; then\n  xvfb-run --auto-servernum --server-args="-screen 0 1280x960x24" -- npm run test-mcp -- --project=webkit\nelse\n  npm run test-mcp -- --project=webkit\nfi',
    mustContain: [
      "1) [webkit] › tests/mcp/http.spec.ts:92:1 › http transport browser lifecycle (isolated)",
      "Test timeout of 30000ms exceeded.",
      "1 failed",
    ],
  },
  {
    file: "github-ripgrep-cargo-107015325653.log",
    command: "cargo test --verbose --workspace --features pcre2",
    mustContain: [
      "test feature::f478_pattern_file_error_line_number ... FAILED",
      "panicked at tests/feature.rs:1195:9",
      "test result: FAILED",
    ],
  },
];

// Install output, browser downloads, request spans, credentials, the runner
// epilogue and artifact pointers never belong in an excerpt.
const MUST_NOT_CONTAIN = [
  "request-error",
  "Downloading Chrome",
  "[span:",
  "token=",
  "Uploading artifacts",
  "Cleaning up project directory",
  "ERROR: Job failed",
  "Post job cleanup",
  "error-context.md",
  "/tmp/unc-test-logs",
];

const BUDGETS = [
  {
    name: "the default budget",
    maxLines: CI_LOG_EXCERPT_MAX_LINES,
    maxChars: CI_LOG_EXCERPT_MAX_CHARS,
  },
  {
    name: "a 1/3 share",
    maxLines: Math.floor(CI_LOG_EXCERPT_MAX_LINES / 3),
    maxChars: Math.floor(CI_LOG_EXCERPT_MAX_CHARS / 3),
  },
];

function read(file: string): string {
  return readFileSync(path.join(DIR, file), "utf8");
}

describe("CI log corpus", () => {
  it("covers every log fixture in sources.json", () => {
    const manifest = JSON.parse(read("sources.json")) as { logs: { file: string }[] };
    expect(CASES.map((c) => c.file).sort()).toEqual(manifest.logs.map((l) => l.file).sort());
  });

  describe.each(CASES)("$file", ({ file, command, mustContain }) => {
    const { failedStep } = splitCiLog(read(file));

    it("finds the failed command", () => {
      expect(failedStep?.command ?? null).toBe(command);
    });

    it.each(BUDGETS)("excerpts the failure within $name", ({ maxLines, maxChars }) => {
      const excerpt = excerptCiLog(failedStep?.logText ?? "", { maxLines, maxChars });
      expect(excerpt.split("\n").length).toBeLessThanOrEqual(maxLines);
      expect(excerpt.length).toBeLessThanOrEqual(maxChars);
      for (const needle of mustContain) expect(excerpt).toContain(needle);
      for (const needle of MUST_NOT_CONTAIN) expect(excerpt).not.toContain(needle);
    });
  });

  describe("the e2e regression log", () => {
    const raw = read("unc-gitlab-e2e-playwright.log");
    const { failedStep } = splitCiLog(raw);
    const excerpt = excerptCiLog(failedStep?.logText ?? "");

    it("has install, download, span and server lines in its source", () => {
      for (const needle of ["request-error", "Downloading Chrome", "[span:", "[WebServer]"]) {
        expect(raw).toContain(needle);
      }
    });

    it("builds a notice with none of the noise", () => {
      const notice = `Failed command: ${failedStep?.command ?? ""}\n${excerpt}`;
      expect(notice).toContain(
        "Failed command: cd app && pnpm test:e2e behavioral-runtime.spec.ts behavioral-runtime-errors.spec.ts",
      );
      expect(notice).toContain("1) [chromium] › e2e/behavioral-runtime.spec.ts:128:7");
      for (const needle of MUST_NOT_CONTAIN) expect(notice).not.toContain(needle);
    });

    it("keeps no request, span or progress lines", () => {
      const lines = excerpt.split("\n");
      expect(lines.filter((l) => /^\[WebServer\] .*(?:\[span:|GET |POST )/.test(l))).toEqual([]);
      expect(lines.some((l) => /^[.+*\s-]{4,}$/.test(l))).toBe(false);
    });
  });

  describe("splitCiLog on real logs", () => {
    it("leaves GitLab after_script commands out of the failed step", () => {
      const { failedStep } = splitCiLog(read("gitlab-ase-pip-17026979905.log"));
      expect(failedStep?.logText).not.toContain("coverage xml");
    });

    it("takes the second of two cargo test steps on GitHub", () => {
      const { failedStep } = splitCiLog(read("github-ripgrep-cargo-107015325653.log"));
      expect(failedStep?.logText).toContain("f478_pattern_file_error_line_number");
    });

    it("redacts tokens in the stored log", () => {
      for (const file of [
        "unc-gitlab-e2e-playwright.log",
        "gitlab-runner-gotest-17021399454.log",
      ]) {
        const { logText } = splitCiLog(read(file));
        expect(logText).not.toMatch(/token=(?!\[redacted\]|<redacted>)/);
        expect(logText).not.toMatch(/eyJ[\w-]{10,}/);
      }
    });
  });
});
