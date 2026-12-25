/** Reading and joining raw bytes, for the parsers of this directory (multipart, content sniffing, images). */

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
}

/** Where needle first occurs, or -1. By hand: node's Buffer.indexOf is several times slower here. */
export function indexOf(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  const first = needle[0];
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    if (hay[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
export const u16be = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
export const u16le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
export const u24le = (b: Uint8Array, at: number) => u16le(b, at) | (b[at + 2] << 16);
export const u32be = (b: Uint8Array, at: number) => ((u16be(b, at) << 16) | u16be(b, at + 2)) >>> 0;
export const u32le = (b: Uint8Array, at: number) => (u16le(b, at) | (u16le(b, at + 2) << 16)) >>> 0;
