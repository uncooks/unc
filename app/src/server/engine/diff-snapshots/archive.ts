import { Readable } from "node:stream";
import { createInflateRaw, crc32 } from "node:zlib";
import {
  snapshotManifestSchema,
  type SnapshotArchive,
  type SnapshotMember,
} from "@/lib/diff-snapshot";
import type { FileStorage } from "@/server/storage/file-storage";

export class InvalidSnapshotError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
function invalid(message: string, status = 400): never {
  throw new InvalidSnapshotError(message, status);
}
function safe(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) invalid("Unsafe ZIP integer");
  return n;
}
function u64(b: Buffer, at: number): number {
  if (at < 0 || at + 8 > b.length) invalid("Truncated ZIP64 field");
  return safe(Number(b.readBigUInt64LE(at)));
}
async function bytes(
  storage: FileStorage,
  key: string,
  start: number,
  size: number,
): Promise<Buffer> {
  if (start < 0 || !Number.isSafeInteger(start + size)) invalid("ZIP range out of bounds");
  if (!size) return Buffer.alloc(0);
  const stream = await storage.read(key, { start, end: start + size - 1 });
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const raw of stream as AsyncIterable<Uint8Array>) {
    const chunk = Buffer.from(raw);
    n += chunk.length;
    if (n > size) invalid("ZIP range exceeds length");
    chunks.push(chunk);
  }
  if (n !== size) invalid("Truncated ZIP range");
  return Buffer.concat(chunks, n);
}

/** Read one admitted member with a bounded inflater. Prefix reads deliberately skip CRC. */
export async function memberStream(
  storage: FileStorage,
  key: string,
  member: SnapshotMember,
  prefix?: number,
): Promise<Readable> {
  const input =
    member.compressedSize === 0
      ? Readable.from([])
      : await storage.read(key, {
          start: member.dataOffset,
          end: member.dataOffset + member.compressedSize - 1,
        });
  const output = member.method === 8 ? input.pipe(createInflateRaw()) : input;
  input.on("error", (error: Error) => output.destroy(error));
  const limit = prefix === undefined ? member.size : Math.min(prefix, member.size);
  async function* read() {
    let total = 0;
    let checksum = 0;
    try {
      for await (const raw of output as AsyncIterable<Uint8Array>) {
        const chunk = Buffer.from(raw);
        total += chunk.length;
        if (total > member.size) invalid("Inflated ZIP member exceeds declared size");
        checksum = crc32(chunk, checksum);
        const used = total - chunk.length;
        if (used < limit) yield chunk.subarray(0, Math.min(chunk.length, limit - used));
        if (prefix !== undefined && prefix < member.size && total >= limit) return;
      }
      if (total !== member.size || checksum !== member.crc32)
        invalid("ZIP member size or CRC mismatch");
    } catch (error) {
      console.warn("[diff-snapshot] member read failed", error);
      throw error;
    } finally {
      output.destroy();
      input.destroy();
    }
  }
  return Readable.from(read());
}
export async function memberBytes(
  storage: FileStorage,
  key: string,
  member: SnapshotMember,
  limit: number,
): Promise<Buffer> {
  const stream = await memberStream(storage, key, member, limit);
  const chunks: Buffer[] = [];
  for await (const raw of stream as AsyncIterable<Uint8Array>) chunks.push(Buffer.from(raw));
  return Buffer.concat(chunks);
}

