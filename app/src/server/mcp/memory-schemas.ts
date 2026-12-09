import { z } from "zod";

export const memoryKindNameSchema = z
  .string()
  .min(1)
  .max(50)
  .regex(
    /^[a-z][a-z-]*$/,
    "must start with a lowercase letter and contain only lowercase letters and hyphens",
  );
