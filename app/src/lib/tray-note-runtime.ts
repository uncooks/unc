import { isBlankMarkdown } from "@/lib/blank-markdown";

/** A mounted field's live document, independent of its debounced draft value. */
interface TrayNoteReader {
  read: () => string | undefined;
  refresh: (markdown: string) => void;
}

interface Lease {
  editor: TrayNoteReader;
  baseline: string;
  empty: boolean;
}

interface Owner {
  editors: Map<string, Set<TrayNoteReader>>;
  leases: Map<string, Lease>;
  uploads: Map<symbol, (() => void) | undefined>;
}

export interface TrayUploadBatch {
  isCurrent: () => boolean;
  onUploaded: (ids: string[], adopt?: (ids: string[]) => void) => boolean;
  finish: () => void;
}

export type BeginTrayUpload = (hold?: () => void) => TrayUploadBatch;

export interface TrayNoteBinding {
  mount: (reader: TrayNoteReader) => () => void;
  takeLease: () => void;
  captureChange: () => ((markdown: string) => void) | undefined;
  captureUpload: () => TrayUploadBatch & {
    canInsert: () => boolean;
    append: (markdown: string) => void;
  };
}

/** Owner and lease identities are generations. A captured identity cannot be reused after discard. */
export class TrayNoteRuntime {
  private owners = new Map<string, Owner>();

  constructor(
    private readDraft: (owner: string, field: string) => string,
    private writeDraft: (owner: string, field: string, markdown: string) => void,
    private publish: () => void,
  ) {}

  private get(owner: string): Owner {
    let entry = this.owners.get(owner);
    if (!entry) {
      entry = { editors: new Map(), leases: new Map(), uploads: new Map() };
      this.owners.set(owner, entry);
    }
    return entry;
  }

  private releaseIfIdle(owner: string, entry: Owner): void {
    if (!entry.editors.size && !entry.uploads.size && this.owners.get(owner) === entry)
      this.owners.delete(owner);
  }

  mount(owner: string, field: string, editor: TrayNoteReader): () => void {
    const entry = this.get(owner);
    const editors = entry.editors.get(field) ?? new Set();
    editors.add(editor);
    entry.editors.set(field, editors);
    if (!entry.leases.has(field)) this.takeLease(owner, field, editor);
    return () => {
      if (this.owners.get(owner) !== entry || !editors.delete(editor)) return;
      if (entry.leases.get(field)?.editor === editor) {
        this.flush(owner, field);
        entry.leases.delete(field);
      }
      if (!editors.size) entry.editors.delete(field);
      this.releaseIfIdle(owner, entry);
    };
  }

  takeLease(owner: string, field: string, editor: TrayNoteReader): void {
    const entry = this.owners.get(owner);
    if (!entry?.editors.get(field)?.has(editor) || entry.leases.get(field)?.editor === editor)
      return;
    this.flush(owner, field);
    this.refresh(owner, field, entry, editor);
  }

  /** Transfer from a sibling editor, or commit the current live text. */
  commit(owner: string, field: string, editor: TrayNoteReader | null): string {
    const entry = this.owners.get(owner);
    if (
      editor &&
      entry?.editors.get(field)?.has(editor) &&
      entry.leases.get(field)?.editor !== editor
    ) {
      this.takeLease(owner, field, editor);
      // Transfer already committed the outgoing text. The incoming editor
      // refreshed from the very draft that will be captured by this command.
      return this.readDraft(owner, field);
    }
    return this.flush(owner, field);
  }

  private refresh(owner: string, field: string, entry: Owner, editor: TrayNoteReader): void {
    entry.leases.delete(field);
    const markdown = this.readDraft(owner, field);
    editor.refresh(markdown);
    const baseline = editor.read() ?? markdown;
    entry.leases.set(field, { editor, baseline, empty: isBlankMarkdown(baseline) });
  }

  private write(owner: string, field: string, lease: Lease, markdown: string): void {
    if (markdown === lease.baseline) return;
    lease.baseline = markdown;
    if (this.readDraft(owner, field) !== markdown) this.writeDraft(owner, field, markdown);
  }

  captureChange(owner: string, field: string, editor: TrayNoteReader) {
    const lease = this.owners.get(owner)?.leases.get(field);
    if (lease?.editor !== editor) return;
    return (markdown: string) => {
      if (this.owners.get(owner)?.leases.get(field) === lease)
        this.write(owner, field, lease, markdown);
    };
  }

  reportEmpty(owner: string, field: string, editor: TrayNoteReader, empty: boolean): void {
    const lease = this.owners.get(owner)?.leases.get(field);
    if (lease?.editor !== editor || lease.empty === empty) return;
    lease.empty = empty;
    this.publish();
  }

  isEmpty(owner: string, field: string): boolean {
    return (
      this.owners.get(owner)?.leases.get(field)?.empty ??
      isBlankMarkdown(this.readDraft(owner, field))
    );
  }

  readLive(owner: string, field: string): string {
    return this.owners.get(owner)?.leases.get(field)?.editor.read() ?? this.readDraft(owner, field);
  }

  flush(owner: string, field: string): string {
    const lease = this.owners.get(owner)?.leases.get(field);
    if (lease) {
      const markdown = lease.editor.read();
      if (markdown !== undefined) this.write(owner, field, lease, markdown);
    }
    return this.readDraft(owner, field);
  }

  /** Refresh the active editor after settlement changes the source draft. */
  sync(owner: string, field: string): void {
    const entry = this.owners.get(owner);
    const lease = entry?.leases.get(field);
    if (entry && lease) this.refresh(owner, field, entry, lease.editor);
  }

  beginUpload(
    owner: string,
    discardUploads: (ids: string[]) => void,
    hold?: () => void,
  ): TrayUploadBatch {
    const entry = this.get(owner);
    const token = Symbol();
    entry.uploads.set(token, hold);
    this.publish();
    const isCurrent = () => this.owners.get(owner) === entry && entry.uploads.has(token);
    return {
      isCurrent,
      onUploaded: (ids, adopt) => {
        if (!isCurrent()) {
          discardUploads(ids);
          return false;
        }
        adopt?.(ids);
        return true;
      },
      finish: () => {
        if (!isCurrent()) return;
        entry.uploads.delete(token);
        this.releaseIfIdle(owner, entry);
        this.publish();
      },
    };
  }

  captureNoteUpload(
    owner: string,
    field: string,
    editor: TrayNoteReader | null,
    discardUploads: (ids: string[]) => void,
  ) {
    const batch = this.beginUpload(owner, discardUploads);
    const lease = this.owners.get(owner)?.leases.get(field);
    return {
      ...batch,
      canInsert: () =>
        batch.isCurrent() &&
        lease?.editor === editor &&
        this.owners.get(owner)?.leases.get(field) === lease,
      append: (markdown: string) => {
        if (!batch.isCurrent()) return;
        const current = this.flush(owner, field);
        const separator = current && !/\s$/.test(current) ? " " : "";
        this.writeDraft(owner, field, `${current}${separator}${markdown}`);
        this.sync(owner, field);
      },
    };
  }

  isUploading(owner: string): boolean {
    return Boolean(this.owners.get(owner)?.uploads.size);
  }

  holdSwitch(owner: string): boolean {
    for (const hold of this.owners.get(owner)?.uploads.values() ?? []) {
      if (!hold) continue;
      hold();
      return true;
    }
    return false;
  }

  discard(owner: string): void {
    // Drop the readers as well as tokens; an old field's cleanup must not resurrect the draft.
    this.owners.delete(owner);
  }

  reset(): void {
    this.owners.clear();
  }
}
