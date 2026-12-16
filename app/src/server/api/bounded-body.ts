export type BoundedBodyErrorReason =
  | "invalid_length"
  | "timeout"
  | "too_large"
  | "invalid_encoding";

export class BoundedBodyError extends Error {
  constructor(readonly reason: BoundedBodyErrorReason) {
    super(`request body ${reason.replace("_", " ")}`);
    this.name = "BoundedBodyError";
  }
}

/**
 * Read a request body as bytes without trusting the client: a declared length
 * over the limit is refused before reading, and the streamed size is counted as
 * it arrives and cancels the stream once it passes the limit. With `timeoutMs`
 * the whole read has one deadline.
 */
export async function readBoundedRequestBytes(
  request: Pick<Request, "headers" | "body">,
  limits: { maxBytes: number; timeoutMs?: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) throw new BoundedBodyError("invalid_length");
    if (BigInt(declaredLength) > BigInt(limits.maxBytes)) throw new BoundedBodyError("too_large");
  }

  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const deadline = limits.timeoutMs === undefined ? null : Date.now() + limits.timeoutMs;
  try {
    for (;;) {
      let read: ReadableStreamReadResult<Uint8Array>;
      if (deadline === null) read = await reader.read();
      else {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new BoundedBodyError("timeout");
        let timeout: ReturnType<typeof setTimeout> | undefined;
        read = await Promise.race([
          reader.read(),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(() => {
              reject(new BoundedBodyError("timeout"));
            }, remaining);
          }),
        ]).finally(() => {
          clearTimeout(timeout);
        });
      }
      if (read.done) break;
      size += read.value.byteLength;
      if (size > limits.maxBytes) throw new BoundedBodyError("too_large");
      chunks.push(read.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read a request body as UTF-8 text through `readBoundedRequestBytes`, under
 * one deadline for the whole read.
 */
export async function readBoundedRequestBody(
  request: Pick<Request, "headers" | "body">,
  limits: { maxBytes: number; timeoutMs: number },
): Promise<string> {
  const bytes = await readBoundedRequestBytes(request, limits);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new BoundedBodyError("invalid_encoding");
  }
}

/**
 * Parse a multipart/urlencoded form from a body read through
 * `readBoundedRequestBytes`, so an undeclared or chunked body cannot be
 * buffered past `maxBytes`. `too_large` when the body passes the limit,
 * `invalid` for a malformed length or form.
 */
export async function readBoundedFormData(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; form: FormData } | { ok: false; reason: "too_large" | "invalid" }> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await readBoundedRequestBytes(request, { maxBytes });
  } catch (error) {
    if (error instanceof BoundedBodyError)
      return { ok: false, reason: error.reason === "too_large" ? "too_large" : "invalid" };
    return { ok: false, reason: "invalid" };
  }
  try {
    const form = await new Response(bytes, {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
    return { ok: true, form };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
