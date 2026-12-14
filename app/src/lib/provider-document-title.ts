import { DOCUMENT_LIMITS } from "./document-markdown";

const UNSAFE_TITLE_CHARACTER =
  /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu;

function replaceUnpairedSurrogates(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.charAt(index) + value.charAt(index + 1);
        index += 1;
      } else {
        result += "\ufffd";
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      result += "\ufffd";
    } else {
      result += value.charAt(index);
    }
  }
  return result;
}

function truncateUtf16(value: string, limit: number): string {
  let result = "";
  for (const scalar of value) {
    if (result.length + scalar.length > limit) break;
    result += scalar;
  }
  return result;
}

/** Convert a provider-owned title into the bounded, single-line display/index value. */
export function normalizeProviderDocumentTitle(value: string): string {
  const normalized = replaceUnpairedSurrogates(value)
    .normalize("NFC")
    .replace(UNSAFE_TITLE_CHARACTER, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const bounded = truncateUtf16(normalized, DOCUMENT_LIMITS.title).trim();
  return bounded === "" ? "Untitled" : bounded;
}
