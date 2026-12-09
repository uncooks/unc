/**
 * Binary frame codec for the preview tunnel WebSocket.
 *
 * Wire format (must match the Rust runtime codec byte-for-byte):
 *   [4 bytes BE uint32 headerLen][headerLen bytes UTF-8 JSON header][remaining bytes = payload]
 *
 * Headers are camelCase, `type`-tagged, `id` per logical stream (string).
 * `headers` fields in HTTP/WS frames use lower-cased name → value strings.
 *
 * Control-plane → runtime:
 *   httpReq      { id, method, path, headers }  (no payload)
 *   httpReqBody  { id }                          + payload bytes
 *   httpReqEnd   { id }                          (no payload)
 *   httpAbort    { id }                          (no payload)
 *   wsOpen       { id, path, headers }           (no payload)
 *   wsData       { id, binary: bool }            + payload bytes
 *   wsClose      { id, code?, reason? }          (no payload)
 *
 * Runtime → control-plane:
 *   httpResHead  { id, status, headers }         (no payload)
 *   httpResBody  { id }                          + payload bytes
 *   httpResEnd   { id }                          (no payload)
 *   httpError    { id, message }                 (no payload)
 *   wsOpenAck    { id }                          (no payload)
 *   wsOpenErr    { id, message }                 (no payload)
 *   wsData       { id, binary: bool }            + payload bytes  (bidirectional)
 *   wsClose      { id, code?, reason? }          (no payload)     (bidirectional)
 */

export type FrameHeader =
  | { type: "httpReq"; id: string; method: string; path: string; headers: Record<string, string> }
  | { type: "httpReqBody"; id: string }
  | { type: "httpReqEnd"; id: string }
  | { type: "httpAbort"; id: string }
  | { type: "httpResHead"; id: string; status: number; headers: Record<string, string> }
  | { type: "httpResBody"; id: string }
  | { type: "httpResEnd"; id: string }
  | { type: "httpError"; id: string; message: string }
  | { type: "wsOpen"; id: string; path: string; headers: Record<string, string> }
  | { type: "wsOpenAck"; id: string }
  | { type: "wsOpenErr"; id: string; message: string }
  | { type: "wsData"; id: string; binary: boolean }
  | { type: "wsClose"; id: string; code?: number; reason?: string };

/**
 * Encode a frame into a binary Buffer.
 * @param header  Any FrameHeader object (will be JSON-serialised).
 * @param payload Optional payload bytes appended after the header.
 */
export function encodeFrame(header: FrameHeader, payload?: Buffer): Buffer {
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(headerBytes.length, 0);
  if (payload && payload.length > 0) {
    return Buffer.concat([lenBuf, headerBytes, payload]);
  }
  return Buffer.concat([lenBuf, headerBytes]);
}

/**
 * Decode a binary Buffer into `{ header, payload }`.
 * Throws if the buffer is too short or the JSON is invalid.
 */
export function decodeFrame(buf: Buffer): { header: FrameHeader; payload: Buffer } {
  if (buf.length < 4) {
    throw new Error(`Preview tunnel: frame too short (${String(buf.length)} bytes)`);
  }
  const headerLen = buf.readUInt32BE(0);
  if (buf.length < 4 + headerLen) {
    throw new Error(
      `Preview tunnel: frame truncated (expected ${String(4 + headerLen)}, got ${String(buf.length)})`,
    );
  }
  const headerBytes = buf.subarray(4, 4 + headerLen);
  const header = JSON.parse(headerBytes.toString("utf8")) as FrameHeader;
  const payload = buf.subarray(4 + headerLen);
  return { header, payload };
}

/** Normalise WebSocket.RawData to a single Buffer. */
export function rawDataToBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
