import { z } from "zod";

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;
const noControls = (value: string) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value);

export const mcpStdioCommandSchema = z.enum(["npx", "uvx"]);
export const mcpStdioPackageSchema = z
  .string()
  .refine(
    (value) =>
      utf8Length(value) >= 1 &&
      utf8Length(value) <= 256 &&
      !/[\s\u0000-\u001f\u007f-\u009f]/u.test(value) &&
      !value.startsWith("-"),
    "Package must be 1–256 UTF-8 bytes without whitespace, control characters or a leading hyphen",
  );
export const mcpStdioArgsSchema = z
  .array(
    z
      .string()
      .refine(
        (value) => utf8Length(value) <= 1024 && noControls(value),
        "Argument must be at most 1024 UTF-8 bytes without control characters",
      ),
  )
  .max(64);
export const mcpStdioEnvNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)
  .refine(
    (value) => !/^(?:PATH$|HOME$|XDG_|UNC_|LD_|DYLD_|NODE_OPTIONS$)/iu.test(value),
    "Environment variable name is reserved",
  );
/** Validate plaintext before sealing; the control plane receives envelopes only. */
export const mcpStdioEnvValueSchema = z
  .string()
  .refine(
    (value) => utf8Length(value) <= 8192 && !value.includes("\0"),
    "Environment value must be at most 8192 UTF-8 bytes without NUL",
  );
