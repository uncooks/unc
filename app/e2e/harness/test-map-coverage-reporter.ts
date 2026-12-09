import path from "node:path";
import type { FullConfig, Reporter, Suite, TestCase } from "@playwright/test/reporter";
import { Agent, fetch as undiciFetch } from "undici";

/**
 * Splits the server's V8 coverage by spec file, for the test map's behavior
 * lane (see `scripts/test-map-server-coverage.mjs`). playwright.config.ts adds
 * it when UNC_TEST_MAP_COVERAGE=1.
 *
 * The server is one process for the whole run, so coverage only says which
 * spec called what if each spec's calls are taken on their own. Once a spec
 * file's last test ends, this posts to `/api/e2e/test-map-coverage`, which
 * takes the server's coverage since the previous take and labels it with that
 * spec. The window before the first test (server boot, global setup) is taken
 * unlabelled in onBegin.
 *
 * This holds only when spec files run one after another, so it refuses any
 * worker count but one. Work the server does after a spec's last test (a late
 * socket frame, a scheduler tick) lands in the next spec's take.
 *
 * Playwright stops the webServer before it calls onEnd, so the last spec's
 * take would reach a closed server. Global teardown runs before the webServer
 * stops and awaits `testMapCoverageTakes()`, which settles once every queued
 * take has answered. The reporter and global teardown both run in the runner
 * process, so the queue is shared through `globalThis`.
 */
const PENDING_TAKES = Symbol.for("unc.e2e.testMapCoverageTakes");

/** Connecting to the loopback server. */
const TAKE_CONNECT_TIMEOUT_MS = 10_000;
/** One take, whose `v8.takeCoverage()` blocks the server while it writes the dump. */
const TAKE_TIMEOUT_MS = 120_000;

interface TakesHolder {
  [PENDING_TAKES]?: () => Promise<void>;
}

/** Settles when every take queued so far has answered; resolves at once without the reporter. */
export function testMapCoverageTakes(): Promise<void> {
  return (globalThis as TakesHolder)[PENDING_TAKES]?.() ?? Promise.resolve();
}

export default class TestMapCoverageReporter implements Reporter {
  private baseURL = "";
  private root = "";
  /** spec file → tests of it still to end */
  private remaining = new Map<string, number>();
  private chain: Promise<void> = Promise.resolve();
  private failure: Error | null = null;
  /**
   * Takes are minutes apart, and global fetch would reuse a pooled socket the
   * server may already have closed on its keep-alive timeout ("other side
   * closed"). One fresh connection per take.
   */
  private dispatcher = new Agent({
    pipelining: 0,
    connect: { timeout: TAKE_CONNECT_TIMEOUT_MS },
  });

  onBegin(config: FullConfig, suite: Suite): void {
    if (config.workers !== 1) {
      throw new Error(
        `test-map coverage needs one worker to split coverage by spec, got ${String(config.workers)}`,
      );
    }
    const baseURL = config.projects.find((p) => p.use.baseURL)?.use.baseURL;
    if (!baseURL) throw new Error("test-map coverage: no project sets use.baseURL");
    this.baseURL = baseURL;
    this.root = path.dirname(config.configFile ?? path.join(process.cwd(), "playwright.config.ts"));
    for (const test of suite.allTests()) {
      const spec = this.specOf(test);
      this.remaining.set(spec, (this.remaining.get(spec) ?? 0) + 1);
    }
    (globalThis as TakesHolder)[PENDING_TAKES] = () => this.chain;
    this.take(null);
  }

  onTestEnd(test: TestCase): void {
    const spec = this.specOf(test);
    const left = (this.remaining.get(spec) ?? 0) - 1;
    this.remaining.set(spec, left);
    if (left === 0) this.take(spec);
  }

  async onEnd(): Promise<void> {
    await this.chain;
    await this.dispatcher.close();
    if (this.failure) throw this.failure;
  }

  private specOf(test: TestCase): string {
    return path.relative(this.root, test.location.file).split(path.sep).join("/");
  }

  /**
   * Queued so takes reach the server in order, each after the previous
   * answered. The first failure stops the rest and fails the run in onEnd: a
   * take after a lost one would hold two specs' calls under one label.
   */
  private take(spec: string | null): void {
    this.chain = this.chain.then(async () => {
      if (this.failure) return;
      try {
        const response = await undiciFetch(new URL("/api/e2e/test-map-coverage", this.baseURL), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ spec }),
          dispatcher: this.dispatcher,
          signal: AbortSignal.timeout(TAKE_TIMEOUT_MS),
        });
        if (!response.ok) {
          throw new Error(
            `test-map coverage take for ${spec ?? "boot"} failed: ${String(response.status)} ${await response.text()}`,
          );
        }
      } catch (error) {
        this.failure = error instanceof Error ? error : new Error(String(error));
      }
    });
  }
}
