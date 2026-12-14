import { z } from "zod";

// A raw 32-byte coordinate has 43 base64url characters, with two zero padding bits.
const coordinateSchema = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);

/** Public-only P-256 JWK shared by the wire protocol and account-key verification. */
export const kbsTrustAnchorSchema = z
  .object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: coordinateSchema,
    y: coordinateSchema,
  })
  .strict();
