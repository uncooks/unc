/** Browser origin, or the runtime origin supplied by the server during rendering. */
export function getPublicAppOrigin(serverOrigin?: string): string {
  if (typeof window !== "undefined") {
    return window.location.origin;
  }
  if (!serverOrigin) throw new Error("Public origin provider is required during server rendering");
  return serverOrigin;
}

export function buildRuntimeConnectUrls(serverOrigin?: string): { wsUrl: string; mcpUrl: string } {
  const u = new URL(getPublicAppOrigin(serverOrigin));
  const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${u.host}/ws/runtime`;
  const mcpUrl = `${u.protocol}//${u.host}/mcp`;
  return { wsUrl, mcpUrl };
}

export const RUNTIME_INSTALL_COMMAND =
  "git clone https://github.com/uncooks/unc.git && cd unc && cargo install --path runtime --locked --bin runtime --bin mem --bin doc --bin workers --bin todos";
export const RUNTIME_COMPOSE_COMMAND = "docker compose --profile runtime up -d";

/** Default `--repos-dir`, left unquoted so the shell expands `~`. */
const DEFAULT_RUNTIME_REPOS_DIR = "~/unc-repos";

/** Flags after the launcher; they match `runtime/src/main.rs`. */
function buildRuntimeConnectArgs(opts: { runtimeId: string; serverOrigin?: string }): string {
  const { wsUrl, mcpUrl } = buildRuntimeConnectUrls(opts.serverOrigin);
  return `--url '${wsUrl}' --runtime-id '${opts.runtimeId}' --mcp-url '${mcpUrl}' --repos-dir ${DEFAULT_RUNTIME_REPOS_DIR}`;
}

/** Full connect example. The key goes in the environment: agents can read the runtime's argv. */
export function buildAptsRuntimeConnectCommand(opts: {
  runtimeId: string;
  apiKey: string;
  serverOrigin?: string;
}): string {
  return `UNC_RUNTIME_API_KEY='${opts.apiKey}' runtime connect ${buildRuntimeConnectArgs(opts)}`;
}
