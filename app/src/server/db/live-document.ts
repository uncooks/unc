import { documents } from "@/server/db/schema";

type DocumentRow = typeof documents.$inferSelect;

export type LiveDocumentRow = DocumentRow & {
  state: "live";
  currentRevisionId: string;
  kind: string;
  title: string;
  body: string;
  version: number;
};

export function requireLiveDocumentRow(row: DocumentRow): LiveDocumentRow {
  if (
    row.state !== "live" ||
    row.currentRevisionId === null ||
    row.kind === null ||
    row.title === null ||
    row.body === null ||
    row.version === null
  ) {
    throw new Error("document is not live");
  }
  return row as LiveDocumentRow;
}
