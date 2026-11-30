import {isUtf8} from 'node:buffer';
import {closeSync, fstatSync, openSync, readSync} from 'node:fs';
import {join} from 'node:path';

export const pageLimit = 8_192;
export const streams = ['stdout', 'stderr'];

// A byte offset can fall inside a UTF-8 character. Only adjust boundaries
// for valid sequences so arbitrary command output still makes progress.
function crossing(bytes, position) {
  if ((bytes[position] & 0xc0) !== 0x80) return null;
  for (let start = position - 1; start >= Math.max(0, position - 3); start--) {
    const first = bytes[start];
    if ((first & 0xc0) === 0x80) continue;
    const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc2 ? 2 : 0;
    const end = start + width;
    if (position < end && end <= bytes.length && isUtf8(bytes.subarray(start, end))) return {start, end};
    break;
  }
  return null;
}

// A running process can split a character across writes. Keep a valid
// incomplete suffix for the next poll instead of advancing past it.
function completePrefix(bytes) {
  for (let i = bytes.length - 1; i >= Math.max(0, bytes.length - 3); i--) {
    if ((bytes[i] & 0xc0) === 0x80) continue;
    if (bytes[i] >= 0xc2) {
      const decoder = new TextDecoder('utf-8', {ignoreBOM: true});
      if (!decoder.decode(bytes.subarray(i), {stream: true})) return i;
    }
    break;
  }
  return bytes.length;
}

function readPage(total, offset, limit, running, read) {
  const tail = offset === undefined;
  const start = tail ? Math.max(0, total - limit) : Math.min(offset, total);
  const end = Math.min(total, start + limit);
  const base = Math.max(0, start - 3);
  const bytes = read(base, Math.min(total, end + 3) - base);
  let from = start - base;
  let to = end - base;
  const first = crossing(bytes, from);
  if (first) from = tail && first.end < to ? first.end : first.start;
  if (!tail) to = Math.min(to, from + limit);
  const last = crossing(bytes, to);
  if (last) to = last.start > from ? last.start : last.end;
  if (running && base + bytes.length === total) {
    to = Math.min(to, completePrefix(bytes));
    from = Math.min(from, to);
  }
  return {text: bytes.toString('utf8', from, to), range: {total_bytes: total, start: base + from, end: base + to}};
}

function streamPage(directory, result, stream, offset, limit) {
  let fd;
  try {
    fd = openSync(join(directory, stream + '.log'), 'r');
  } catch (error) {
    if (error.code !== 'ENOENT' || result.output_bytes) throw error;
    // Old completed jobs stored their captured prefix in result.json.
    // A newly submitted job may not have created either log yet.
    const bytes = Buffer.from(result[stream] ?? '', 'utf8');
    return readPage(bytes.length, offset, limit, false, (start, length) => bytes.subarray(start, start + length));
  }
  try {
    return readPage(fstatSync(fd).size, offset, limit, result.status === 'running', (start, length) => {
      const bytes = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const count = readSync(fd, bytes, filled, length - filled, start + filled);
        if (!count) throw new Error('Command log changed while reading');
        filled += count;
      }
      return bytes;
    });
  } finally {
    closeSync(fd);
  }
}

export function readOutput(directory, result, {stream, offset, limit = pageLimit} = {}) {
  if (stream !== undefined && !streams.includes(stream)) throw new Error('stream must be stdout or stderr');
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
    throw new Error('offset must be a nonnegative byte offset');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > pageLimit) {
    throw new Error(`limit must be between 1 and ${pageLimit} bytes`);
  }
  const response = {...result, truncated: Boolean(result.truncated), output_ranges: {}};
  delete response.stdout;
  delete response.stderr;
  if (result.truncated && !result.output_bytes) response.legacy_truncated = true;
  for (const name of stream ? [stream] : streams) {
    const {text, range} = streamPage(directory, result, name, offset, limit);
    response[name] = text;
    response.output_ranges[name] = range;
    response.truncated ||= range.start > 0 || range.end < range.total_bytes;
  }
  return response;
}
