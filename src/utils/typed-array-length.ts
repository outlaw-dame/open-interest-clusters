// A Uint8Array subclass can override `length` and `byteLength` to report whatever it likes. This reads
// the byte count through the %TypedArray% getter, which no subclass can replace, so a size check
// made before copying untrusted bytes is about the real buffer.
export const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength")?.get as (this: Uint8Array) => number;
