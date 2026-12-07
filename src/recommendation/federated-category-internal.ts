// Small helpers shared by the federated category modules. Not exported from the package index.

/** Most elements read from one caller-owned array of claims or affinities. Longer arrays are refused. */
export const FEDERATED_CATEGORY_MAX_SNAPSHOT_ELEMENTS = 16_384;

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Copies a caller-owned array by reading its length once and then each index once. A plain spread
 * is not enough: an element getter that pushes onto the live array makes the iterator keep going,
 * so a length check made before the copy no longer holds. Returns null when the array is longer
 * than `max`, before anything is allocated or read.
 */
export function snapshotArray<T>(value: readonly T[], max: number): T[] | null {
  const length = value.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > max) return null;
  const copy: T[] = [];
  for (let index = 0; index < length; index += 1) copy.push(value[index] as T);
  return copy;
}

/** The canonical BCP 47 form of a language tag, or null when it is not a well-formed one. */
export function canonicalLanguageTag(value: string, maxLength: number): string | null {
  if (value.length > maxLength) return null;
  try {
    return Intl.getCanonicalLocales(value)[0] ?? null;
  } catch {
    return null;
  }
}
