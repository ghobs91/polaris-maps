import { inflateRaw } from 'pako';

/**
 * Minimal ZIP reader for on-device Takeout archives.
 *
 * Supports stored (method 0) and deflate (method 8) entries — the two methods
 * Google Takeout produces. It reads the central directory, so entries written
 * with data descriptors are handled correctly. No filesystem extraction is
 * needed: only the small JSON/CSV entries are inflated and decoded in memory.
 */

export interface ZipEntry {
  path: string;
  data: Uint8Array;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

function u16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function u32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

export function utf8Decode(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i++];
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
    } else if (byte >= 0xc0 && byte < 0xe0) {
      const c2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((byte & 0x1f) << 6) | c2);
    } else if (byte >= 0xe0 && byte < 0xf0) {
      const c2 = bytes[i++] & 0x3f;
      const c3 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((byte & 0x0f) << 12) | (c2 << 6) | c3);
    } else {
      const c2 = bytes[i++] & 0x3f;
      const c3 = bytes[i++] & 0x3f;
      const c4 = bytes[i++] & 0x3f;
      let code = ((byte & 0x07) << 18) | (c2 << 12) | (c3 << 6) | c4;
      code -= 0x10000;
      out += String.fromCharCode(0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff));
    }
  }
  return out;
}

export function base64ToBytes(base64: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const lookup = new Int16Array(256).fill(-1);
  for (let i = 0; i < alphabet.length; i++) lookup[alphabet.charCodeAt(i)] = i;

  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = lookup[clean.charCodeAt(i)];
    const c1 = lookup[clean.charCodeAt(i + 1)];
    const c2 = clean[i + 2] === '=' ? -1 : lookup[clean.charCodeAt(i + 2)];
    const c3 = clean[i + 3] === '=' ? -1 : lookup[clean.charCodeAt(i + 3)];
    if (c0 < 0 || c1 < 0) break;
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
    if (c2 >= 0 && c3 >= 0) out.push(((c2 & 0x03) << 6) | c3);
  }
  return new Uint8Array(out);
}

/** Read all entries from a ZIP archive held in memory. */
export function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (u32(view, i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Not a valid ZIP archive.');

  const entryCount = u16(view, eocd + 10);
  const centralOffset = u32(view, eocd + 16);
  let cursor = centralOffset;
  const entries: ZipEntry[] = [];

  for (let n = 0; n < entryCount; n++) {
    if (cursor + 46 > bytes.length || u32(view, cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error('ZIP central directory is corrupt.');
    }
    const method = u16(view, cursor + 10);
    const compressedSize = u32(view, cursor + 20);
    const uncompressedSize = u32(view, cursor + 24);
    const nameLength = u16(view, cursor + 28);
    const extraLength = u16(view, cursor + 30);
    const commentLength = u16(view, cursor + 32);
    const localOffset = u32(view, cursor + 42);
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const path = utf8Decode(nameBytes);
    cursor += 46 + nameLength + extraLength + commentLength;

    // Directories and macOS resource forks are not useful for imports.
    if (path.endsWith('/') || path.startsWith('__MACOSX/')) continue;

    if (localOffset + 30 > bytes.length || u32(view, localOffset) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error(`ZIP local header is corrupt for ${path}.`);
    }
    const localNameLength = u16(view, localOffset + 26);
    const localExtraLength = u16(view, localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.length) throw new Error(`ZIP entry ${path} is truncated.`);
    const compressed = bytes.subarray(dataStart, dataEnd);

    let data: Uint8Array;
    if (method === 0) {
      data = new Uint8Array(compressed);
    } else if (method === 8) {
      data = inflateRaw(compressed);
      if (uncompressedSize > 0 && data.length !== uncompressedSize) {
        // Not fatal: some writers record 0 or padded sizes in the central dir.
        if (data.length === 0) throw new Error(`ZIP entry ${path} decompressed to nothing.`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${path}.`);
    }
    entries.push({ path, data });
  }
  return entries;
}
