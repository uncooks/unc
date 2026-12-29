import { must } from "./assert";

/** Read the key id from a generated app-secret fixture envelope. */
export function appSecretEnvelopeKid(envelope: string): string {
  return must(envelope.split(".")[1], "app secret envelope key id");
}
