// Internal. A small, strict reader for the part of RFC 8941 Structured Field Values that HTTP
// message signatures use: dictionaries whose members are byte sequences (Signature, Content-Digest)
// or inner lists of strings (Signature-Input), with parameters. Anything else is a parse failure.
// Duplicate dictionary keys, duplicate parameter keys, decimals, dates, display strings and bare
// dictionary keys are refused instead of being given the RFC's last-one-wins treatment.

import { base64ToBytes, bytesToBase64 } from "../runtime/bytes.js";

export type SfBareItem =
  | { kind: "integer"; value: number }
  | { kind: "string"; value: string }
  | { kind: "token"; value: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "bytes"; value: Uint8Array };

export interface SfParameter {
  key: string;
  value: SfBareItem;
}

export interface SfItem {
  value: SfBareItem;
  params: readonly SfParameter[];
}

export type SfDictionaryValue =
  | { kind: "bytes"; value: Uint8Array; params: readonly SfParameter[] }
  | { kind: "inner_list"; items: readonly SfItem[]; params: readonly SfParameter[]; raw: string };

export interface SfDictionaryMember {
  key: string;
  value: SfDictionaryValue;
}

export class StructuredFieldError extends Error {}

export interface StructuredFieldLimits {
  maxChars: number;
  maxMembers: number;
  maxListItems: number;
  maxParams: number;
}

export const DEFAULT_STRUCTURED_FIELD_LIMITS: StructuredFieldLimits = Object.freeze({
  maxChars: 8_192,
  maxMembers: 16,
  maxListItems: 32,
  maxParams: 16
});

const KEY_START = /[a-z*]/u;
const KEY_REST = /[a-z0-9_\-.*]/u;
const TOKEN_START = /[A-Za-z*]/u;
const TOKEN_REST = /[A-Za-z0-9:/!#$%&'*+\-.^_`|~]/u;
const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/u;

function fail(): never {
  throw new StructuredFieldError("Malformed structured field.");
}

class Reader {
  pos = 0;
  constructor(readonly src: string) {}

  eof(): boolean {
    return this.pos >= this.src.length;
  }

  peek(): string {
    return this.src[this.pos] ?? "";
  }

  skipSp(): void {
    while (this.src[this.pos] === " ") this.pos += 1;
  }

  skipOws(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t") this.pos += 1;
  }

  key(): string {
    const start = this.pos;
    if (!KEY_START.test(this.peek())) fail();
    this.pos += 1;
    while (!this.eof() && KEY_REST.test(this.peek())) this.pos += 1;
    return this.src.slice(start, this.pos);
  }

  bareItem(): SfBareItem {
    const c = this.peek();
    if (c === '"') return { kind: "string", value: this.string() };
    if (c === ":") return { kind: "bytes", value: this.bytes() };
    if (c === "?") {
      const next = this.src[this.pos + 1];
      if (next !== "0" && next !== "1") fail();
      this.pos += 2;
      return { kind: "boolean", value: next === "1" };
    }
    if (c === "-" || (c >= "0" && c <= "9")) return { kind: "integer", value: this.integer() };
    if (TOKEN_START.test(c)) {
      const start = this.pos;
      this.pos += 1;
      while (!this.eof() && TOKEN_REST.test(this.peek())) this.pos += 1;
      return { kind: "token", value: this.src.slice(start, this.pos) };
    }
    return fail();
  }

  string(): string {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.eof()) fail();
      const c = this.src[this.pos] as string;
      this.pos += 1;
      if (c === "\\") {
        const next = this.src[this.pos];
        if (next !== '"' && next !== "\\") fail();
        out += next;
        this.pos += 1;
      } else if (c === '"') {
        return out;
      } else {
        const code = c.charCodeAt(0);
        if (code < 0x20 || code > 0x7e) fail();
        out += c;
      }
    }
  }

  bytes(): Uint8Array {
    this.pos += 1;
    const end = this.src.indexOf(":", this.pos);
    if (end < 0) fail();
    const body = this.src.slice(this.pos, end);
    // Require canonical padding. Node's decoder would otherwise accept unpadded or garbled input.
    if (body.length % 4 !== 0 || !BASE64_BODY.test(body)) fail();
    this.pos = end + 1;
    const decoded = base64ToBytes(body);
    if (bytesToBase64(decoded) !== body) fail();
    return decoded;
  }

  integer(): number {
    const start = this.pos;
    if (this.peek() === "-") this.pos += 1;
    const digitsStart = this.pos;
    while (!this.eof() && this.peek() >= "0" && this.peek() <= "9") this.pos += 1;
    const digits = this.pos - digitsStart;
    if (digits === 0 || digits > 15) fail();
    // A decimal point makes it a decimal, which signatures never use.
    if (this.peek() === ".") fail();
    return Number.parseInt(this.src.slice(start, this.pos), 10);
  }

  params(limit: number): SfParameter[] {
    const out: SfParameter[] = [];
    while (this.peek() === ";") {
      this.pos += 1;
      this.skipSp();
      const key = this.key();
      if (out.some((p) => p.key === key)) fail();
      let value: SfBareItem = { kind: "boolean", value: true };
      if (this.peek() === "=") {
        this.pos += 1;
        value = this.bareItem();
      }
      out.push({ key, value });
      if (out.length > limit) fail();
    }
    return out;
  }

  item(limit: number): SfItem {
    const value = this.bareItem();
    return { value, params: this.params(limit) };
  }
}

