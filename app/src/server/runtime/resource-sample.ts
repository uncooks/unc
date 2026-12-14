/** Decoded v2 ping resources. Undefined rejects the sample while preserving liveness. */
export interface RuntimeResourceSample {
  memUsedBytes: number | null;
  memAvailableBytes: number | null;
  diskUsedBytes: number | null;
  diskAvailableBytes: number | null;
  redactionNeedleCount: number;
  redactionNeedleBytes: number;
  redactionFull: boolean;
}

const UNAVAILABLE = BigInt("18446744073709551615");
const MAX_SAFE_BYTES = BigInt(Number.MAX_SAFE_INTEGER);

export function decodeRuntimeResourceSample(payload: Buffer): RuntimeResourceSample | undefined {
  if (payload.length !== 42 || payload[0] !== 2 || payload.readUInt8(41) > 1) return undefined;
  const values = [
    payload.readBigUInt64BE(1),
    payload.readBigUInt64BE(9),
    payload.readBigUInt64BE(17),
    payload.readBigUInt64BE(25),
  ] as const;
  if (values.some((value) => value !== UNAVAILABLE && value > MAX_SAFE_BYTES)) return undefined;
  const bytes = (value: bigint) => (value === UNAVAILABLE ? null : Number(value));
  return {
    redactionNeedleCount: payload.readUInt32BE(33),
    redactionNeedleBytes: payload.readUInt32BE(37),
    redactionFull: payload[41] === 1,
    memUsedBytes: bytes(values[0]),
    memAvailableBytes: bytes(values[1]),
    diskUsedBytes: bytes(values[2]),
    diskAvailableBytes: bytes(values[3]),
  };
}
