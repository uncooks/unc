import { diffWordsWithSpace } from "diff";
import type { ChangedDocumentField } from "@/server/engine/document-diffs";

type TitleField = Extract<ChangedDocumentField, { field: "title" }>;
type KindField = Extract<ChangedDocumentField, { field: "kind" }>;

/**
 * A document's title and kind changes, inline: the title word-diffed, the
 * kind as `Kind: old → new`. Renders nothing when neither changed. Provider-
 * free, so the Slack embed and the web drawer share it.
 */
export function DocumentScalarChanges({ fields }: { fields: readonly ChangedDocumentField[] }) {
  const title = fields.find((field): field is TitleField => field.field === "title");
  const kind = fields.find((field): field is KindField => field.field === "kind");
  if (!title && !kind) return null;
  return (
    <section className="space-y-1" data-testid="document-diff-scalar-changes">
      {title ? (
        <p className="text-15 font-semibold break-words text-t1 [overflow-wrap:anywhere]">
          {diffWordsWithSpace(title.before, title.after).map((part, index) =>
            part.added ? (
              <ins key={index} className="doc-scalar-inserted">
                {part.value}
              </ins>
            ) : part.removed ? (
              <del key={index} className="doc-scalar-deleted">
                {part.value}
              </del>
            ) : (
              <span key={index}>{part.value}</span>
            ),
          )}
        </p>
      ) : null}
      {kind ? (
        <p className="text-12 text-t2" data-testid="document-diff-kind-change">
          Kind: {kind.before ?? "none"} → {kind.after ?? "none"}
        </p>
      ) : null}
    </section>
  );
}
