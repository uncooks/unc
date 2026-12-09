import type { ArtifactType } from "@/server/db/schema";

/**
 * A single seeded `present_file` artifact. `content` is UTF-8 text (SVG / HTML /
 * CSV / JSON) written verbatim through the configured file-storage backend; the
 * `type` is the artifact classification at ingestion.
 *
 * The set deliberately spans every viewable kind and a range of aspect ratios so
 * the consolidated artifact viewer can be exercised end-to-end: wide/tall/square
 * images (zoom + pan), narrow and very wide html snippets (resize + maximize),
 * a multi-file patch (rendered diff, rename-with-edits included), a log and a
 * PDF rendered in the browser.
 */
export interface ArtifactFixture {
  title: string;
  filename: string;
  mimeType: string;
  type: ArtifactType;
  content: string;
}

/** A realistic commit fixture used to exercise the commit drawer and diff UI. */
export const COMMIT_ARTIFACT_FIXTURE: {
  sha: string;
  branch: string;
  message: string;
  changedFiles: {
    path: string;
    kind: "added" | "modified" | "deleted" | "renamed" | "copied" | "type_changed";
    oldPath?: string;
    additions: number;
    deletions: number;
  }[];
} = {
  sha: "7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901",
  branch: "unc/dev-seed-unified-diff/coordinator",
  message: "feat: add account activity export",
  changedFiles: [
    {
      path: "app/src/features/activity/export.ts",
      kind: "added",
      additions: 4,
      deletions: 0,
    },
    {
      path: "app/src/features/activity/legacy-export.ts",
      kind: "deleted",
      additions: 0,
      deletions: 3,
    },
    {
      path: "app/src/features/activity/activity-table.tsx",
      kind: "renamed",
      oldPath: "app/src/features/activity/events-table.tsx",
      additions: 0,
      deletions: 0,
    },
  ],
};

/** A labelled placeholder SVG of arbitrary aspect ratio (stands in for a screenshot). */
function mockScreenshot(w: number, h: number, label: string, hue: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${String(w)}" height="${String(h)}" viewBox="0 0 ${String(w)} ${String(h)}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${String(hue)}, 70%, 55%)"/>
      <stop offset="1" stop-color="hsl(${String((hue + 60) % 360)}, 70%, 40%)"/>
    </linearGradient>
  </defs>
  <rect width="${String(w)}" height="${String(h)}" fill="url(#g)"/>
  <rect x="8" y="8" width="${String(w - 16)}" height="${String(h - 16)}" fill="none" stroke="rgba(255,255,255,0.5)" stroke-width="3"/>
  <text x="50%" y="48%" fill="white" font-family="system-ui, sans-serif" font-size="${String(Math.round(Math.min(w, h) / 8))}" font-weight="700" text-anchor="middle">${label}</text>
  <text x="50%" y="60%" fill="rgba(255,255,255,0.85)" font-family="ui-monospace, monospace" font-size="${String(Math.round(Math.min(w, h) / 14))}" text-anchor="middle">${String(w)} × ${String(h)}</text>
</svg>`;
}

const NARROW_SNIPPET = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; display: flex; justify-content: center; padding: 24px; }
  .card { width: 320px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 20px; }
  .k { font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #94a3b8; }
  .v { font-size: 40px; font-weight: 700; margin: 6px 0; }
  .d { color: #34d399; font-size: 13px; }
  .bar { height: 6px; border-radius: 3px; background: #334155; margin-top: 14px; overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 72%; background: #34d399; }
</style></head><body>
  <div class="card">
    <div class="k">Weekly active users</div>
    <div class="v" id="v">12,480</div>
    <div class="d">▲ 8.2% vs last week</div>
    <div class="bar"><i></i></div>
  </div>
  <script>
    // Tiny animation to prove scripts run inside the sandboxed iframe.
    let n = 0; const el = document.getElementById('v');
    const t = setInterval(() => { n += 480; el.textContent = n.toLocaleString();
      if (n >= 12480) { el.textContent = '12,480'; clearInterval(t); } }, 40);
  </script>
</body></html>`;

