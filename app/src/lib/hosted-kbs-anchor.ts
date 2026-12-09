import type { z } from "zod";
import type { hostedKbsSchema } from "./kbs-account-key";

export type HostedKbsAuthority = z.infer<typeof hostedKbsSchema>;

/** Public main-branch deployment pin. Null means no hosted authority is published. */
export const HOSTED_KBS_AUTHORITY: HostedKbsAuthority | null = null;

type AnchorFields = Record<"kty" | "crv" | "x" | "y", string>;

export function sameKbsTrustAnchor(left: AnchorFields, right: AnchorFields): boolean {
  return (
    left.kty === right.kty && left.crv === right.crv && left.x === right.x && left.y === right.y
  );
}
