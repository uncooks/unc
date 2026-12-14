import { TRPCError } from "@trpc/server";
import { bindingMatches, type SealedEnvelope, type SecretBinding } from "@/lib/sealed-secret";

/** Which binding fields differ. Destinations are named, never printed: they are URLs. */
function bindingDifferences(actual: SecretBinding, expected: SecretBinding): string[] {
  const differences: string[] = [];
  if (actual.purpose !== expected.purpose)
    differences.push(`purpose (sealed for ${actual.purpose}, expected ${expected.purpose})`);
  if (!bindingMatches({ ...actual, purpose: expected.purpose, label: expected.label }, expected))
    differences.push("destination");
  if (actual.label !== expected.label)
    differences.push(`label (sealed for "${actual.label}", expected "${expected.label}")`);
  return differences;
}

export function requireSecretBinding(envelope: SealedEnvelope, expected: SecretBinding): void {
  if (!bindingMatches(envelope.bind, expected)) {
    const differences = bindingDifferences(envelope.bind, expected);
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Secret binding does not match its ${differences.join(", ") || "destination or purpose"}. Re-enter the secret.`,
    });
  }
}
