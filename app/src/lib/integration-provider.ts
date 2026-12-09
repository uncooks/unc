import type { IntegrationProvider } from "@/server/db/schema";

export function installationProviderForRouting(provider: string): IntegrationProvider | null {
  switch (provider) {
    case "slack":
      return "slack";
    case "mcp":
      return "mcp";
    case "github":
    case "github_app":
      return "github_app";
    default:
      return null;
  }
}

/** Connections may use the routing id or its registered installation-provider alias. */
export function connectionMatchesRoutingProvider(
  provider: string,
  connectionProvider: string,
): boolean {
  return (
    provider === connectionProvider ||
    installationProviderForRouting(provider) === connectionProvider
  );
}
