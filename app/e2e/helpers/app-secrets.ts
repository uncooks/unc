import { expect } from "@playwright/test";
import { TEST_APP_SECRETS_KEYRING } from "../../tests/fixtures/app-secrets";

export function appSecretsHarnessKid(): string {
  const keyring = process.env.APP_SECRETS_KEYRING ?? TEST_APP_SECRETS_KEYRING;
  const kid = keyring.split(":")[0];
  if (!kid) throw new Error("Missing app-secret harness kid");
  return kid;
}

export function expectAppSecretEnvelope(ciphertext: string, plaintext: string): void {
  expect(ciphertext.startsWith(`as1.${appSecretsHarnessKid()}.`)).toBe(true);
  expect(ciphertext).toMatch(/^as1\.[a-z0-9-]+\.[A-Za-z0-9_-]+$/);
  expect(ciphertext).not.toBe(plaintext);
}
