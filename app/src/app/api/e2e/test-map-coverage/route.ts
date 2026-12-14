import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import { NextResponse } from "next/server";
import { z } from "zod";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({ spec: z.string().min(1).nullable() }).strict();

/**
 * Per-spec server coverage for the test map, for the Playwright harness only.
 *
 * The behavior lane's server runs with NODE_V8_COVERAGE set, and
 * `e2e/harness/test-map-coverage-reporter.ts` posts here once each spec file's
 * last test ends. `v8.takeCoverage()` writes everything the process called
 * since the previous take to a new file in that directory and resets the
 * counts, so each file holds one spec's calls; `labels.jsonl` records which
 * spec it belongs to (null for the boot window before the first spec).
 * `scripts/test-map-server-coverage.mjs` turns them into test-map coverage.
 *
 * Gated on E2E_DB and UNC_TEST_MAP_COVERAGE=1, which production never sets:
 * without them this route 404s.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const dir = process.env.NODE_V8_COVERAGE;
  if (!process.env.E2E_DB || process.env.UNC_TEST_MAP_COVERAGE !== "1" || !dir) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const parsed = bodySchema.safeParse(await request.json());
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });

  // Only this process's dumps: child Node processes inherit the variable and
  // write their own files at exit.
  const own = `coverage-${String(process.pid)}-`;
  const before = new Set(fs.readdirSync(dir));
  v8.takeCoverage();
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(own) && !before.has(f));
  if (files.length !== 1) {
    return NextResponse.json(
      { error: `expected one new coverage file, found ${String(files.length)}` },
      { status: 500 },
    );
  }
  fs.appendFileSync(
    path.join(dir, "labels.jsonl"),
    `${JSON.stringify({ spec: parsed.data.spec, file: files[0] })}\n`,
  );
  return NextResponse.json({ file: files[0] });
}