/** Index the central directory without buffering the archive. ZIP64 and data descriptors are supported. */
export async function indexArchive(
  storage: FileStorage,
  key: string,
  size: number,
  cap: number,
): Promise<SnapshotArchive> {
  if (size < 22 || size > cap) invalid("Invalid archive size");
  const tailStart = Math.max(0, size - 65557);
  const tail = await bytes(storage, key, tailStart, size - tailStart);
  let eocd = tail.length - 22;
  while (
    eocd >= 0 &&
    !(
      tail.readUInt32LE(eocd) === 0x06054b50 &&
      eocd + 22 + tail.readUInt16LE(eocd + 20) === tail.length
    )
  )
    eocd--;
  if (eocd < 0) invalid("ZIP end directory missing");
  if (tail.readUInt16LE(eocd + 4) || tail.readUInt16LE(eocd + 6))
    invalid("Multi-disk ZIP unsupported");
  let count = tail.readUInt16LE(eocd + 10);
  let centralSize = tail.readUInt32LE(eocd + 12);
  let centralOffset = tail.readUInt32LE(eocd + 16);
  let directoryEnd = tailStart + eocd;
  if (count === 65535 || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    const locator = await bytes(storage, key, directoryEnd - 20, 20);
    if (
      locator.readUInt32LE(0) !== 0x07064b50 ||
      locator.readUInt32LE(4) !== 0 ||
      locator.readUInt32LE(16) !== 1
    )
      invalid("Invalid ZIP64 locator");
    directoryEnd = u64(locator, 8);
    const record = await bytes(storage, key, directoryEnd, 56);
    if (record.readUInt32LE(0) !== 0x06064b50 || record.readUInt32LE(16) || record.readUInt32LE(20))
      invalid("Invalid ZIP64 directory");
    count = u64(record, 32);
    centralSize = u64(record, 40);
    centralOffset = u64(record, 48);
    if (u64(record, 24) !== count) invalid("Multi-disk ZIP64 unsupported");
  } else if (tail.readUInt16LE(eocd + 8) !== count) invalid("Inconsistent ZIP directory count");
  if (
    count > 300001 ||
    centralSize > 128 * 1024 * 1024 ||
    safe(centralOffset + centralSize) > directoryEnd
  )
    invalid("ZIP directory exceeds bounds");
  const central = await bytes(storage, key, centralOffset, centralSize);
  // Nearby local headers share bounded range reads, including on object storage.
  const blocks = new Map<number, Buffer>();
  async function localBytes(start: number, length: number): Promise<Buffer> {
    if (start < 0 || start + length > centralOffset) invalid("Local ZIP header out of bounds");
    const chunks: Buffer[] = [];
    for (let at = start; at < start + length;) {
      const base = Math.floor(at / 262144) * 262144;
      let block = blocks.get(base);
      if (!block) {
        block = await bytes(storage, key, base, Math.min(262144, centralOffset - base));
        if (blocks.size >= 4) {
          const first = blocks.keys().next().value;
          if (first !== undefined) blocks.delete(first);
        }
        blocks.set(base, block);
      }
      const used = Math.min(start + length - at, block.length - (at - base));
      if (used <= 0) invalid("Truncated local ZIP header");
      chunks.push(block.subarray(at - base, at - base + used));
      at += used;
    }
    return Buffer.concat(chunks, length);
  }

  const members: Record<string, SnapshotMember> = Object.create(null) as Record<
    string,
    SnapshotMember
  >;
  const spans: { start: number; end: number }[] = [];
  let cursor = 0,
    inflated = 0;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== 0x02014b50)
      invalid("Invalid ZIP central header");
    const flags = central.readUInt16LE(cursor + 8),
      method = central.readUInt16LE(cursor + 10);
    if (
      (flags & ~(method === 8 ? 0x80e : 0x808)) !== 0 ||
      (method !== 0 && method !== 8) ||
      central.readUInt16LE(cursor + 34)
    )
      invalid("Unsupported ZIP encoding");
    const nameSize = central.readUInt16LE(cursor + 28),
      extraSize = central.readUInt16LE(cursor + 30),
      commentSize = central.readUInt16LE(cursor + 32);
    const end = cursor + 46 + nameSize + extraSize + commentSize;
    if (end > central.length) invalid("Truncated ZIP central header");
    const name = central.subarray(cursor + 46, cursor + 46 + nameSize).toString("utf8");
    if (
      !(name === "manifest.json" || /^f\/[0-9]+\.(diff|old|new)$/.test(name)) ||
      Object.hasOwn(members, name)
    )
      invalid("Invalid or duplicate ZIP member name");
    let compressedSize = central.readUInt32LE(cursor + 20),
      memberSize = central.readUInt32LE(cursor + 24),
      offset = central.readUInt32LE(cursor + 42);
    const extra = central.subarray(cursor + 46 + nameSize, cursor + 46 + nameSize + extraSize);
    if (compressedSize === 0xffffffff || memberSize === 0xffffffff || offset === 0xffffffff) {
      let at = 0,
        found = false;
      while (at + 4 <= extra.length) {
        const id = extra.readUInt16LE(at),
          n = extra.readUInt16LE(at + 2);
        if (at + 4 + n > extra.length) invalid("Invalid ZIP extra field");
        if (id === 1) {
          const data = extra.subarray(at + 4, at + 4 + n);
          let p = 0;
          if (memberSize === 0xffffffff) {
            memberSize = u64(data, p);
            p += 8;
          }
          if (compressedSize === 0xffffffff) {
            compressedSize = u64(data, p);
            p += 8;
          }
          if (offset === 0xffffffff) offset = u64(data, p);
          found = true;
          break;
        }
        at += 4 + n;
      }
      if (!found) invalid("ZIP64 member field missing");
    }
    if (offset + 30 > centralOffset) invalid("ZIP local header out of bounds");
    const local = await localBytes(offset, 30);
    if (
      local.readUInt32LE(0) !== 0x04034b50 ||
      local.readUInt16LE(6) !== flags ||
      local.readUInt16LE(8) !== method
    )
      invalid("ZIP local header disagrees");
    const localNameSize = local.readUInt16LE(26),
      localExtraSize = local.readUInt16LE(28);
    if (localNameSize !== nameSize) invalid("ZIP local filename disagrees");
    const localName = await localBytes(offset + 30, localNameSize);
    if (localName.toString("utf8") !== name) invalid("ZIP local filename disagrees");
    const checksum = central.readUInt32LE(cursor + 16);
    if (
      !(flags & 8) &&
      (local.readUInt32LE(14) !== checksum ||
        (local.readUInt32LE(18) !== 0xffffffff && local.readUInt32LE(18) !== compressedSize) ||
        (local.readUInt32LE(22) !== 0xffffffff && local.readUInt32LE(22) !== memberSize))
    )
      invalid("ZIP local sizes disagree");
    if (
      !(flags & 8) &&
      (local.readUInt32LE(18) === 0xffffffff || local.readUInt32LE(22) === 0xffffffff)
    ) {
      const extra = await localBytes(offset + 30 + localNameSize, localExtraSize);
      let at = 0,
        found = false;
      while (at + 4 <= extra.length) {
        const id = extra.readUInt16LE(at),
          length = extra.readUInt16LE(at + 2);
        if (at + 4 + length > extra.length) invalid("Invalid local ZIP64 field");
        if (id === 1) {
          const field = extra.subarray(at + 4, at + 4 + length);
          let p = 0;
          if (local.readUInt32LE(22) === 0xffffffff) {
            if (u64(field, p) !== memberSize) invalid("Local ZIP64 size disagrees");
            p += 8;
          }
          if (local.readUInt32LE(18) === 0xffffffff && u64(field, p) !== compressedSize)
            invalid("Local ZIP64 compressed size disagrees");
          found = true;
          break;
        }
        at += 4 + length;
      }
      if (!found) invalid("Local ZIP64 sizes missing");
    }
    const dataOffset = safe(offset + 30 + localNameSize + localExtraSize);
    if (
      safe(dataOffset + compressedSize) > centralOffset ||
      (method === 0 && memberSize !== compressedSize)
    )
      invalid("ZIP member out of bounds");
    inflated = safe(inflated + memberSize);
    if (inflated > cap) invalid("ZIP uncompressed size exceeds cap", 413);
    members[name] = { dataOffset, compressedSize, size: memberSize, method, crc32: checksum };
    spans.push({ start: offset, end: dataOffset + compressedSize });
    cursor = end;
  }
  if (cursor !== central.length) invalid("Unexpected ZIP directory suffix");
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++)
    if ((spans[i]?.start ?? 0) < (spans[i - 1]?.end ?? 0)) invalid("Overlapping ZIP members");
  const entry = members["manifest.json"];
  if (!entry || entry.size > 64 * 1024 * 1024) invalid("Manifest missing or too large");
  const raw = await memberBytes(storage, key, entry, entry.size);
  const manifest = snapshotManifestSchema.parse(JSON.parse(raw.toString("utf8")));
  const paths = new Set<string>();
  for (const file of manifest.files) {
    if (paths.has(file.path)) invalid("Duplicate manifest path");
    paths.add(file.path);
    for (const side of ["diff", "old", "new"] as const) {
      const name = file[side];
      if (
        name !== null &&
        (!members[name] || !name.endsWith(`.${side}`) || file.omitted.includes(side))
      )
        invalid("Manifest member reference invalid");
    }
  }
  return { manifest, members };
}
