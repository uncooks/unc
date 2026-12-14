import { z } from "zod";

/** Validate every own entry without interpreting prototype-property names as object structure. */
export function ownKeyRecordSchema<Value extends z.ZodType>(key: z.ZodString, value: Value) {
  return z
    .custom<Record<string, z.input<Value>>>(
      (input) =>
        input !== null &&
        typeof input === "object" &&
        !Array.isArray(input) &&
        (Object.getPrototypeOf(input) === Object.prototype ||
          Object.getPrototypeOf(input) === null),
      "Expected an object record",
    )
    .transform((input, context) => {
      const entries: [string, z.output<Value>][] = [];
      for (const [name, raw] of Object.entries(input)) {
        const parsedKey = key.safeParse(name);
        const parsedValue = value.safeParse(raw);
        if (!parsedKey.success)
          for (const issue of parsedKey.error.issues)
            context.addIssue({ ...issue, path: [name, ...issue.path] });
        if (!parsedValue.success)
          for (const issue of parsedValue.error.issues)
            context.addIssue({ ...issue, path: [name, ...issue.path] });
        if (parsedKey.success && parsedValue.success)
          entries.push([parsedKey.data, parsedValue.data]);
      }
      return Object.fromEntries(entries);
    });
}
