import { describe, expect, it } from "vitest";
import {
  CI_LOG_EXCERPT_MAX_CHARS,
  CI_LOG_EXCERPT_MAX_LINES,
  excerptCiLog,
  sanitizeCiLogText,
  sanitizeTestMessage,
  splitCiLog,
  stripArtifactHints,
} from "@/server/git/log-sanitize";

describe("sanitizeCiLogText", () => {
  it("redacts complete signing tokens with base64 punctuation", () => {
    const secret = `whsec_${Buffer.alloc(32, 251).toString("base64")}`;
    expect(secret).toMatch(/[+/]/);
    expect(sanitizeCiLogText(`key=${secret} done`)).toBe("key=[redacted] done");
    expect(sanitizeTestMessage(`key=${secret} done`, 1000)).toBe("key=[redacted] done");
  });

  it("returns empty string for empty input", () => {
    expect(sanitizeCiLogText("")).toBe("");
  });

  it("strips ANSI CSI escape sequences (color + cursor)", () => {
    const raw = "\x1b[31;1mERROR:\x1b[0m something broke\n\x1b[2KCleared line";
    expect(sanitizeCiLogText(raw)).toBe("ERROR: something broke\nCleared line");
  });

  it("strips ANSI OSC sequences (terminated by BEL or ST)", () => {
    const raw = "title set\x1b]0;my title\x07after bel\n\x1b]2;other\x1b\\after st";
    expect(sanitizeCiLogText(raw)).toBe("title setafter bel\nafter st");
  });

  it("strips GitLab section markers (with and without [collapsed=true] attr)", () => {
    const raw =
      "section_start:1780040985:prepare_executor[collapsed=true]\nstuff\nsection_end:1780040985:prepare_executor\nmore";
    expect(sanitizeCiLogText(raw)).toBe("stuff\nmore");
  });

  it("strips GitHub Actions line-prefix markers but keeps the message", () => {
    const raw = "##[group]Run echo hi\nhi\n##[endgroup]\n##[error]Boom!\n##[warning]careful";
    expect(sanitizeCiLogText(raw)).toBe("Run echo hi\nhi\nBoom!\ncareful");
  });

  it("drops GitHub Actions workflow-command lines entirely", () => {
    const raw =
      "before\n::group::Run tests\n::error file=foo,line=1::oops\n::set-output name=x::1\n::endgroup::\nafter";
    expect(sanitizeCiLogText(raw)).toBe("before\nafter");
  });

  it("strips per-line ISO timestamp + stream-tag prefixes (GitLab style)", () => {
    const raw =
      "2026-05-29T07:49:41.986676Z 00O Running with gitlab-runner\n2026-05-29T07:49:41.986716Z 00O on host";
    expect(sanitizeCiLogText(raw)).toBe("Running with gitlab-runner\non host");
  });

  it("strips per-line ISO timestamp prefixes (GH Actions style, no stream tag)", () => {
    const raw =
      "2024-01-15T12:34:56.7890123Z Running tests\n2024-01-15T12:34:57.0000000Z PASS src/foo.test.ts";
    expect(sanitizeCiLogText(raw)).toBe("Running tests\nPASS src/foo.test.ts");
  });

  it("keeps only the segment after the last \\r on a line (terminal overwrite)", () => {
    const raw = "loading 10%\rloading 50%\rloading 100%\ndone";
    expect(sanitizeCiLogText(raw)).toBe("loading 100%\ndone");
  });

  it("collapses runs of blank lines to a single blank line", () => {
    const raw = "a\n\n\n\nb\n\n\nc";
    expect(sanitizeCiLogText(raw)).toBe("a\n\nb\n\nc");
  });

  it("returns the whole cleaned log with no tail cap", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line${String(i)}`);
    const out = sanitizeCiLogText(lines.join("\n"));
    expect(out.split("\n")).toEqual(lines);
  });

  it("strips GitLab continuation stream tags glued to text, whitespace, or ANSI", () => {
    const raw =
      "2026-05-29T07:49:41.986716Z 00O+Cleaning up project directory\n" +
      "2026-05-29T07:49:41.986800Z 00O+ indented continuation\n" +
      "2026-05-29T07:49:41.986900Z 00O+\x1b[0;mcolored continuation";
    expect(sanitizeCiLogText(raw)).toBe(
      "Cleaning up project directory\n indented continuation\ncolored continuation",
    );
  });

  it("handles the screenshot scenario end-to-end", () => {
    // Realistic GitLab raw trace fragment: ISO timestamp + stream tag, ANSI
    // codes, section markers, and a \r overwrite.
    const raw =
      "2026-05-29T07:49:41.986676Z 00O\x1b[0KRunning with gitlab-runner 18.9.0\x1b[0;m\n" +
      '2026-05-29T07:49:41.986716Z 00Osection_start:1780040985:prepare_executor[collapsed=true]\r\x1b[0K\x1b[0KPreparing the "docker" executor\x1b[0;m\n' +
      "2026-05-29T07:49:42.020067Z 00Osection_end:1780040985:prepare_executor\r\x1b[0KUsing Docker executor\x1b[0;m\n" +
      "2026-05-29T07:49:44.299538Z 00O\x1b[31;1mERROR:\x1b[0;m Job failed: exit code 1";
    const out = sanitizeCiLogText(raw);
    expect(out).toBe(
      "Running with gitlab-runner 18.9.0\n" +
        'Preparing the "docker" executor\n' +
        "Using Docker executor\n" +
        "ERROR: Job failed: exit code 1",
    );
  });

  it("returns empty string when input is only ANSI noise + sections", () => {
    const raw = "\x1b[0K\x1b[0Ksection_start:1:s\nsection_end:1:s\n\x1b[0m";
    expect(sanitizeCiLogText(raw)).toBe("");
  });

  it("preserves content on CRLF-terminated lines", () => {
    // GitLab job traces and GH Actions logs often serve CRLF. Without the
    // trailing-CR strip, the lastIndexOf("\r") logic would treat the final
    // `\r` as a terminal overwrite and produce an empty line.
    const raw = "hello\r\nworld\r\nbye";
    expect(sanitizeCiLogText(raw)).toBe("hello\nworld\nbye");
  });

  it("does not swallow digit-led content tokens on GH Actions lines", () => {
    // Stream-tag clause requires ≥2 digits + uppercase letter, so vitest /
    // jest summary lines and HTTP status logs keep their leading counts.
    const raw =
      "2024-01-15T12:34:56.7890123Z 1 passing\n" +
      "2024-01-15T12:34:57.0000000Z 42 tests run\n" +
      "2024-01-15T12:34:58.0000000Z 200 OK from server";
    expect(sanitizeCiLogText(raw)).toBe("1 passing\n42 tests run\n200 OK from server");
  });
});

describe("excerptCiLog", () => {
  // Distinct lines that share no template, so nothing collapses: `a`, `b`, … `ba`.
  const word = (i: number): string =>
    (i >= 26 ? word(Math.floor(i / 26) - 1) : "") + String.fromCharCode(97 + (i % 26));
  const noise = (n: number, prefix = "noise") =>
    Array.from({ length: n }, (_, i) => `${prefix} step ${word(i)} done`);

  it("keeps the bounded tail when there is no failure line", () => {
    const lines = noise(1000);
    const out = excerptCiLog(lines.join("\n")).split("\n");
    expect(out).toEqual(lines.slice(-CI_LOG_EXCERPT_MAX_LINES));
  });

  it("keeps a distant failure cluster and the tail around an omission line", () => {
    const log = [
      ...noise(500, "install"),
      "FAIL tests/a.test.ts > breaks",
      "AssertionError: expected 1 to be 2",
      "  at tests/a.test.ts:12:5",
      ...noise(1000, "passing"),
      "Tests  1 failed | 10 passed",
    ].join("\n");
    const out = excerptCiLog(log).split("\n");
    expect(out).toContain("AssertionError: expected 1 to be 2");
    expect(out).toContain("  at tests/a.test.ts:12:5");
    expect(out.at(-1)).toBe("Tests  1 failed | 10 passed");
    expect(out.some((l) => /^… \d+ lines omitted, see the full log …$/.test(l))).toBe(true);
    expect(out).not.toContain("install step a done");
  });

  it("adds earlier clusters from the last backwards while they fit", () => {
    const log = [
      "Error: first",
      ...noise(100),
      "Error: second",
      ...noise(100),
      "Error: third",
      ...noise(20),
    ].join("\n");
    const all = excerptCiLog(log);
    expect(all).toContain("Error: first");
    const small = excerptCiLog(log, { maxLines: 30, maxChars: 4000 });
    expect(small).toContain("Error: third");
    expect(small).toContain("Error: second");
    expect(small).not.toContain("Error: first");
  });

  it("skips an earlier cluster that only repeats failure lines already shown", () => {
    const log = [
      "Error: same failure",
      "Error: unique failure",
      ...noise(100),
      "Error: same failure",
      ...noise(20),
    ].join("\n");
    const out = excerptCiLog(log);
    expect(out).toContain("Error: unique failure");
    const repeated = excerptCiLog(
      ["Error: same failure", ...noise(100), "Error: same failure", ...noise(20)].join("\n"),
    );
    expect(repeated.split("\n").filter((l) => l === "Error: same failure")).toHaveLength(1);
  });

  it("does not take package names, zero counts or INFO lines for failures", () => {
    const log = [
      "+ @octokit/request-error 7.1.2",
      "+ on-failure-handler 1.0.0",
      ...noise(400),
      "Tests  0 failed | 12 passed",
      "[runtime] 2026-10-08T07:11:15Z  INFO retrying after a transient error",
      ...noise(400, "tail"),
    ].join("\n");
    const out = excerptCiLog(log).split("\n");
    expect(out).toEqual(noise(400, "tail").slice(-CI_LOG_EXCERPT_MAX_LINES));
  });

  it("collapses runs of lines that differ only in numbers, ids and times", () => {
    const spans = Array.from(
      { length: 50 },
      (_, i) => `GET /api/x/${String(i)} 200 in ${String(i * 3)}ms`,
    );
    const out = excerptCiLog(["Error: boom", ...spans].join("\n")).split("\n");
    expect(out).toEqual(["Error: boom", "GET /api/x/0 200 in 0ms", "… 49× similar lines"]);
  });

  it("drops a chatter family sparse in failures, keeping its failure lines", () => {
    const server = Array.from(
      { length: 200 },
      (_, i) => `[WebServer] request ${String(i)} served to ${String(i % 7)} clients`,
    );
    server[100] = "[WebServer] Error: database unreachable";
    const log = [
      ...server.slice(0, 150),
      "  1) [chromium] › e2e/x.spec.ts:4:5 › opens",
      "    Error: expect(received).toBe(expected)",
      ...server.slice(150),
      "  1 failed",
    ].join("\n");
    const out = excerptCiLog(log);
    expect(out).toContain("Error: expect(received).toBe(expected)");
    expect(out).toContain("[WebServer] Error: database unreachable");
    expect(out).not.toContain("served to");
  });

  it("drops punctuation-only lines such as key-generation dots", () => {
    const out = excerptCiLog(["..........+++++", "Error: boom", "-----"].join("\n"));
    expect(out).toBe("Error: boom");
  });

  it("strips a tag most lines share and notes it", () => {
    const tag = "@scope/web test:unit: ";
    const log = [...noise(30).map((l) => tag + l), `${tag}AssertionError: expected true`].join(
      "\n",
    );
    const out = excerptCiLog(log).split("\n");
    expect(out[0]).toBe('(lines starting with "@scope/web test:unit:" are shown without it)');
    expect(out).toContain("AssertionError: expected true");
  });

  it("keeps head and tail halves when the last cluster is over budget", () => {
    const lines = noise(1000, "Error: detail");
    const out = excerptCiLog(["before", ...lines].join("\n")).split("\n");
    expect(out.length).toBeLessThanOrEqual(CI_LOG_EXCERPT_MAX_LINES);
    expect(out.join("\n").length).toBeLessThanOrEqual(CI_LOG_EXCERPT_MAX_CHARS);
    expect(out.at(-1)).toBe(lines.at(-1));
    expect(out.some((l) => l.includes("lines omitted"))).toBe(true);
  });

  it("bounds by characters when lines are long", () => {
    const lines = ["FAIL  tests/x.test.ts > big", ...noise(200, `Error: ${"y".repeat(500)}`)];
    const out = excerptCiLog(lines.join("\n"));
    expect(out.length).toBeLessThanOrEqual(CI_LOG_EXCERPT_MAX_CHARS);
    expect(out).toContain("lines omitted");
  });

  it("keeps a smaller budget when one is given", () => {
    const lines = [...noise(500), "FAIL  tests/x.test.ts > big", ...noise(500, "after")];
    const out = excerptCiLog(lines.join("\n"), { maxLines: 100, maxChars: 5000 }).split("\n");
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.join("\n").length).toBeLessThanOrEqual(5000);
    expect(out).toContain("FAIL  tests/x.test.ts > big");
    expect(out.at(-1)).toBe(`after step ${word(499)} done`);
  });

  it("clips a single overlong line", () => {
    const out = excerptCiLog(`error: ${"z".repeat(5000)}`);
    expect(out.length).toBe(1000);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("stripArtifactHints", () => {
  it("keeps a text attachment body and drops runner-local paths and viewer commands", () => {
    const lines = [
      "    Error: expect(received).toBe(expected)",
      "    attachment #1: response (text/plain) ─────────────────────────",
      "    HTTP 500: upstream exploded",
      "    ────────────────────────────────────────────────────────────────",
      "    attachment #2: error-context (text/markdown) ──────────────────",
      "    test-results/x-chromium/error-context.md",
      "    ────────────────────────────────────────────────────────────────",
      "    Error Context: test-results/x-chromium/error-context.md",
      "    Usage:",
      "      npx playwright show-trace test-results/x-chromium/trace.zip",
      "      pnpm exec playwright show-trace test-results/x-chromium/trace.zip",
      "      yarn playwright show-report playwright-report",
      "    at e2e/x.spec.ts:12:5",
      "full output: /tmp/unc-test-logs/e2e-1.log",
      "JUNIT report written to /builds/o/r/app/test-results/vitest-junit.xml",
    ];
    expect(stripArtifactHints(lines)).toEqual([
      "    Error: expect(received).toBe(expected)",
      "    attachment #1: response (text/plain) ─────────────────────────",
      "    HTTP 500: upstream exploded",
      "    ────────────────────────────────────────────────────────────────",
      "    at e2e/x.spec.ts:12:5",
    ]);
  });
});

describe("splitCiLog", () => {
  const green = (cmd: string) => `\x1b[32;1m$ ${cmd}\x1b[0;m`;

  it("slices a GitLab script section from the last runner-echoed command", () => {
    const raw = [
      "section_start:1:prepare_script\r\x1b[0Kprepare",
      "section_end:1:prepare_script\r\x1b[0K",
      "section_start:2:step_script\r\x1b[0K",
      green("cd app"),
      green("pnpm install"),
      "+ @octokit/request-error 7.1.2",
      green("pnpm test:e2e"),
      "$ E2E_DB=pglite node scripts/run-lane.mjs e2e",
      "  1 failed",
      "section_end:3:step_script\r\x1b[0K",
      "section_start:4:upload_artifacts_on_failure\r\x1b[0KUploading artifacts for failed job",
      "ERROR: Job failed: exit code 1",
    ].join("\n");
    const { failedStep, logText } = splitCiLog(raw);
    expect(failedStep).toEqual({
      command: "cd app && pnpm test:e2e",
      logText: "$ pnpm test:e2e\n$ E2E_DB=pglite node scripts/run-lane.mjs e2e\n  1 failed",
    });
    expect(logText).toContain("ERROR: Job failed");
  });

  it("redacts credentials in a GitLab failed command and the notice that shows it", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln";
    const raw = [
      "section_start:2:step_script\r\x1b[0K",
      green(
        `curl --fail "https://example.test/?token=secret-value" -H "Authorization: Bearer ${jwt}"`,
      ),
      green("git push https://oauth2:glpat-abcdef123456@gitlab.example/o/r.git"),
      "fatal: Authentication failed",
      "section_end:3:step_script\r\x1b[0K",
    ].join("\n");
    const { failedStep } = splitCiLog(raw);
    const notice = `Failed command: ${failedStep?.command ?? ""}`;
    for (const text of [failedStep?.command ?? "", failedStep?.logText ?? "", notice]) {
      expect(text).not.toContain("secret-value");
      expect(text).not.toContain(jwt);
      expect(text).not.toContain("glpat-abcdef123456");
    }
    expect(failedStep?.command).toBe("git push https://oauth2:[redacted]@gitlab.example/o/r.git");
    expect(notice).toContain("Failed command: git push https://oauth2:[redacted]@");
  });

  it("ends a GitLab script section that never closes at the next runner section", () => {
    const raw = [
      "section_start:2:step_script\r\x1b[0K",
      green("make test"),
      "killed",
      "section_start:4:after_script\r\x1b[0KRunning after_script",
      green("coverage xml"),
      "ERROR: Job failed: exit code 137",
    ].join("\n");
    expect(splitCiLog(raw).failedStep).toEqual({
      command: "make test",
      logText: "$ make test\nkilled",
    });
  });

  it("keeps every failing GitHub step when a continue-on-error step also failed", () => {
    const raw = [
      "2026-10-08T01:00:00.0000000Z ##[group]Run npm run lint",
      "2026-10-08T01:00:00.0000000Z npm run lint",
      "2026-10-08T01:00:00.0000000Z shell: /usr/bin/bash -e {0}",
      "2026-10-08T01:00:00.0000000Z ##[endgroup]",
      "2026-10-08T01:00:01.0000000Z lint: 3 problems",
      "2026-10-08T01:00:01.0000000Z ##[error]Process completed with exit code 1.",
      "2026-10-08T01:00:02.0000000Z ##[group]Run npm test",
      "2026-10-08T01:00:02.0000000Z npm test",
      "2026-10-08T01:00:02.0000000Z shell: /usr/bin/bash -e {0}",
      "2026-10-08T01:00:02.0000000Z ##[endgroup]",
      "2026-10-08T01:00:03.0000000Z FAIL a.test.js",
      "2026-10-08T01:00:03.0000000Z ##[error]Process completed with exit code 1.",
      "2026-10-08T01:00:04.0000000Z Post job cleanup.",
    ].join("\n");
    const step = splitCiLog(raw).failedStep;
    expect(step?.command).toBeNull();
    expect(step?.logText).toContain("▶ npm run lint");
    expect(step?.logText).toContain("lint: 3 problems");
    expect(step?.logText).toContain("▶ npm test");
    expect(step?.logText).toContain("FAIL a.test.js");
    expect(step?.logText).not.toContain("Process completed");
    expect(step?.logText).not.toContain("Post job cleanup");
  });

  it("redacts a credential in a failing GitHub step title", () => {
    const raw = [
      "##[group]Run curl --fail https://example.test/?token=secret-value",
      "curl --fail https://example.test/?token=secret-value",
      "shell: /usr/bin/bash -e {0}",
      "##[endgroup]",
      "curl: (22) The requested URL returned error: 500",
      "##[error]Process completed with exit code 22.",
      "##[group]Run npm test",
      "npm test",
      "shell: /usr/bin/bash -e {0}",
      "##[endgroup]",
      "FAIL a.test.js",
      "##[error]Process completed with exit code 1.",
    ].join("\n");
    const step = splitCiLog(raw).failedStep;
    expect(step?.logText).toContain("▶ curl --fail https://example.test/?token=[redacted]");
    expect(step?.logText).toContain("▶ npm test");
    expect(step?.logText).not.toContain("secret-value");
  });

  it("redacts tokens, JWTs and access tokens", () => {
    const raw = [
      "Uploading to https://gitlab.example/api?token=abc123&x=1",
      "auth eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
      "GITHUB=ghp_abcdefghijklmnop glpat-abcdef123",
    ].join("\n");
    expect(splitCiLog(raw).logText).toBe(
      [
        "Uploading to https://gitlab.example/api?token=[redacted]&x=1",
        "auth [redacted]",
        "GITHUB=[redacted] [redacted]",
      ].join("\n"),
    );
  });

  it("redacts the GitLab token family, including bare deploy tokens and session cookies", () => {
    const raw =
      "glpat-demo gloas-demo glsoat-demo gldt-demo glrt-demo glrtr-demo glcbt-demo glptt-demo glft-demo glimt-demo glagent-demo glwt-demo glffct-demo _gitlab_session=demo";
    expect(sanitizeCiLogText(raw)).toBe(Array.from({ length: 14 }, () => "[redacted]").join(" "));
  });

  it("redacts basic-auth credentials printed as command-line arguments", () => {
    expect(
      sanitizeCiLogText(
        'curl --user deploy:demo\ncurl --user="deploy:demo pw"\ncurl -u deploy:demo',
      ),
    ).toBe("curl --user [redacted]\ncurl --user=[redacted]\ncurl -u [redacted]");
  });
});

describe("sanitizeTestMessage", () => {
  it("keeps a message that fits whole, minus artifact hints", () => {
    expect(sanitizeTestMessage("\x1b[31mE   assert 1 == 2\x1b[0m", 100)).toBe("E   assert 1 == 2");
  });

  it("keeps the head and the closing error of a message over the cap", () => {
    const message = [
      "def test_complete():",
      ...Array.from({ length: 200 }, (_, i) => `    frame ${String(i)}`),
      "E   ValueError: Please update ase/cli/complete.py",
    ].join("\n");
    const out = sanitizeTestMessage(message, 400);
    expect(out.length).toBeLessThanOrEqual(400);
    expect(out.startsWith("def test_complete():")).toBe(true);
    expect(out).toContain("\n…\n");
    expect(out.endsWith("E   ValueError: Please update ase/cli/complete.py")).toBe(true);
  });
});