/** Parses a dictionary whose values are byte sequences or inner lists. Throws StructuredFieldError. */
export function parseStructuredDictionary(
  src: string,
  limits: StructuredFieldLimits = DEFAULT_STRUCTURED_FIELD_LIMITS
): SfDictionaryMember[] {
  if (typeof src !== "string" || src.length === 0 || src.length > limits.maxChars) fail();
  const reader = new Reader(src);
  const members: SfDictionaryMember[] = [];
  reader.skipOws();
  for (;;) {
    const key = reader.key();
    if (members.some((m) => m.key === key)) fail();
    if (reader.peek() !== "=") fail();
    reader.pos += 1;
    let value: SfDictionaryValue;
    if (reader.peek() === "(") {
      const rawStart = reader.pos;
      reader.pos += 1;
      const items: SfItem[] = [];
      for (;;) {
        reader.skipSp();
        if (reader.peek() === ")") {
          reader.pos += 1;
          break;
        }
        if (reader.eof()) fail();
        // Items need a space between them: a closing quote may not run into the next item.
        if (items.length > 0 && reader.src[reader.pos - 1] !== " ") fail();
        items.push(reader.item(limits.maxParams));
        if (items.length > limits.maxListItems) fail();
      }
      value = { kind: "inner_list", items, params: reader.params(limits.maxParams), raw: src.slice(rawStart, reader.pos) };
    } else if (reader.peek() === ":") {
      const bytes = reader.bytes();
      value = { kind: "bytes", value: bytes, params: reader.params(limits.maxParams) };
    } else {
      return fail();
    }
    members.push({ key, value });
    if (members.length > limits.maxMembers) fail();
    reader.skipOws();
    if (reader.eof()) return members;
    if (reader.peek() !== ",") fail();
    reader.pos += 1;
    reader.skipOws();
    if (reader.eof()) fail();
  }
}

export function serializeSfString(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

function serializeBare(item: SfBareItem): string {
  switch (item.kind) {
    case "integer": return String(item.value);
    case "string": return serializeSfString(item.value);
    case "token": return item.value;
    case "boolean": return item.value ? "?1" : "?0";
    case "bytes": return `:${bytesToBase64(item.value)}:`;
  }
}

export function serializeSfParameters(params: readonly SfParameter[]): string {
  return params
    .map((p) => (p.value.kind === "boolean" && p.value.value ? `;${p.key}` : `;${p.key}=${serializeBare(p.value)}`))
    .join("");
}

export function serializeSfItem(item: SfItem): string {
  return `${serializeBare(item.value)}${serializeSfParameters(item.params)}`;
}
