import type { CommandDraftStore } from "@/lib/command-drafts";
import { commandOverlay } from "@/lib/command-overlay";
import { canonicalClientCommandPayload } from "@/lib/command-request-hash";
import type { JsonObject } from "@/lib/json-value";
import type { PlanComment } from "@/lib/plan-comments";

export type PlanCommandKind = "approvePlan" | "rejectPlan" | "commentOnPlan";
type PlanHost = "inline" | "drawer";

const NO_COMMENTS: PlanComment[] = [];

/** One draft, upload owner and submit lock for every mounted view of this Plan. */
export class PlanApprovalController {
  readonly owner: string;
  private persisting: PlanCommandKind | null = null;
  private attempts = new Map<PlanCommandKind, { key: string; id: string }>();

  constructor(
    private store: CommandDraftStore,
    private planId: string,
  ) {
    this.owner = `plan:${planId}`;
  }

  comments = (): PlanComment[] =>
    (this.store.get(this.owner).comments as PlanComment[] | undefined) ?? NO_COMMENTS;

  setComments = (next: PlanComment[] | ((current: PlanComment[]) => PlanComment[])): void => {
    const comments = typeof next === "function" ? next(this.comments()) : next;
    this.store.set(
      this.owner,
      "comments",
      comments.map(({ id, quote, body, line, lineEnd }) => ({
        id,
        quote,
        body,
        ...(line === undefined ? {} : { line }),
        ...(lineEnd === undefined ? {} : { lineEnd }),
      })),
    );
  };

  appendUpload(id: string, markdown: string): void {
    this.setComments((current) =>
      current.map((comment) =>
        comment.id === id
          ? {
              ...comment,
              body: `${comment.body}${comment.body && !/\s$/.test(comment.body) ? " " : ""}${markdown}`,
            }
          : comment,
      ),
    );
  }

  rejectHost = (): PlanHost | null => {
    const host = this.store.get(this.owner).rejectDialog;
    return host === "inline" || host === "drawer" ? host : null;
  };

  setRejectHost(host: PlanHost | null): void {
    this.store.set(this.owner, "rejectDialog", host ?? "");
  }

  getPersisting = () => this.persisting;

  isBlocked(): boolean {
    return (
      this.persisting !== null ||
      this.store.trayNotes.isUploading(this.owner) ||
      commandOverlay
        .getSnapshot()
        .some(
          (entry) =>
            entry.surface === "plan" && entry.ownerRef === this.planId && entry.state !== "refused",
        )
    );
  }

  heldText = () =>
    [
      ...this.comments().map((comment) => comment.body),
      this.store.trayNotes.readLive(this.owner, "note"),
      this.store.trayNotes.readLive(this.owner, "rejectFeedback"),
    ].join("\n\n");

  async run(
    kind: PlanCommandKind,
    payload: JsonObject,
    queue: (commandId: string) => Promise<void>,
  ): Promise<void> {
    if (this.isBlocked()) return;
    this.persisting = kind;
    this.store.publish();
    try {
      const key = canonicalClientCommandPayload(payload);
      const saved = this.attempts.get(kind);
      const id = saved?.key === key ? saved.id : crypto.randomUUID();
      this.attempts.set(kind, { key, id });
      await queue(id);
    } finally {
      this.persisting = null;
      this.store.publish();
    }
  }

  settle(commandId: string): void {
    for (const [kind, attempt] of this.attempts) {
      if (attempt.id === commandId) this.attempts.delete(kind);
    }
  }
}
