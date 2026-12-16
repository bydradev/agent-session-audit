const numberFormat = new Intl.NumberFormat("en-US");

/**
 * UTF-8 byte length of a string.
 * @param {string} text
 * @returns {number}
 */
export function byteLength(text) {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Estimate tokens as four bytes per token with a 10% margin:
 * ceil(bytes / 4 * 1.1), computed as ceil(bytes * 11 / 40) to avoid
 * floating-point drift.
 * @param {string | number} input a string or a byte count
 * @returns {number}
 */
export function estimateTokens(input) {
  let bytes;
  if (typeof input === "string") {
    bytes = byteLength(input);
  } else if (typeof input === "number" && Number.isFinite(input) && input >= 0) {
    bytes = input;
  } else {
    throw new TypeError("estimateTokens expects a string or a non-negative byte count");
  }
  return Math.ceil((bytes * 11) / 40);
}

/**
 * Thousands-separated token count, e.g. 1234 -> "1,234".
 * @param {number} n
 * @returns {string}
 */
export function formatTokens(n) {
  return numberFormat.format(n);
}
