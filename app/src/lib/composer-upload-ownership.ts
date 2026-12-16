import type { JsonValue } from "@/lib/json-value";
import { extractUploadIds } from "@/lib/upload-refs";

/** The most ids one composer remembers; the setup save accepts as many. */
export const MAX_OWNED_UPLOADS = 100;

export interface OwnershipStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

/** Deletes uploads; resolves with the ids whose delete succeeded. */
export type DeleteUploads = (ids: readonly string[]) => Promise<readonly string[]>;

export function ownershipStorageKey(key: string): string {
  return `unc.composerUploads.${key}`;
}

/** Every upload id referenced in any of `markdowns`. */
export function uploadIdsInMarkdown(...markdowns: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const markdown of markdowns) {
    for (const id of extractUploadIds(markdown)) ids.add(id);
  }
  return ids;
}

/**
 * Live text that mounted forms hold under one ownership key, such as an open
 * selection-comment popover. Every settle and Clear of that key keeps the ids
 * these texts reference, whichever mount runs it.
 */
const heldTextReaders = new Map<string, Set<() => string>>();

/**
 * Upload ids a composer created and has not sent yet, persisted per composer
 * so a reload or remount keeps them. Sends reserve the ids their text
 * references until the send settles, so an edit, Clear, or a second send
 * meanwhile cannot delete an upload the submitted message still cites.
 */
export class ComposerUploadOwnership {
  private readonly reservations = new Map<number, Set<string>>();
  private nextReservation = 1;

  constructor(
    private readonly key: string,
    private readonly storage: OwnershipStorage,
    private deleteUploads: DeleteUploads,
  ) {}

  /** Swap the delete transport; a React owner passes its latest mutation. */
  setDeleteUploads(deleteUploads: DeleteUploads): void {
    this.deleteUploads = deleteUploads;
  }

  owned(): string[] {
    const raw = this.storage.get(ownershipStorageKey(this.key));
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as JsonValue;
      return Array.isArray(parsed)
        ? parsed.filter((id): id is string => typeof id === "string")
        : [];
    } catch {
      return [];
    }
  }

  add(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const next = [...this.owned()];
    for (const id of ids) {
      const lower = id.toLowerCase();
      if (!next.includes(lower)) next.push(lower);
    }
    this.write(next.slice(-MAX_OWNED_UPLOADS));
  }

  /** Drop ids from ownership without deleting them. */
  forget(ids: Iterable<string>): void {
    const gone = new Set(ids);
    if (gone.size === 0) return;
    this.write(this.owned().filter((id) => !gone.has(id)));
  }

  /**
   * Registers text a mounted form still holds, read at every settle and Clear
   * of this key. Returns the unregister to run on unmount.
   */
  holdText(read: () => string): () => void {
    const readers = heldTextReaders.get(this.key) ?? new Set<() => string>();
    readers.add(read);
    heldTextReaders.set(this.key, readers);
    return () => {
      readers.delete(read);
      if (readers.size === 0 && heldTextReaders.get(this.key) === readers) {
        heldTextReaders.delete(this.key);
      }
    };
  }

  /** Hold every id `text` references until `release` or `settleSent`. */
  reserve(text: string): number {
    const token = this.nextReservation;
    this.nextReservation += 1;
    this.reservations.set(token, uploadIdsInMarkdown(text));
    return token;
  }

  /** A refused send: its ids stay owned. */
  release(token: number): void {
    this.reservations.delete(token);
  }

  /**
   * A send whose outcome is unknown: it may have delivered its ids, so they
   * leave ownership without being deleted and no later settle can delete them.
   */
  forgetReserved(token: number): void {
    const ids = this.reservations.get(token);
    this.reservations.delete(token);
    if (ids) this.forget(ids);
  }

  /**
   * One submit of `text`. `send` resolves true once the text is persisted,
   * which settles against `current()`; false only for a local refusal that
   * sent nothing, which releases. A throw is an unknown outcome, since a
   * server error can follow a committed write, so its ids are forgotten.
   */
  async track(
    text: string,
    send: () => Promise<boolean>,
    current: () => string | null,
  ): Promise<boolean> {
    const token = this.reserve(text);
    let sent: boolean;
    try {
      sent = await send();
    } catch (error) {
      this.forgetReserved(token);
      throw error;
    }
    if (!sent) {
      this.release(token);
      return false;
    }
    await this.settleSent(token, text, current());
    return true;
  }

  /**
   * The send `token` persisted `text`. The sent ids now belong to the message.
   * Owned ids absent from `text`, from the editor's `currentMarkdown` and from
   * every other open reservation lost their pill and are deleted. A null
   * `currentMarkdown` means the editor unmounted and its draft is preserved
   * elsewhere, so the unsent ids stay owned for the next send or Clear.
   */
  async settleSent(token: number, text: string, currentMarkdown: string | null): Promise<void> {
    this.reservations.delete(token);
    this.forget(uploadIdsInMarkdown(text));
    if (currentMarkdown === null) return;
    await this.discardExcept(uploadIdsInMarkdown(currentMarkdown));
  }

  /** Clear: every owned id no open send holds is deleted. */
  async discardAll(): Promise<void> {
    await this.discardExcept(new Set());
  }

  /** Delete only files delivered to a discarded draft generation. */
  async discardUploaded(ids: readonly string[]): Promise<void> {
    this.forget(await this.deleteUploads(ids));
  }

  private async discardExcept(keep: ReadonlySet<string>): Promise<void> {
    const held = new Set(keep);
    for (const read of heldTextReaders.get(this.key) ?? []) {
      for (const id of uploadIdsInMarkdown(read())) held.add(id);
    }
    for (const ids of this.reservations.values()) {
      for (const id of ids) held.add(id);
    }
    const discard = this.owned().filter((id) => !held.has(id));
    if (discard.length === 0) return;
    // A failed delete stays owned and is retried on the next settle.
    this.forget(await this.deleteUploads(discard));
  }

  private write(ids: readonly string[]): void {
    const storageKey = ownershipStorageKey(this.key);
    if (ids.length === 0) this.storage.remove(storageKey);
    else this.storage.set(storageKey, JSON.stringify(ids));
  }
}
