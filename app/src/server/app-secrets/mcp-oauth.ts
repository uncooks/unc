import { decryptAppSecret, encryptAppSecret } from "./aead";

function mcpCodeVerifierRef(state: string) {
  return { table: "mcp_oauth_pending", column: "code_verifier_ciphertext", rowId: state };
}

export function encryptMcpCodeVerifier(state: string, verifier: string): string {
  return encryptAppSecret(mcpCodeVerifierRef(state), verifier);
}

export function decryptMcpCodeVerifier(state: string, ciphertext: string): string {
  return decryptAppSecret(mcpCodeVerifierRef(state), ciphertext);
}
