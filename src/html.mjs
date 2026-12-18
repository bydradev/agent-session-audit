// Self-contained HTML report: one file, no network and no external assets, so
// an audit opens offline and can be shared safely. The page is the approved
// design in report-template.html: inline CSS, one inline script that renders
// with textContent only, under a strict Content-Security-Policy. This module
// swaps the template's sample JSON for the audit's report JSON and pins the
// page script in the policy by its SHA-256 hash, so no other script can run.
// Transcripts are untrusted: the JSON is escaped so no value can close the
// script element or be read as markup.

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMPLATE_URL = new URL("./report-template.html", import.meta.url);
const DATA_OPEN = '<script type="application/json" id="audit-data">';
// These read only the trusted template shipped in the package, never input.
// End tags are matched in any case and with anything up to ">", as HTML does.
const DATA_BLOCK = /(<script type="application\/json" id="audit-data">)[\s\S]*?(<\/script[^>]*>)/gi;
// The page script is the only <script> element without attributes.
const PAGE_SCRIPT = /<script>([\s\S]*?)<\/script[^>]*>/gi;
// The template allows inline scripts so it can be previewed on its own; the
// report replaces that with the page script's hash.
const TEMPLATE_SCRIPT_SRC = "script-src 'unsafe-inline'";

let cachedTemplate;

/** The page template shipped in the package (with its invented sample data). */
export function reportTemplate() {
  cachedTemplate ??= readFileSync(TEMPLATE_URL, "utf8");
  return cachedTemplate;
}

/**
 * JSON that is safe inside a script element: "<", ">" and "&" become \u
 * escapes, so text such as "</script>" or "<!--" cannot end or confuse the
 * element, and U+2028/U+2029 are escaped for older JavaScript parsers. The
 * result still parses as the same JSON.
 */
export function embedJson(value) {
  return JSON.stringify(value ?? null).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The CSP source for an inline script: 'sha256-<base64 of its UTF-8 text>'. */
export function scriptHash(text) {
  return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

/**
 * Default report path: a fresh private directory (mode 0700) in the OS temp
 * directory, never in the checkout. A fresh directory stops another local user
 * from pre-creating the file or a symlink there.
 */
export function defaultHtmlPath(date = new Date()) {
  const stamp = date.toISOString().replace(/[:.]/g, "-");
  const dir = mkdtempSync(path.join(os.tmpdir(), "agent-session-audit-"));
  return path.join(dir, `report-${stamp}.html`);
}

/**
 * Build the page from the JSON report (see docs/design.md for its fields).
 * @param {{ report: object, generatedAt?: string, template?: string }} input
 * @returns {string}
 */
export function buildHtml({ report, generatedAt, template: source = reportTemplate() } = {}) {
  // Browsers hash an inline script after turning CRLF into LF, so a checkout
  // with Windows line endings must be normalised before the hash is taken.
  const template = source.replace(/\r\n?/g, "\n");
  const data = { ...(report ?? {}) };
  if (generatedAt) data.generatedAt = generatedAt;
  const blocks = template.match(DATA_BLOCK) ?? [];
  if (blocks.length !== 1 || template.split(DATA_OPEN).length !== 2) {
    throw new Error("the report template must hold exactly one audit-data block");
  }
  const scripts = [...template.matchAll(PAGE_SCRIPT)];
  if (scripts.length !== 1 || template.split(TEMPLATE_SCRIPT_SRC).length !== 2) {
    throw new Error("the report template must hold one page script and one script-src 'unsafe-inline' policy");
  }
  const pinned = template.replace(TEMPLATE_SCRIPT_SRC, () => `script-src ${scriptHash(scripts[0][1])}`);
  // A function replacement, so "$" in the data is never a replacement pattern.
  return pinned.replace(DATA_BLOCK, (_match, open, close) => `${open}\n${embedJson(data)}\n${close}`);
}
