import { z } from "zod";

// Track the actual checks so the input contract can distinguish a key bound
// from other custom refinements, including on cloned/annotated schemas.
const keyCountChecks = new WeakSet<object>();

export function maxRecordKeys(max: number) {
  const check = z.refine<object>(
    (record) => Object.keys(record).length <= max,
    `At most ${String(max)} record keys are allowed`,
  );
  keyCountChecks.add(check);
  return check;
}

export function isRecordKeyCountCheck(check: object): boolean {
  return keyCountChecks.has(check);
}
