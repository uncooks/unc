import { z } from "zod";

export const RUNTIME_TOOLCHAINS_MAX = 50;
export const TOOLCHAINS_RETENTION_KEYS_MAX = 16_384;

const BACKENDS = new Set(["aqua", "github", "gitlab", "npm", "pipx", "cargo", "go", "ubi", "gem"]);
const SHORT_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const BACKEND_SPEC = /^[A-Za-z0-9][A-Za-z0-9._@/+\-]*$/;
const NPM_SCOPED_SPEC = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const VERSION_MAX_BYTES = 64;
const VERSION_CHARACTERS = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const BARE_VERSION_MAJOR = /^[vV]?[0-9]{1,4}$/;
const MOVING_VERSIONS = new Set([
  "latest",
  "lts",
  "stable",
  "beta",
  "nightly",
  "master",
  "main",
  "system",
]);
const UTF8 = new TextEncoder();

export function isRuntimeToolchainTool(tool: string): boolean {
  const colon = tool.indexOf(":");
  if (colon === -1) return SHORT_NAME.test(tool);
  const backend = tool.slice(0, colon);
  const spec = tool.slice(colon + 1);
  return (
    BACKENDS.has(backend) &&
    spec.length <= 128 &&
    !spec.includes("..") &&
    (BACKEND_SPEC.test(spec) || (backend === "npm" && NPM_SCOPED_SPEC.test(spec)))
  );
}

export function isRuntimeToolchainVersion(version: string): boolean {
  // Check the cheap lower bound first so oversized input never needs encoding.
  if (
    version.length === 0 ||
    version.length > VERSION_MAX_BYTES ||
    UTF8.encode(version).byteLength > VERSION_MAX_BYTES
  )
    return false;
  if (!VERSION_CHARACTERS.test(version) || BARE_VERSION_MAJOR.test(version)) return false;
  const lower = version.toLowerCase();
  return !MOVING_VERSIONS.has(lower) && !lower.startsWith("lts-") && !lower.startsWith("sub-");
}

export const runtimeToolchainToolSchema = z
  .string()
  .refine(isRuntimeToolchainTool, "Invalid tool name");
export const runtimeToolchainVersionSchema = z
  .string()
  .refine(isRuntimeToolchainVersion, "Use an exact version like 22.11.0");
export const runtimeToolchainSchema = z.strictObject({
  tool: runtimeToolchainToolSchema,
  version: runtimeToolchainVersionSchema,
});
export type RuntimeToolchain = z.infer<typeof runtimeToolchainSchema>;

const MISE_REGISTRY_URL = "https://mise.jdx.dev/registry.html#tools";

/** @public Runtime settings use the first registry backend, or the explicit backend the user typed. */
export function runtimeToolchainVersionsUrl(backendSpec?: string | null): string {
  const colon = backendSpec?.indexOf(":") ?? -1;
  if (!backendSpec || colon === -1) return MISE_REGISTRY_URL;

  const backend = backendSpec.slice(0, colon);
  const spec = backendSpec.slice(colon + 1);
  const segments = spec.split("/");
  if (segments.some((part) => part === "." || part === ".." || part === ""))
    return MISE_REGISTRY_URL;
  const path = segments.map((segment) => encodeURIComponent(segment)).join("/");
  switch (backend) {
    case "github":
    case "aqua":
    case "ubi":
      return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(spec)
        ? `https://github.com/${path}/releases`
        : MISE_REGISTRY_URL;
    case "npm":
      return isRuntimeToolchainTool(backendSpec)
        ? `https://www.npmjs.com/package/${path.replace(/^%40/, "@")}?activeTab=versions`
        : MISE_REGISTRY_URL;
    case "cargo":
      return `https://crates.io/crates/${path}/versions`;
    case "pipx":
      return `https://pypi.org/project/${path}/#history`;
    case "gem":
      return `https://rubygems.org/gems/${path}/versions`;
    case "go":
      return `https://pkg.go.dev/${path}?tab=versions`;
    default:
      return MISE_REGISTRY_URL;
  }
}
