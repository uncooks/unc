import fs from "node:fs";
import { NextResponse } from "next/server";
import {
  getServerBuildId,
  getServerCaFingerprint,
  oauthConfigFingerprint,
} from "@/server/e2e/server-identity";

export const runtime = "nodejs";
// Never prerender/cache: the whole point is what THIS process is right now.
export const dynamic = "force-dynamic";

/**
 * Identity of the running server, for the Playwright harness only.
 *
 * Several worktrees share one machine and Playwright reuses an existing server
 * whenever one answers the base URL, so a run can silently execute against a
 * neighbour's build. `e2e/global-setup.ts` calls this before any spec and
 * aborts the run unless the answer describes the build it just produced.
 *
 * Gated on `E2E_DB`, which production never sets: without it this route 404s
 * and leaks nothing (the payload contains a filesystem path and a pid). It is
 * deliberately separate from `/api/health`, whose response shape is the
 * container healthcheck's contract.
 */
export function GET(): NextResponse {
  const e2eDb = process.env.E2E_DB;
  if (e2eDb === undefined || e2eDb === "") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return NextResponse.json({
    worktree: fs.realpathSync(process.cwd()),
    // Captured by server.ts at startup — see src/server/e2e/server-identity.ts
    // for why a request-time read would defeat the stale-build check.
    buildId: getServerBuildId(),
    caFingerprint: getServerCaFingerprint(),
    oauthConfigFingerprint: oauthConfigFingerprint(),
    e2eDb,
    slackOriginScenario: process.env.E2E_SLACK_ORIGIN_SCENARIO ?? "healthy",
    pid: process.pid,
    startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
  });
}
