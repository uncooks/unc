import type { InstallationToken, InstallationTokenOptions } from "./client";

// Only local object references carry the invalidator, never serialized credentials.
const invalidators = new WeakMap<object, () => void>();

export function trackInstallationEnvelope<T extends object>(
  token: InstallationToken,
  envelope: T,
): T {
  const remove = invalidators.get(token);
  if (remove) invalidators.set(envelope, remove);
  return envelope;
}

export function rejectInstallationEnvelope(envelope: object) {
  invalidators.get(envelope)?.();
}

interface CacheEntry {
  token?: InstallationToken;
  pending?: Promise<InstallationToken>;
}

/** A cache belongs to one App configuration identity. */
export class InstallationTokenCache {
  private readonly entries = new Map<string, CacheEntry>();

  async mint(
    installationId: number,
    options: InstallationTokenOptions,
    issue: () => Promise<InstallationToken>,
    now: () => number = Date.now,
  ): Promise<InstallationToken> {
    const key = JSON.stringify([
      installationId,
      options.binding && [
        options.binding.accountId,
        options.binding.integrationId,
        options.binding.epoch,
      ],
      options.repositoryIds ? [...options.repositoryIds].sort((a, b) => a - b) : null,
      options.permissions
        ? Object.entries(options.permissions).sort(([a], [b]) => a.localeCompare(b))
        : null,
    ]);
    const cached = this.entries.get(key);
    if (!options.fresh) {
      if (cached?.pending) return cached.pending;
      if (cached?.token && cached.token.expiresAt.getTime() - now() > 15 * 60_000)
        return cached.token;
    }
    const entry: CacheEntry = {};
    this.entries.set(key, entry);
    const pending = issue().then(
      (token) => {
        if (this.entries.get(key) === entry) {
          invalidators.set(token, () => {
            if (this.entries.get(key) === entry) this.entries.delete(key);
          });
          entry.token = token;
          delete entry.pending;
        }
        return token;
      },
      (error: Error) => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
        throw error;
      },
    );
    entry.pending = pending;
    return pending;
  }
}
