import {
  appSecretFingerprint,
  decryptAppSecret,
  encryptAppSecret,
  type AppSecretRef,
} from "./aead";

function slackRef(accountIntegrationId: string, column: string): AppSecretRef {
  return { table: "slack_installation_secrets", column, rowId: accountIntegrationId };
}

export function encryptSlackInstallationSecrets(
  accountIntegrationId: string,
  botToken: string,
  signingSecret: string,
) {
  return {
    botToken: encryptAppSecret(slackRef(accountIntegrationId, "bot_token_ciphertext"), botToken),
    signingSecret: encryptAppSecret(
      slackRef(accountIntegrationId, "signing_secret_ciphertext"),
      signingSecret,
    ),
    botTokenFingerprint: appSecretFingerprint(botToken),
  };
}

export function decryptSlackBotToken(accountIntegrationId: string, ciphertext: string): string {
  return decryptAppSecret(slackRef(accountIntegrationId, "bot_token_ciphertext"), ciphertext);
}

export function decryptSlackSigningSecret(
  accountIntegrationId: string,
  ciphertext: string,
): string {
  return decryptAppSecret(slackRef(accountIntegrationId, "signing_secret_ciphertext"), ciphertext);
}
