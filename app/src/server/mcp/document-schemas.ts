import { z } from "zod";

/** Same shape as `memoryKindNameSchema` — one vocabulary rule for both taxonomies. */
export const documentKindNameSchema = z
  .string()
  .min(1)
  .max(50)
  .regex(
    /^[a-z][a-z-]*$/,
    "must start with a lowercase letter and contain only lowercase letters and hyphens",
  );
