// Small byte helpers that behave like the Buffer calls they replace, but only use
// standard JavaScript so the same code runs in browsers and workers.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DECODE = new Int8Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i += 1) DECODE[ALPHABET.charCodeAt(i)] = i;
// The url-safe characters are accepted on input, as Buffer does.
DECODE[0x2d] = 62;
DECODE[0x5f] = 63;

const encoder = new TextEncoder();

/** UTF-8 bytes of a string. Lone surrogates become U+FFFD, matching Buffer. */
export function utf8Bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

/** Standard padded base64, the same text Buffer#toString("base64") produces. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8) | (bytes[i + 2] as number);
    chunk += ALPHABET.charAt(n >> 18) + ALPHABET.charAt((n >> 12) & 63) + ALPHABET.charAt((n >> 6) & 63) + ALPHABET.charAt(n & 63);
    if (chunk.length >= 8192) {
      parts.push(chunk);
      chunk = "";
    }
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = (bytes[i] as number) << 16;
    chunk += `${ALPHABET.charAt(n >> 18)}${ALPHABET.charAt((n >> 12) & 63)}==`;
  } else if (rest === 2) {
    const n = ((bytes[i] as number) << 16) | ((bytes[i + 1] as number) << 8);
    chunk += `${ALPHABET.charAt(n >> 18)}${ALPHABET.charAt((n >> 12) & 63)}${ALPHABET.charAt((n >> 6) & 63)}=`;
  }
  parts.push(chunk);
  return parts.join("");
}

/**
 * Lenient base64 decode with the same rules as Buffer.from(text, "base64"): both alphabets are
 * accepted, characters outside the alphabet are skipped, decoding stops at the first "=", and
 * leftover bits are dropped. Callers that need strict input must validate it first.
 */
export function base64ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let length = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x3d) break;
    const value = code < 128 ? (DECODE[code] as number) : -1;
    if (value < 0) continue;
    acc = ((acc << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[length] = (acc >> bits) & 0xff;
      length += 1;
    }
  }
  return out.slice(0, length);
}

/** True when both arrays hold the same bytes. Not constant time, so not for secrets. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}