const WIDE_SNIPPET = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; font-family: system-ui, sans-serif; background: #ffffff; color: #0f172a; padding: 16px; }
  h1 { font-size: 16px; margin: 0 0 12px; }
  table { border-collapse: collapse; min-width: 1500px; font-size: 13px; }
  th, td { border: 1px solid #e2e8f0; padding: 8px 12px; text-align: left; white-space: nowrap; }
  th { background: #f1f5f9; position: sticky; top: 0; }
  tr:nth-child(even) td { background: #f8fafc; }
  .pos { color: #16a34a; } .neg { color: #dc2626; }
</style></head><body>
  <h1>Regional performance (wide table — scroll horizontally, or maximize the viewer)</h1>
  <table>
    <thead><tr>
      <th>Region</th><th>Country</th><th>Users</th><th>Sessions</th><th>Revenue</th>
      <th>Churn</th><th>ARPU</th><th>NPS</th><th>Tickets</th><th>SLA</th><th>Uptime</th><th>Δ WoW</th>
    </tr></thead>
    <tbody>
      <tr><td>NA</td><td>United States</td><td>48,201</td><td>210,442</td><td>$1,204,882</td><td>2.1%</td><td>$25.00</td><td>62</td><td>1,204</td><td>98.2%</td><td>99.98%</td><td class="pos">▲ 4.1%</td></tr>
      <tr><td>NA</td><td>Canada</td><td>9,880</td><td>41,220</td><td>$240,110</td><td>1.8%</td><td>$24.30</td><td>66</td><td>210</td><td>99.1%</td><td>99.99%</td><td class="pos">▲ 2.7%</td></tr>
      <tr><td>EU</td><td>Germany</td><td>18,442</td><td>88,120</td><td>$512,440</td><td>2.6%</td><td>$27.80</td><td>58</td><td>640</td><td>97.4%</td><td>99.95%</td><td class="neg">▼ 1.2%</td></tr>
      <tr><td>EU</td><td>France</td><td>12,110</td><td>55,890</td><td>$331,900</td><td>3.0%</td><td>$27.40</td><td>55</td><td>512</td><td>96.9%</td><td>99.94%</td><td class="pos">▲ 0.9%</td></tr>
      <tr><td>APAC</td><td>Japan</td><td>15,330</td><td>72,004</td><td>$466,210</td><td>1.5%</td><td>$30.40</td><td>70</td><td>388</td><td>99.3%</td><td>99.97%</td><td class="pos">▲ 5.6%</td></tr>
      <tr><td>APAC</td><td>Australia</td><td>7,220</td><td>30,110</td><td>$188,220</td><td>2.2%</td><td>$26.10</td><td>64</td><td>190</td><td>98.8%</td><td>99.96%</td><td class="neg">▼ 0.4%</td></tr>
    </tbody>
  </table>
</body></html>`;

const REPORT_JSON = JSON.stringify(
  {
    generatedAt: "2026-07-06T09:00:00Z",
    task: "add-terms-to-edit-memory-drawer",
    summary: { filesChanged: 7, insertions: 214, deletions: 38, testsAdded: 9 },
    checks: [
      { name: "typecheck", status: "passed" },
      { name: "lint", status: "passed" },
      { name: "unit", status: "passed", tests: 1599 },
    ],
  },
  null,
  2,
);

const EXPORT_CSV = `region,country,users,revenue_usd,churn_pct
NA,United States,48201,1204882,2.1
NA,Canada,9880,240110,1.8
EU,Germany,18442,512440,2.6
EU,France,12110,331900,3.0
APAC,Japan,15330,466210,1.5
APAC,Australia,7220,188220,2.2
`;

/**
 * A patch as an agent would hand one over: an addition, an edit, a deletion and
 * a rename that also edits content. The rename is the interesting one — the
 * commit manifest hides a rename's hunks on purpose, and this fixture is what
 * proves the patch viewer does not.
 */
const PRESENTED_PATCH = `diff --git a/app/src/lib/rate-limit.ts b/app/src/lib/rate-limit.ts
new file mode 100644
index 0000000..a1b2c3d
--- /dev/null
+++ b/app/src/lib/rate-limit.ts
@@ -0,0 +1,9 @@
+export interface Bucket {
+  tokens: number;
+  refilledAt: number;
+}
+
+export function refill(bucket: Bucket, now: number, perSecond: number): Bucket {
+  const tokens = Math.min(60, bucket.tokens + ((now - bucket.refilledAt) / 1000) * perSecond);
+  return { tokens, refilledAt: now };
+}
diff --git a/app/src/server/api/ingest.ts b/app/src/server/api/ingest.ts
index 1111111..2222222 100644
--- a/app/src/server/api/ingest.ts
+++ b/app/src/server/api/ingest.ts
@@ -12,9 +12,11 @@ import { refill } from "@/lib/rate-limit";
 export async function ingest(req: Request): Promise<Response> {
   const body = await req.json();
-  if (!body.events) {
-    return new Response("no events", { status: 400 });
+  if (!Array.isArray(body.events) || body.events.length === 0) {
+    return new Response("no events", { status: 400 });
   }
+  const bucket = refill(readBucket(req), Date.now(), 4);
+  if (bucket.tokens < 1) return new Response("slow down", { status: 429 });
 
   await write(body.events);
   return new Response(null, { status: 204 });
 }
diff --git a/app/src/server/api/legacy-ingest.ts b/app/src/server/api/legacy-ingest.ts
deleted file mode 100644
index 3333333..0000000
--- a/app/src/server/api/legacy-ingest.ts
+++ /dev/null
@@ -1,5 +0,0 @@
-export async function legacyIngest(req: Request): Promise<Response> {
-  const body = await req.text();
-  await writeRaw(body);
-  return new Response(null, { status: 204 });
-}
diff --git a/app/src/server/api/bucket.ts b/app/src/server/api/token-bucket.ts
similarity index 72%
rename from app/src/server/api/bucket.ts
rename to app/src/server/api/token-bucket.ts
index 4444444..5555555 100644
--- a/app/src/server/api/bucket.ts
+++ b/app/src/server/api/token-bucket.ts
@@ -1,6 +1,6 @@
-import type { Bucket } from "@/lib/buckets";
+import type { Bucket } from "@/lib/rate-limit";
 
 export function readBucket(req: Request): Bucket {
-  return { tokens: 60, refilledAt: Date.now() };
+  return { tokens: Number(req.headers.get("x-tokens") ?? 60), refilledAt: Date.now() };
 }
diff --git a/app/src/server/api/ingest.ts b/app/src/server/api/ingest-v2.ts
similarity index 94%
copy from app/src/server/api/ingest.ts
copy to app/src/server/api/ingest-v2.ts
index 2222222..6666666 100644
--- a/app/src/server/api/ingest.ts
+++ b/app/src/server/api/ingest-v2.ts
@@ -12,7 +12,7 @@ import { refill } from "@/lib/rate-limit";
 export async function ingest(req: Request): Promise<Response> {
   const body = await req.json();
-  const bucket = refill(readBucket(req), Date.now(), 4);
+  const bucket = refill(readBucket(req), Date.now(), 16);
   if (bucket.tokens < 1) return new Response("slow down", { status: 429 });
diff --git a/app/public/rate-limit-flow.png b/app/public/rate-limit-flow.png
new file mode 100644
index 0000000..7777777
Binary files /dev/null and b/app/public/rate-limit-flow.png differ
`;

const WORKER_LOG = Array.from({ length: 60 }, (_, i) => {
  const second = String(i % 60).padStart(2, "0");
  const level = i % 17 === 0 ? "WARN" : "INFO";
  return `2026-10-02T08:00:${second}Z ${level} worker[42] processed batch ${String(i + 1)} (\`ingest\` ${String(120 + i * 3)} ms)`;
}).join("\n");

/** A one-page PDF with a correct xref table, so every browser viewer opens it. */
function minimalPdf(text: string): string {
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(body.length);
    body += `${String(i + 1)} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return body;
}

export const ARTIFACT_FIXTURES: ArtifactFixture[] = [
  {
    title: "Dashboard (wide)",
    filename: "dashboard-wide.svg",
    mimeType: "image/svg+xml",
    type: "screenshot",
    content: mockScreenshot(1600, 500, "Wide dashboard", 210),
  },
  {
    title: "Mobile screen (tall)",
    filename: "mobile-tall.svg",
    mimeType: "image/svg+xml",
    type: "screenshot",
    content: mockScreenshot(520, 1400, "Tall mobile view", 280),
  },
  {
    title: "Architecture diagram (square)",
    filename: "architecture.svg",
    mimeType: "image/svg+xml",
    type: "screenshot",
    content: mockScreenshot(1000, 1000, "Architecture", 150),
  },
  {
    title: "Metric card (narrow snippet)",
    filename: "metric-card.html",
    mimeType: "text/html",
    type: "html-snippet",
    content: NARROW_SNIPPET,
  },
  {
    title: "Regional table (wide snippet)",
    filename: "regional-table.html",
    mimeType: "text/html",
    type: "html-snippet",
    content: WIDE_SNIPPET,
  },
  {
    title: "report.json",
    filename: "report.json",
    mimeType: "application/json",
    type: "text",
    content: REPORT_JSON,
  },
  {
    title: "Implementation notes",
    filename: "implementation-notes.md",
    mimeType: "text/markdown",
    type: "markdown",
    content:
      "# Implementation notes\n\nA [source file](file://app/src/lib/artifact-view.ts) and **bold** text.\n",
  },
  {
    title: "Project README",
    filename: "README.MD",
    mimeType: "application/octet-stream",
    type: "markdown",
    content: "# Project README\n\nProject setup notes.\n",
  },
  {
    title: "export.csv",
    filename: "export.csv",
    mimeType: "text/csv",
    type: "text",
    content: EXPORT_CSV,
  },
  {
    title: "worker.log",
    filename: "worker.log",
    mimeType: "application/octet-stream",
    type: "text",
    content: WORKER_LOG,
  },
  {
    title: "Summary PDF",
    filename: "summary.pdf",
    mimeType: "application/pdf",
    type: "pdf",
    content: minimalPdf("Seeded PDF artifact"),
  },
  {
    title: "rate-limit-ingest.diff",
    filename: "rate-limit-ingest.diff",
    mimeType: "text/x-diff",
    type: "diff",
    content: PRESENTED_PATCH,
  },
];
