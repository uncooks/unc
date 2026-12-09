export const ACCOUNT_SUBDOMAINS_ENV = "UNC_E2E_ACCOUNT_SUBDOMAINS";
export const ACCOUNT_SUBDOMAINS_SPEC = /(?:^|[/\\])account-subdomains\.spec\.ts$/;
export const ACCOUNT_SUBDOMAINS_HOST = "unc.test";
export const ACCOUNT_SUBDOMAINS_SLUGS = ["acme", "beta"] as const;

/** Select before the launcher claims a port or starts a fake. */
export function selectAccountSubdomains(args: readonly string[]): void {
  if (args.some((arg) => /(?:^|[/\\])account-subdomains(?:\.spec(?:\.ts)?)?$/.test(arg))) {
    process.env[ACCOUNT_SUBDOMAINS_ENV] = "1";
  }
}

export function accountSubdomainsScenario(): boolean {
  return accountSubdomainsFlag() === "true" || accountSubdomainsRollback();
}

export function accountSubdomainsRollback(): boolean {
  return process.env[ACCOUNT_SUBDOMAINS_ENV] === "rollback";
}

export function accountSubdomainsFlag(): string {
  return process.env[ACCOUNT_SUBDOMAINS_ENV] === "1" ? "true" : "false";
}

export function accountSubdomainsOrigin(slug: string, baseURL: string): string {
  const url = new URL(baseURL);
  url.hostname = `${slug}.${url.hostname}`;
  return url.origin;
}
