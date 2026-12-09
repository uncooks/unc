import { mergeProfiles } from "../tests/helpers/sql-profile/report";
const dir = process.argv[2];
if (!dir) throw new Error("Usage: pnpm sql-profile:report <dir>");
const start = performance.now();
const result = mergeProfiles(dir);
console.log(
  JSON.stringify({
    ...result,
    durationMs: performance.now() - start,
    peakRssKiB: process.resourceUsage().maxRSS,
  }),
);
