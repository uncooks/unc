import { ulid } from "ulid";
import { wireCommandIdSchema } from "@/server/runtime/protocol";

declare const wireCommandIdBrand: unique symbol;

/**
 * A string already proven to match `wireCommandIdSchema`.
 *
 * `sendRuntimeCommand` takes only this type, so an id assembled by hand, such
 * as a template literal with a word before the ULID, does not compile. The
 * constructors below are the only way to get one; each checks the wire shape
 * in the caller's own code, before any mockable send boundary.
 */
export type WireCommandId = string & { readonly [wireCommandIdBrand]: true };

/** A fresh ULID for a command with no durable record to name it after. */
export function newWireCommandId(): WireCommandId {
  return ulid() as WireCommandId;
}

/**
 * `<base>(:<qualifier>)*` from a durable record's ULID and the qualifiers that
 * name one of its sibling commands. Throws when the result is not a valid wire
 * command id, for example a UUID base or an empty qualifier.
 */
export function wireCommandId(base: string, ...qualifiers: string[]): WireCommandId {
  const candidate = [base, ...qualifiers].join(":");
  const parsed = wireCommandIdSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `Invalid wire command id ${JSON.stringify(candidate)}: ${parsed.error.message}`,
    );
  }
  return parsed.data as WireCommandId;
}
