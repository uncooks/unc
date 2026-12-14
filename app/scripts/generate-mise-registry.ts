import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const DOWNLOAD_CONNECT_TIMEOUT_SECONDS = 10;
const DOWNLOAD_TOTAL_TIMEOUT_SECONDS = 120;
const REGISTRY_COMMAND_TIMEOUT_MS = 15_000;
const REGISTRY_COMMAND_MAX_OUTPUT = 8 * 1024 * 1024;

const miseRegistrySchema = z
  .array(
    z.object({
      short: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
      backends: z.array(z.string()),
      description: z.string().nullish(),
    }),
  )
  .min(1);

function generateRegistrySnapshot(): void {
  const dockerfile = readFileSync(new URL("../../Dockerfile.runtime", import.meta.url), "utf8");
  const target = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : null;
  if (process.platform !== "linux" || target === null)
    throw new Error("Generate the mise registry on Linux x64 or arm64");

  const miseVersion = /^ARG MISE_VERSION=([0-9.]+)$/m.exec(dockerfile)?.[1];
  const shaArg = target === "x64" ? "MISE_SHA256_X64" : "MISE_SHA256_ARM64";
  const sha256 = new RegExp(`^ARG ${shaArg}=([0-9a-f]{64})$`, "m").exec(dockerfile)?.[1];
  if (!miseVersion || !sha256)
    throw new Error("Missing mise version or checksum in Dockerfile.runtime");

  const tmp = mkdtempSync(join(tmpdir(), "unc-mise-registry-"));
  try {
    const mise = join(tmp, "mise");
    execFileSync(
      "curl",
      [
        "--disable",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--connect-timeout",
        String(DOWNLOAD_CONNECT_TIMEOUT_SECONDS),
        "--max-time",
        String(DOWNLOAD_TOTAL_TIMEOUT_SECONDS),
        "--output",
        mise,
        `https://github.com/jdx/mise/releases/download/v${miseVersion}/mise-v${miseVersion}-linux-${target}`,
      ],
      { stdio: "inherit" },
    );
    const actualHash = createHash("sha256").update(readFileSync(mise)).digest("hex");
    if (actualHash !== sha256) throw new Error("Downloaded mise failed SHA-256 verification");
    chmodSync(mise, 0o700);

    const registry = execFileSync(mise, ["registry", "--json"], {
      cwd: tmp,
      env: { HOME: tmp, NODE_ENV: "production", PATH: process.env.PATH, MISE_OFFLINE: "1" },
      encoding: "utf8",
      timeout: REGISTRY_COMMAND_TIMEOUT_MS,
      maxBuffer: REGISTRY_COMMAND_MAX_OUTPUT,
    });
    const tools = miseRegistrySchema
      .parse(JSON.parse(registry))
      .map(({ short, backends, description }) => ({
        name: short,
        backends,
        description: description ?? "",
      }));
    if (new Set(tools.map(({ name }) => name)).size !== tools.length)
      throw new Error("mise registry reported duplicate names");
    tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const output = new URL("../src/server/runtime/mise-registry.snapshot.json", import.meta.url);
    const formatted = execFileSync(
      fileURLToPath(new URL("../node_modules/.bin/oxfmt", import.meta.url)),
      [
        "--config",
        fileURLToPath(new URL("../../.oxfmtrc.json", import.meta.url)),
        "--stdin-filepath",
        fileURLToPath(output),
      ],
      {
        input: JSON.stringify({ miseVersion, tools }),
        encoding: "utf8",
        timeout: REGISTRY_COMMAND_TIMEOUT_MS,
        maxBuffer: REGISTRY_COMMAND_MAX_OUTPUT,
      },
    );
    writeFileSync(output, formatted);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

generateRegistrySnapshot();
