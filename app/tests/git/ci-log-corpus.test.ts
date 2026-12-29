import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CI_LOG_EXCERPT_MAX_CHARS,
  CI_LOG_EXCERPT_MAX_LINES,
  excerptCiLog,
  sanitizeCiLogText,
} from "@/server/git/log-sanitize";

/**
 * Real failed CI job logs (see fixtures/ci-logs/sources.json and
 * scripts/fetch-ci-log-fixtures.mjs). Each one goes through the same path a
 * failure notice takes: sanitize the log, then excerpt it.
 */
const DIR = path.resolve(import.meta.dirname, "fixtures/ci-logs");

interface CorpusCase {
  file: string;
  mustContain: string[];
}

const CASES: CorpusCase[] = [
  {
    file: "unc-gitlab-e2e-playwright.log",
    mustContain: [
      "1) [chromium] › e2e/behavioral-runtime.spec.ts:128:7",
      '"state": "pending"',
      "waiting for push",
      "1 failed",
    ],
  },
  {
    file: "unc-gitlab-vitest.log",
    mustContain: [
      "FAIL  tests/contracts/task-page-query-channels.test.ts",
      "FAIL  tests/contracts/task-state-legacy-inventory.test.ts",
      '"src/components/mention-rows.tsx:task.status"',
      "Tests  2 failed",
    ],
  },
  {
    file: "unc-gitlab-vitest-postgres.log",
    mustContain: [
      "FAIL  tests/concurrency/goal-memory-finalization.postgres.test.ts",
      'session "goal-memory-mcp-writer" (pid 119) was not blocked on any lock',
      "Tests  1 failed",
    ],
  },
  {
    file: "gitlab-ase-pytest-17005723964.log",
    mustContain: [
      "test_complete",
      "E               ValueError: Please update ase/cli/complete.py",
      "1 failed",
    ],
  },
  {
    file: "gitlab-ase-pytest-16811405882.log",
    mustContain: [
      "E           TypeError: get_symmetry_dataset() got an unexpected keyword argument 'atommap_maxerr'",
      "71 failed",
    ],
  },
  {
    file: "gitlab-ase-pip-17026979905.log",
    mustContain: [
      "ERROR: Exception:",
      "tomllib.TOMLDecodeError: Unclosed array (at line 154, column 5)",
    ],
  },
  {
    file: "gitlab-runner-gotest-17021399454.log",
    mustContain: [
      "--- FAIL: TestServe/with_context_being_canceled_from_the_outside",
      "exit status 0xc0000142",
      "error running tests: failures/errors occurred during tests",
    ],
  },
  {
    file: "gitlab-vscode-jest-16718178042.log",
    mustContain: [
      "src/common/supported_languages_package_json.test.ts:16:13",
      "Tests:       1 failed",
    ],
  },
  {
    file: "gnome-librsvg-cargo-7104250.log",
    mustContain: [
      "---- tests::svg1_1_text_text_03_b_svg stdout ----",
      "surfaces are too different",
      "test result: FAILED. 751 passed; 1 failed",
    ],
  },
  {
    file: "gitlab-rspec-17025192936.log",
    mustContain: [
      "Failure/Error: expect(current_structure).to eq(expected_structure)",
      "7 examples, 7 failures",
      "rspec ./spec/features/projects/navbar_spec.rb:40",
    ],
  },
  {
    file: "gitlab-webide-playwright-14987945311.log",
    mustContain: [
      "[chromium] › tests/integration/web-ide-duo-chat.test.ts:53:5",
      "Test timeout of 60000ms exceeded",
      "23 failed",
    ],
  },
  {
    file: "gitlab-htmlvalidate-eslint-16901637032.log",
    mustContain: [
      "156:11  error  Unsafe assignment of an error typed value",
      "✖ 5 problems (5 errors, 0 warnings)",
    ],
  },
  {
    file: "gitlab-htmlvalidate-npm-16761622726.log",
    mustContain: ["npm error Cannot read properties of null (reading 'edgesOut')"],
  },
  {
    file: "github-pytest-112277341669.log",
    mustContain: [
      "FAILED testing/test_debugging.py::TestPDB::test_pdb_unittest_postmortem",
      "1 failed, 4638 passed",
    ],
  },
  {
    file: "github-vitest-112794531708.log",
    mustContain: [
      "FAIL   main  test/config/browser-configs.test.ts:1346 > allows correct custom html",
      "Error: Test timed out in 60000ms.",
      "Tests  1 failed",
    ],
  },
  {
    file: "github-jest-112786637300.log",
    mustContain: [
      "FAIL  e2e/__tests__/detectLeaksSourceMaps.test.ts",
      "e2e/__tests__/detectLeaksSourceMaps.test.ts:50:18",
      "Final attempt failed",
    ],
  },
  {
    file: "github-prometheus-gotest-112890736267.log",
    mustContain: [
      "FAIL\tgithub.com/prometheus/prometheus/cmd/prometheus [setup failed]",
      'k8s.io/client-go@v0.37.1: read "https://proxy.golang.org/k8s.io/client-go/@v/v0.37.1.mod": stream error',
    ],
  },
  {
    file: "github-playwright-113121818162.log",
    mustContain: [
      "1) [webkit] › tests/mcp/http.spec.ts:92:1 › http transport browser lifecycle (isolated)",
      "Test timeout of 30000ms exceeded.",
      "1 failed",
    ],
  },
  {
    file: "github-ripgrep-cargo-107015325653.log",
    mustContain: [
      "test feature::f478_pattern_file_error_line_number ... FAILED",
      "panicked at tests/feature.rs:1195:9",
      "test result: FAILED",
    ],
  },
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

  describe.each(CASES)("$file", ({ file, mustContain }) => {
    const log = sanitizeCiLogText(read(file));

    it("keeps failure evidence without exposing credentials", () => {
      for (const needle of mustContain) expect(log).toContain(needle);
      expect(log).not.toMatch(/\x1b\[/);
      expect(log).not.toMatch(/token=(?!\[redacted\]|<redacted>)/);
      expect(log).not.toMatch(/eyJ[\w-]{10,}/);
    });

    it.each(BUDGETS)("excerpts the log within $name", ({ maxLines, maxChars }) => {
      const excerpt = excerptCiLog(log, { maxLines, maxChars });
      expect(excerpt.split("\n").length).toBeLessThanOrEqual(maxLines);
      expect(excerpt.length).toBeLessThanOrEqual(maxChars);
      expect(mustContain.some((needle) => excerpt.includes(needle))).toBe(true);
    });
  });

  describe("the e2e regression log", () => {
    const raw = read("unc-gitlab-e2e-playwright.log");
    const excerpt = excerptCiLog(sanitizeCiLogText(raw));

    it("has install, download, span and server lines in its source", () => {
      for (const needle of ["request-error", "Downloading Chrome", "[span:", "[WebServer]"]) {
        expect(raw).toContain(needle);
      }
    });

    it("omits runner-local artifact hints and punctuation-only progress", () => {
      expect(excerpt).toContain("1) [chromium] › e2e/behavioral-runtime.spec.ts:128:7");
      expect(excerpt).not.toContain("error-context.md");
      expect(excerpt.split("\n").some((line) => /^[.+*\s-]{4,}$/.test(line))).toBe(false);
    });
  });

  describe("credential redaction", () => {
    it.each(["unc-gitlab-e2e-playwright.log", "gitlab-runner-gotest-17021399454.log"])(
      "redacts injected test credentials from %s",
      (file) => {
        const token = "synthetic-ci-corpus-token";
        const jwt = "eyJhbGciOiJub25lIn0.eyJ0ZXN0Ijp0cnVlfQ.invalid_signature";
        const logText = sanitizeCiLogText(
          `${read(file)}\nFetching https://example.test/artifacts?token=${token}&job=1\nAuthorization: Bearer ${jwt}`,
        );
        expect(logText).toContain("Fetching https://example.test/artifacts?token=[redacted]&job=1");
        expect(logText).toContain("Authorization: Bearer [redacted]");
        expect(logText).not.toContain(token);
        expect(logText).not.toContain(jwt);
      },
    );
  });
});
