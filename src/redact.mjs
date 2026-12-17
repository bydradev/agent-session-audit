export const CATEGORIES = ["api_key", "bearer", "private_key", "jwt", "home_dir"];

const API_KEY_RULES = [
  [/oc_sk_[A-Za-z0-9_-]{8,}/g, "[REDACTED:api_key]"],
  [/sk-[A-Za-z0-9_-]{16,}/g, "[REDACTED:api_key]"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/g, "[REDACTED:api_key]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED:api_key]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:api_key]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "[REDACTED:api_key]"],
];

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
// A bare "bearer 1" is prose, not a token: the standalone form needs a
// token-shaped value. After an Authorization header, any value is a secret.
const BEARER = /(authorization:\s*bearer\s+)\S+|\bbearer\s+([A-Za-z0-9._~+/=-]{16,})/gi;
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

function bump(counts, category) {
  counts[category] = (counts[category] ?? 0) + 1;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace secrets and the home directory in one string.
 * @param {string} text
 * @param {{ homeDir?: string }} [options]
 * @returns {{ text: string, counts: Record<string, number> }}
 */
export function redactText(text, { homeDir } = {}) {
  if (typeof text !== "string") throw new TypeError("redactText expects a string");

  const counts = {};
  let out = text;

  // The home directory goes first so paths are gone before any key pattern
  // can consume part of them.
  const home = typeof homeDir === "string" ? homeDir.replace(/[/\\]+$/, "") : "";
  if (home) {
    // Tool arguments are JSON-serialized, which doubles backslashes: a
    // Windows home path appears escaped as often as it appears raw.
    const variants = [...new Set([home, JSON.stringify(home).slice(1, -1)])].sort(
      (a, b) => b.length - a.length,
    );
    for (const variant of variants) {
      // Match the home path only as a whole path segment, so a short home
      // directory does not eat the start of a longer user name.
      const pattern = new RegExp(`${escapeRegExp(variant)}(?![A-Za-z0-9._-])`, "g");
      out = out.replace(pattern, () => {
        bump(counts, "home_dir");
        return "$HOME";
      });
    }
  }

  out = out.replace(PRIVATE_KEY, () => {
    bump(counts, "private_key");
    return "[REDACTED:private_key]";
  });

  out = out.replace(BEARER, (_match, headerPrefix) => {
    bump(counts, "bearer");
    return headerPrefix ? `${headerPrefix}[REDACTED:bearer]` : "[REDACTED:bearer]";
  });

  out = out.replace(JWT, () => {
    bump(counts, "jwt");
    return "[REDACTED:jwt]";
  });

  for (const [pattern, replacement] of API_KEY_RULES) {
    out = out.replace(pattern, () => {
      bump(counts, "api_key");
      return replacement;
    });
  }

  return { text: out, counts };
}

/**
 * Redact every event's text without mutating the input.
 * @param {Array<{ text: string } & Record<string, unknown>>} events
 * @param {{ homeDir?: string }} [options]
 * @returns {{ events: Array<Record<string, unknown>>, counts: Record<string, number>, total: number }}
 */
export function redactEvents(events, { homeDir } = {}) {
  const counts = {};
  let total = 0;
  const tally = (result) => {
    for (const [category, count] of Object.entries(result.counts)) {
      counts[category] = (counts[category] ?? 0) + count;
      total += count;
    }
    return result.text;
  };

  const redacted = events.map((event) => {
    const next = { ...event, text: tally(redactText(event.text, { homeDir })) };
    // The event label is rendered into the prompt too, so it is data as well.
    if (typeof event.tool === "string") next.tool = tally(redactText(event.tool, { homeDir }));
    if (typeof event.command === "string") next.command = tally(redactText(event.command, { homeDir }));
    return next;
  });

  return { events: redacted, counts, total };
}
