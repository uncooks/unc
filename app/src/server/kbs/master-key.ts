export class KbsUnavailableError extends Error {
  constructor() {
    super("LOCAL_KBS_MASTER_KEY is not set: 64 hex chars, generate with `openssl rand -hex 32`");
    this.name = "KbsUnavailableError";
  }
}

/** The caller owns and clears the returned buffer. */
export function parseMasterKey(value: string | undefined): Buffer | null {
  return value?.length === 64 && /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, "hex") : null;
}

export function requireMasterKey(): Buffer {
  const key = parseMasterKey(process.env.LOCAL_KBS_MASTER_KEY);
  if (!key) throw new KbsUnavailableError();
  return key;
}

export function assertMasterKeyAvailable(): void {
  requireMasterKey().fill(0);
}
