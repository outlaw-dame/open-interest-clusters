export function hasUnsafeControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }

  return false;
}


// Zero-width, bidirectional and invisible formatting characters. They do not render, so they can
// make two different strings look the same, or reorder text when it is shown next to other text.
const INVISIBLE_FORMAT_CLASS = "[\\u00ad\\u061c\\u180e\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u206f\\ufeff\\ufff9-\\ufffb]";
const INVISIBLE_FORMAT_TEST = new RegExp(INVISIBLE_FORMAT_CLASS, "u");
const INVISIBLE_FORMAT_STRIP = new RegExp(INVISIBLE_FORMAT_CLASS, "gu");

/**
 * Removes C0 and C1 control characters plus invisible and bidirectional formatting characters.
 * Use it on display labels taken from untrusted objects. Identifiers should be refused instead,
 * not cleaned, so use `hasUnsafeControlCharacter` or `hasInvisibleFormatCharacter` for those.
 */
export function stripControlAndInvisibleCharacters(value: string): string {
  let result = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
    result += value[index];
  }
  return result.replace(INVISIBLE_FORMAT_STRIP, "");
}

export function hasInvisibleFormatCharacter(value: string): boolean {
  return INVISIBLE_FORMAT_TEST.test(value);
}
