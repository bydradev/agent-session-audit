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
 * Estimate tokens as ceil(bytes / 4 * 1.25). Despite the factor this is not a
 * safety margin: on the recall fixtures it runs about 8% under the API's
 * measured count. Computed as ceil(bytes * 5 / 16) to avoid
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
  return Math.ceil((bytes * 5) / 16);
}

/**
 * Thousands-separated token count, e.g. 1234 -> "1,234".
 * @param {number} n
 * @returns {string}
 */
export function formatTokens(n) {
  return numberFormat.format(n);
}
