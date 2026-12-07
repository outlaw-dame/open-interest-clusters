// The `%TypedArray%.prototype[Symbol.toStringTag]` getter reads the array's internal type, so it names
// "Uint8Array" for an array from another realm (an iframe, `vm`) where `instanceof` says no, and it
// cannot be faked with a `Symbol.toStringTag` property.
const typedArrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)?.get as (this: unknown) => unknown;

/** True for a `Uint8Array` from any realm, a `Buffer` and a subclass; false for every other view, buffer, string or array-like. */
export function isUint8Array(value: unknown): value is Uint8Array {
  return typedArrayTag.call(value) === "Uint8Array";
}
