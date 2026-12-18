import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const appRoot = fileURLToPath(new URL("../", import.meta.url));

/**
 * Compile only the application graph. Node still loads installed packages,
 * including the pg module that tracing patches on first require.
 * @param {{ entryPoint?: string, outfile?: string }} options
 * @returns {Promise<void>}
 */
export async function buildServer({
  entryPoint = resolve(appRoot, "server.ts"),
  outfile = resolve(appRoot, ".next/unc-server/server.cjs"),
} = {}) {
  await build({
    absWorkingDir: appRoot,
    tsconfig: resolve(appRoot, "tsconfig.json"),
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node26",
    packages: "external",
    keepNames: true,
    sourcemap: "linked",
    sourcesContent: false,
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    await buildServer();
  } else if (args.length === 1 && args[0] === "--dev") {
    await buildServer({ outfile: resolve(appRoot, "build/custom-server-dev/server.cjs") });
  } else {
    console.error("Usage: node scripts/build-server.mjs [--dev]");
    process.exitCode = 1;
  }
}
