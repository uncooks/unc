import type { SealedEnvelope } from "@/lib/sealed-secret";

/** Empty plaintext from the shared Rust/TypeScript crypto vectors. */
export const TEST_SEALED_ENVELOPE: SealedEnvelope = {
  v: 2,
  bind: {
    purpose: "git-token",
    target: "https://github.com",
    label: "",
  },
  kid: "vector-active",
  enc: "u6epDPxdb2Wz0eR9fyIg5cjD0Q1tgZ3pvefMXe6dUzY",
  ct: "vLIpZrB51gQJZauI24dRNw",
};
