import { z } from "zod";

const TOOLCHAINS_ERROR_TAIL_MAX_BYTES = 2048;
const TOOLCHAINS_ERROR_TAIL_MAX_LINES = 20;
const utf8 = new TextEncoder();

/** Count a final line terminator as part of its line, not as an extra empty line. */
export const toolchainsErrorTailSchema = z.string().refine((tail) => {
  if (
    tail.length === 0 ||
    tail.length > TOOLCHAINS_ERROR_TAIL_MAX_BYTES ||
    utf8.encode(tail).byteLength > TOOLCHAINS_ERROR_TAIL_MAX_BYTES
  )
    return false;
  const text = tail.endsWith("\n") ? tail.slice(0, -1) : tail;
  return text.split("\n").length <= TOOLCHAINS_ERROR_TAIL_MAX_LINES;
}, "Toolchains error tail must fit within 20 lines and 2048 UTF-8 bytes");
