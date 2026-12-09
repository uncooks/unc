import { describe, expect, it } from "vitest";
import { storedSealedEnvelope } from "../../e2e/helpers/sealed-secrets";
import { TEST_SEALED_ENVELOPE } from "../fixtures/sealed-envelope";
const row = {
  kid: TEST_SEALED_ENVELOPE.kid,
  ciphertext: `${TEST_SEALED_ENVELOPE.enc}.${TEST_SEALED_ENVELOPE.ct}`,
  bindPurpose: TEST_SEALED_ENVELOPE.bind.purpose,
  bindTarget: TEST_SEALED_ENVELOPE.bind.target,
  bindLabel: TEST_SEALED_ENVELOPE.bind.label,
};
describe("bound ciphertext storage inspection", () => {
  it("reconstructs a v2 envelope without a plaintext column", () => {
    expect(storedSealedEnvelope(row)).toEqual(TEST_SEALED_ENVELOPE);
  });
  it.each([
    { ciphertext: "plaintext" },
    { ciphertext: row.ciphertext + ".extra" },
    { ciphertext: "bad.bad" },
    { bindPurpose: null },
    { bindTarget: null },
    { bindLabel: null },
    { bindPurpose: "unregistered-purpose" },
  ])("refuses malformed ciphertext or missing binding %j", (change) => {
    expect(() => storedSealedEnvelope({ ...row, ...change })).toThrow();
  });
});
