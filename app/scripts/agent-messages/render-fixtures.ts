import { documentBodyHasAttachments, normalizeDocumentBody } from "@/lib/document-markdown";
import type { Tx } from "@/server/task-state/tx";
import type { Entry, Variant } from "./types";

/** Read-only query results for renderers whose policy has already admitted a destination. */
export function renderReadFixture(...results: object[][]): Tx {
  let next = 0;
  const query = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === "then")
          return (resolve: (rows: object[]) => void) => {
            const rows = results[next++];
            if (!rows) throw new Error("Unexpected catalogue fixture query");
            resolve(rows);
          };
        return () => query;
      },
    },
  );
  return { select: () => query } as object as Tx;
}

export function sample(label: string, text: string, when = label): Variant {
  return {
    label,
    text,
    when,
    covers: [],
    ...(normalizeDocumentBody(`prefix\n${text}\nsuffix`) !== `prefix\n${text}\nsuffix` ||
    documentBodyHasAttachments(text)
      ? { byteEncoding: "json" as const }
      : {}),
  };
}

export function sourceEntry(
  symbol: string,
  module: string,
  what: string,
  variants: Variant[],
  senders: string[] = [module],
): Entry {
  return {
    symbol,
    module,
    what,
    variants,
    senders,
    onBarrel: false,
    recipient: "the task's agent",
    trigger: what,
    branches: [],
  };
}
