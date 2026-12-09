import type { JsonValue } from "@/lib/json-value";

export class InvalidJsonbPayload extends Error {
  constructor() {
    super("invalid_payload");
  }
}

function assertStringSafe(text: string): void {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0) throw new InvalidJsonbPayload();
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new InvalidJsonbPayload();
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new InvalidJsonbPayload();
  }
}

/** Bound traversal and reject strings that PostgreSQL JSONB cannot represent. */
export function assertJsonbSafe(value: JsonValue): void {
  const pending = [{ value, depth: 0 }];
  let remaining = 100_000;
  while (pending.length) {
    const item = pending.pop();
    if (!item) break;
    if (--remaining < 0 || item.depth > 64) throw new InvalidJsonbPayload();
    if (typeof item.value === "string") assertStringSafe(item.value);
    else if (typeof item.value === "number" && !Number.isFinite(item.value))
      throw new InvalidJsonbPayload();
    else if (item.value !== null && typeof item.value === "object") {
      for (const [key, nested] of Object.entries(item.value)) {
        assertStringSafe(key);
        pending.push({ value: nested, depth: item.depth + 1 });
      }
    }
  }
}
