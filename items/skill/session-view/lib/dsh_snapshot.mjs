import { zstdDecompressSync } from 'node:zlib';
function frameLength(bytes) {
  if (bytes.length < 5 || bytes.readUInt32LE(0) !== 0xfd2fb528) throw new Error();
  const descriptor = bytes[4], single = (descriptor >> 5) & 1;
  if (descriptor & 0x18) throw new Error();
  let pos = 5 + (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3]
    + [single ? 1 : 0, 2, 4, 8][descriptor >> 6];
  while (true) {
    if (pos + 3 > bytes.length) throw new Error();
    const block = bytes.readUIntLE(pos, 3), type = (block >> 1) & 3;
    if (type === 3) throw new Error();
    pos += 3 + (type === 1 ? 1 : block >>> 3);
    if (pos > bytes.length) throw new Error();
    if (block & 1) break;
  }
  if (descriptor & 4) pos += 4;
  if (pos > bytes.length) throw new Error();
  return pos;
}
export function decodeDsh(compressed) {
  let offset = 0, decodedBytes = 0, frames = 0;
  const parts = [];
  while (offset < compressed.length) {
    const length = frameLength(compressed.subarray(offset));
    const result = zstdDecompressSync(compressed.subarray(offset, offset + length), { info: true, maxOutputLength: 64 * 1024 * 1024 });
    const consumed = result.engine.bytesWritten;
    if (consumed !== length) throw new Error();
    offset += consumed;
    decodedBytes += result.buffer.length;
    if (decodedBytes > 256 * 1024 * 1024) throw new Error();
    parts.push(result.buffer);
    frames++;
  }
  const rows = Buffer.concat(parts).toString('utf8').trim().split('\n').map(JSON.parse);
  if (rows[0]?.type !== 'session' || ![3, 4].includes(rows[0]?.version)) throw new Error();
  return {rows, frames};
}
