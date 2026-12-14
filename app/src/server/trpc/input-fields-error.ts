/**
 * A BAD_REQUEST cause naming the inputs it refuses, keyed by input path like a
 * Zod input failure. The tRPC error formatter exposes `fields` as
 * `data.inputErrors` so forms render each message under its input.
 */
export class InputFieldsError extends Error {
  constructor(readonly fields: Record<string, string>) {
    super(Object.values(fields).join(" "));
  }
}
