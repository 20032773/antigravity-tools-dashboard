// Minimal protobuf wire reader for Antigravity local SQLite blobs.

export function fields(bytes) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const result = new Map();
  let offset = 0;

  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < data.length; shift += 7n) {
      const byte = data[offset++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint');
  };

  while (offset < data.length) {
    const key = Number(varint());
    const number = key >>> 3;
    const wire = key & 7;
    if (!number) throw new Error('Invalid protobuf field');
    let value;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, varint()));
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
      if (length < 0 || offset + length > data.length) {
        throw new Error('Truncated protobuf');
      }
      value = data.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error('Unsupported protobuf wire type');
    }
    if (!result.has(number)) result.set(number, []);
    result.get(number).push(value);
  }
  return result;
}

export const first = (map, number, fallback = null) => map?.get(number)?.[0] ?? fallback;

export const nested = (map, number) => {
  const raw = first(map, number);
  if (!raw || typeof raw === 'number') return new Map();
  return fields(raw);
};

export const string = (map, number) => {
  const value = first(map, number);
  if (!value || typeof value === 'number') return '';
  return (Buffer.isBuffer(value) ? value : Buffer.from(value)).toString('utf8');
};

export function milliseconds(bytes) {
  if (!bytes || typeof bytes === 'number') return null;
  const map = fields(bytes);
  const secs = first(map, 1, 0);
  const nanos = first(map, 2, 0);
  if (!Number.isFinite(secs)) return null;
  return secs * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0);
}
