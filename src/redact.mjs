export const CATEGORIES = ["api_key", "bearer", "private_key", "jwt", "home_dir", "webhook", "url_password", "secret_value", "header"];

// Literal secrets known to this process, such as the SUBQ_API_KEY a run is
// using: redacted wherever they appear, whether or not a pattern matches. The
// set only grows, so runs that overlap in one process (two programmatic calls
// with different keys) each keep their own key redacted.
const knownSecrets = new Set();

/**
 * Add literal secrets that every later redaction removes (values under 8
 * characters are ignored: too short to be a key, too likely to be text).
 * @param {Array<string | undefined | null>} values
 */
export function addKnownSecrets(values) {
  for (const value of values) if (typeof value === "string" && value.length >= 8) knownSecrets.add(value);
}

/** Forget every known secret. For tests only. */
export function clearKnownSecrets() {
  knownSecrets.clear();
}

const API_KEY_RULES = [
  [/oc_sk_[A-Za-z0-9_-]{8,}/g, "[REDACTED:api_key]"],
  [/sk-[A-Za-z0-9_-]{16,}/g, "[REDACTED:api_key]"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/g, "[REDACTED:api_key]"],
  [/AKIA[0-9A-Z]{16}/g, "[REDACTED:api_key]"],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:api_key]"],
  [/AIza[0-9A-Za-z_-]{30,}/g, "[REDACTED:api_key]"],
  // The rules below were added later. They run after the ones above, so text
  // those already redacted is unchanged.
  // GitHub fine-grained personal access tokens.
  [/github_pat_[A-Za-z0-9_]{36,}/g, "[REDACTED:api_key]"],
  // Stripe secret, restricted and publishable keys, live and test.
  [/(?<![A-Za-z0-9])(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, "[REDACTED:api_key]"],
  // npm access tokens: npm_ and 36 letters or digits.
  [/(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9_])/g, "[REDACTED:api_key]"],
  // Google OAuth: access tokens, refresh tokens and client secrets.
  [/(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20,}/g, "[REDACTED:api_key]"],
  [/(?<![A-Za-z0-9/:.])1\/\/0[A-Za-z0-9_-]{30,}/g, "[REDACTED:api_key]"],
  [/(?<![A-Za-z0-9])GOCSPX-[A-Za-z0-9_-]{20,}/g, "[REDACTED:api_key]"],
];

// A Slack incoming webhook URL is itself the credential.
const SLACK_WEBHOOK = /https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{8,}/g;

// scheme://user:password@host (the user may be empty, as in redis://:pw@host):
// only the password goes.
// The scheme starts at a word boundary, so a long run of letters is scanned
// once, not from every position in it.
// "?" and "#" end a host, so the user part never holds them; a password may
// (generated ones often do), but a port followed by a query or fragment
// holding "@" (host:8080?to=a@b) is skipped where the match is checked. A
// diff's "+" or "-" may lead the line.
const URL_PASSWORD = /(?:(?<![a-z0-9+.-])|(?<=(?:^|\n)[+-]))([a-z][a-z0-9+.-]*:\/\/[^\s/:@'"<>?#]*:)([^\s/@'"<>]+)(@)/gi;

// A value after "=" or a flag: double-quoted (escapes allowed), single-quoted,
// or unquoted up to a space, quote or shell operator (an escaped character
// other than a quote allowed, so the backslash of a following \" stays; \n,
// \r and \t end it too, as in JSON text an unquoted value never spans lines).
const ASSIGNED_VALUE = `"(?:[^"\\\\\\n]|\\\\[^\\n])*"|'[^'\\n]*'|(?:[^\\s'"\`;|&\\\\]|\\\\[^\\s'"nrt\\\\]|\\\\\\\\(?![nrt"\\\\]))+`;

// Names whose value is a secret: an identifier ending in one of these words
// (PASSWORD, DB_PASSWORD, apiKey, GITHUB_TOKEN, aws_secret_access_key...).
// "tokens", "max_tokens" and TOKEN_LIMIT do not end in one.
const SECRET_WORDS = "password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|secret[_-]?key[_-]?base";
// env: NAME=value, any case (DB_PASSWORD, db_password, dbPassword), no
// spaces around "=" (export NAME=... and ?token=... in a URL too).
const ENV_ASSIGNMENT = new RegExp(
  // A double-quoted value may hold escapes ("ab\"cd"); an unquoted one may
  // hold an escaped character other than a quote (abc\!def), so the
  // backslash of an escaped quote after it (DB_PASSWORD=abc\") stays.
  // A diff's "+" or "-" at the start of a line may come right before the name.
  `(?:(?<![A-Za-z0-9_$.-])|(?<=(?:^|\\n)[+-]))([A-Za-z0-9_]*(?:${SECRET_WORDS})=)(${ASSIGNED_VALUE})`,
  "gi",
);
// JSON: "name": "value"; the value may hold escapes (\" or \\).
const JSON_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_\\\\])"[A-Za-z0-9_.-]*(?:${SECRET_WORDS})"\\s*:\\s*")((?:[^"\\\\\\n]|\\\\[^\\n])+)(")`,
  "gi",
);
// The same as it appears escaped inside a JSON string (\"name\": \"value\").
const JSON_ESCAPED_ASSIGNMENT = new RegExp(
  `((?<![A-Za-z0-9_])(\\\\?)"[A-Za-z0-9_.-]*(?:${SECRET_WORDS})\\2"\\s*:\\s*\\2")([^"\\\\\\n]+)(\\2")`,
  "gi",
);
// YAML: at the start of a line, name: value. "name = value" is left out: in a
// transcript it is far more often a line of code than a config file. A "#"
// starts a comment only after a space, so p@ss#word stays one value. A
// unified diff's "+" or "-" may lead the line (the diff is sent too). A
// double-quoted value may hold escapes ("ab\"cd"), a single-quoted one ''.
const YAML_ASSIGNMENT = new RegExp(
  `(^[+-]?[ \\t]*(?:-[ \\t]+)?[A-Za-z0-9_.-]*(?:${SECRET_WORDS})[ \\t]*:[ \\t]*)("(?:[^"\\\\\\n]|\\\\[^\\n])*"|'(?:[^'\\n]|'')*'|[^\\s#'"](?:[^\\n]*?[^\\s])?)((?:[ \\t]+#[^\\n]*)?[ \\t]*)$`,
  "gim",
);
// The AWS credentials file's labelled secret key (INI, spaces around "=").
const AWS_SECRET_LINE = /(^[+-]?[ \t]*aws_secret_access_key[ \t]*=[ \t]*)([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gim;
const NOT_A_SECRET = new Set(["null", "none", "nil", "true", "false", "undefined", "required", "optional", "string"]);
// Words that stand in for a secret in docs and examples (user:password@host).
const PLACEHOLDERS = new Set(["password", "passwd", "pass", "pwd", "secret", "token", "changeme", "example", "redacted", "xxxxxx"]);

// Closing punctuation and spaces that may follow a value without being part of it.
const CLOSING = new Set([..." \t\n\r.,;:!?)]}\"'`\\/"]);

// A value that only names or points at a secret, or is code, is left as it is.
function isSecretValue(raw) {
  const value = raw.replace(/^(["'])(.*)\1$/s, "$2").trim();
  // Partly redacted already: anything left beside the markers is still secret
  // (an earlier rule took the key prefix of sk_live_…!x9, so "!x9" is left),
  // except escapes (\n), spaces and closing punctuation after it (a "." ending
  // a sentence, a "\" escaping a quote), which are not part of the value.
  if (value.includes("[REDACTED:")) {
    const rest = value.replace(/\[REDACTED:[a-z_]+\]|\\+(?:[^\\]|$)/g, "");
    // One backward walk over the closing run (a regex anchored at $ retried
    // from every position in a long run of it).
    let end = rest.length;
    while (end > 0 && CLOSING.has(rest[end - 1])) end -= 1;
    return /[^\s]/.test(rest.slice(0, end));
  }
  if (value.length < 6) return false;
  if (NOT_A_SECRET.has(value.toLowerCase()) || PLACEHOLDERS.has(value.toLowerCase())) return false;
  // References: $NAME, ${NAME}, $(command), %NAME%, {{ template }}.
  if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*$|[{(])|^%[A-Za-z_][A-Za-z0-9_]*%$|^\{\{|^<.*>$|^\[REDACTED:[a-z_]+\]$|^(\*+|x+|X+|\.+)$/.test(value)) return false;
  // Code: a comparison (password==x), a template placeholder ({token}), a
  // type (Option<String>), or a call whose quoted argument cut the value
  // short (token=request.args.get('t') leaves "request.args.get(").
  if (/^=|^\{[A-Za-z_][\w.]*\}$|^[A-Za-z_][\w:]*<.*>$|^[A-Za-z_$][\w$.]*\($/.test(value)) return false;
  // A whole value that is a call (getToken(), os.getenv("X")) is code.
  if (/^[A-Za-z_$][\w$.]*\(.*\)$/.test(value)) return false;
  if (/^(process\.env|os\.environ|env)\b/.test(value)) return false;
  // A dotted identifier chain (config.db.password) is code, not a value.
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false;
  if (/[,;]$/.test(value)) return false;
  return true;
}

// A ")" ends a value only with no "(" in it: otherwise it closes a subshell
// or call around the assignment and stays. Returns [value, the ")"s].
function peelClosers(value) {
  if (value.includes("(")) return [value, ""];
  let end = value.length;
  while (end > 0 && value[end - 1] === ")") end -= 1;
  return [value.slice(0, end), value.slice(end)];
}

// Replace the value, keeping any quotes around it.
function redactValue(raw) {
  const quote = /^["']/.test(raw) && raw.endsWith(raw[0]) && raw.length >= 2 ? raw[0] : "";
  return `${quote}[REDACTED:secret_value]${quote}`;
}

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
// A bare "bearer 1" is prose, not a token: the standalone form needs a
// token-shaped value. After an Authorization header, any value is a secret.
// The header's value stops at a quote or backslash (it sits inside quoted or
// escaped text) and is never a marker an earlier pass left.
const BEARER = /(authorization:\s*bearer\s+["']?)(?!\[REDACTED:)[^\s"'\\]+|\bbearer\s+([A-Za-z0-9._~+/=-]{16,})/gi;
// Headers whose value is a secret, anywhere in a line (curl -H '…', a JSON
// key, an HTTP dump): X-Api-Key, X-Auth-Token, Api-Key, Private-Token, any
// X-…-Key/-Token/-Secret/-Password. A quote or backtick may open the value
// (a JavaScript template literal); it stops at a space, quote, backtick,
// backslash, comma or semicolon.
const HEADER_SECRET =
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:x-[a-z0-9-]*?(?:key|token|secret|password)|[a-z0-9-]*?(?:api-?key|api-?token|api-?secret|auth-?token|access-?token|session-?token|private-?token|client-?secret))["']?[ \t]*:[ \t]*["'`]?)(?!\[REDACTED:[a-z_]+\](?![^\s"'`\\,;]))([^\s"'`\\,;]+)/gi;
// Authorization (or Proxy-Authorization) with any scheme but Bearer, which
// has its own rule above: the scheme word stays, the credential goes. Without
// a scheme the whole value goes.
const AUTHORIZATION =
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:proxy-)?authorization["']?[ \t]*:[ \t]*["'`]?(?:(?!bearer\b)[A-Za-z][A-Za-z0-9_-]*[ \t]+)?)(?!bearer\b|\[REDACTED:[a-z_]+\](?![^\s"'`\\,;]))([^\s"'`\\,;]+)/gi;
// Command-line flags whose value is a secret: --password=VALUE,
// --password VALUE, --token, --api-key, --db-password, --client-secret...
const SECRET_FLAG = new RegExp(
  `(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\\n)[+-]))(--(?:[a-z0-9]+-)*(?:password|passwd|passphrase|token|secret|api-?key|access-?key|secret-?key|auth-?token|client-?secret)(=|[ \\t]+))(?!-)(${ASSIGNED_VALUE})`,
  "gi",
);
// curl -u user:password (also --user, -U/--proxy-user): only the password.
// -u user:pass, -uuser:pass (attached, as curl accepts), --user=…, -U and
// --proxy-user likewise.
// By the quote that opens the value, before the user ('user:pw') or after
// the colon (user:'pw'): inside quotes the password runs to the closing quote
// (spaces, &, ; and brackets included); unquoted it stops at shell syntax
// (; | & < > ( ) and backticks).
const CURL_USERS = [
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:(?:-u|--user|-U|--proxy-user)(?:=|[ \t]+)|-[uU](?=[^\s=-]))(?:'[^\s:'@]*:))([^'\n]+)/g,
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:(?:-u|--user|-U|--proxy-user)(?:=|[ \t]+)|-[uU](?=[^\s=-]))(?:"[^\s:"@]*:))((?:[^"\\\n]|\\.)+)/g,
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:(?:-u|--user|-U|--proxy-user)(?:=|[ \t]+)|-[uU](?=[^\s=-]))[^\s:'"@]*:')([^'\n]+)/g,
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:(?:-u|--user|-U|--proxy-user)(?:=|[ \t]+)|-[uU](?=[^\s=-]))[^\s:'"@]*:")((?:[^"\\\n]|\\.)+)/g,
  /(?:(?<![A-Za-z0-9_-])|(?<=(?:^|\n)[+-]))((?:(?:-u|--user|-U|--proxy-user)(?:=|[ \t]+)|-[uU](?=[^\s=-]))[^\s:'"@]*:)((?:[^\s'";|&<>()`\\]|\\[^\s'"nrt\\]|\\\\(?![nrt"\\]))+)/g,
];
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

// Not inside a word; a diff's "+" or "-" at a line start counts as none.
function isWordStart(whole, i) {
  const before = whole[i - 1] ?? "";
  if (!/[A-Za-z0-9_-]/.test(before)) return true;
  return (before === "+" || before === "-") && (i === 1 || whole[i - 2] === "\n");
}

// Advances the curl state over whole[state.pos, end).
function scanCurl(state, whole, end) {
  for (let i = state.pos; i < end; i += 1) {
    const c = whole[i];
    if (c === "\\" && whole[i + 1] === "\n") {
      i += 1; // a continued line: the same command
    } else if (c === "\\" && state.quote !== "'") {
      i += 1; // an escaped character
    } else if (c === "\n") {
      state.active = false;
      state.quote = "";
    } else if (c === "c" && whole.startsWith("curl", i) && /[ \t]/.test(whole[i + 4] ?? "") && isWordStart(whole, i)) {
      // In any quote state: a tool call's {"command":"curl …"}, bash -c
      // 'curl …', or prose with an apostrophe earlier on the line.
      state.active = true;
    } else if (state.quote) {
      if (c === state.quote) state.quote = "";
    } else if (c === '"' || c === "'") {
      state.quote = c;
    } else if (c === "|" || c === ";" || c === "&") {
      state.active = false;
    }
  }
  state.pos = Math.max(state.pos, end);
}

function bump(counts, category) {
  counts[category] = (counts[category] ?? 0) + 1;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace secrets and the home directory in one string.
 *
 * Tool-call arguments reach the event text as JSON.stringify(args), and tool
 * output is often JSON or JSON lines: inside a JSON string a newline is the
 * two characters \n and a quote is \", so the env and YAML forms cannot see
 * a line start or a quote there. So each JSON string literal that holds an
 * escape is decoded, redacted as text of its own (recursively, for JSON
 * inside a string) and, only when that changed it, encoded again in place.
 * Everything outside the changed literals, numbers and spacing included,
 * keeps its exact bytes.
 * @param {string} text
 * @param {{ homeDir?: string, secrets?: string[] }} [options] `secrets`: literal
 *   values to redact as well as those added with addKnownSecrets.
 * @returns {{ text: string, counts: Record<string, number> }}
 */
export function redactText(text, { homeDir, secrets = [] } = {}) {
  if (typeof text !== "string") throw new TypeError("redactText expects a string");
  const counts = {};
  const literals = [...knownSecrets, ...secrets.filter((value) => typeof value === "string" && value.length >= 8)];
  const literal = redactLiterals(text, literals, counts);
  const result = redactAt(literal, homeDir, 0, literals);
  for (const [category, count] of Object.entries(result.counts)) counts[category] = (counts[category] ?? 0) + count;
  return { text: result.text, counts };
}

// Each literal secret, raw and as it reads inside a JSON string, becomes an
// api_key marker. Longest first, so a key that contains another goes whole.
function redactLiterals(text, secrets, counts) {
  if (secrets.length === 0) return text;
  const variants = [...new Set(secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const variant of variants) {
    const parts = out.split(variant);
    if (parts.length === 1) continue;
    counts.api_key = (counts.api_key ?? 0) + parts.length - 1;
    out = parts.join("[REDACTED:api_key]");
  }
  return out;
}

// Calls `replace` for each JSON string literal on one line ("…", escapes
// allowed) that holds a backslash, and returns the text with its answers.
// One pass: a literal that does not close before the end of its line (a JSON
// line cut mid-string) skips to the next line, so no character is scanned
// twice. A regex retried from every later quote was quadratic there.
function mapEscapedLiterals(text, replace) {
  let out = "";
  let copied = 0;
  let i = text.indexOf('"');
  while (i >= 0) {
    let j = i + 1;
    let escaped = false;
    let closed = false;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      if (c === 34) {
        closed = true;
        break;
      }
      if (c === 10) break;
      if (c === 92) {
        if (text.charCodeAt(j + 1) === 10 || j + 1 >= text.length) break;
        escaped = true;
        j += 2;
        continue;
      }
      j += 1;
    }
    if (!closed) {
      // Unclosed: nothing on the rest of this line is a literal we can pair.
      const next = text.indexOf("\n", j);
      if (next < 0) break;
      i = text.indexOf('"', next + 1);
      continue;
    }
    if (escaped) {
      const literal = text.slice(i, j + 1);
      const replacement = replace(literal);
      if (replacement !== literal) {
        out += text.slice(copied, i) + replacement;
        copied = j + 1;
      }
    }
    i = text.indexOf('"', j + 1);
  }
  return copied === 0 ? text : out + text.slice(copied);
}
// JSON inside strings deeper than this is left to the plain rules. Each level
// doubles the escaping, so real text never gets near it.
const MAX_JSON_DEPTH = 16;

function redactAt(text, homeDir, depth, literals) {
  const counts = {};
  let decoded = text;
  if (depth < MAX_JSON_DEPTH && text.includes("\\")) {
    // Without an escape a literal reads the same in the text itself, and the
    // plain rules below see it there.
    decoded = mapEscapedLiterals(text, (literal) => {
      let value;
      try {
        value = JSON.parse(literal);
      } catch {
        return literal;
      }
      // The known secrets again on the decoded string: JSON may write one
      // with \u escapes (subq\u002dkey), which the raw text never shows.
      const found = {};
      const inner = redactAt(redactLiterals(value, literals, found), homeDir, depth + 1, literals);
      if (inner.text === value) return literal;
      for (const [category, count] of [...Object.entries(found), ...Object.entries(inner.counts)]) counts[category] = (counts[category] ?? 0) + count;
      return JSON.stringify(inner.text);
    });
  }
  // The plain rules on the whole text: keys with their values ("password":
  // "…"), and everything outside the literals. Text already redacted inside
  // a literal is a marker, which no rule matches again.
  const outer = redactPlain(decoded, homeDir);
  for (const [category, count] of Object.entries(outer.counts)) counts[category] = (counts[category] ?? 0) + count;
  return { text: outer.text, counts };
}

function redactPlain(text, homeDir) {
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

  out = out.replace(SLACK_WEBHOOK, () => {
    bump(counts, "webhook");
    return "[REDACTED:webhook]";
  });

  out = out.replace(URL_PASSWORD, (match, prefix, password, at) => {
    if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*$|[{(])|^%[A-Za-z_][A-Za-z0-9_]*%$|^\{\{|^\*+$/.test(password) || PLACEHOLDERS.has(password.toLowerCase())) return match;
    if (password.includes("[REDACTED:") && !isSecretValue(password)) return match;
    // A port after a host, then a query or fragment: not a password. Only a
    // host-like name (example.com, localhost, 10.0.0.1) before the ":" has a
    // port; redis://:123#x@h and postgres://admin:123#x@db are passwords.
    const port = /^(\d+)[?#]/.exec(password);
    const user = prefix.slice(prefix.indexOf("://") + 3, -1);
    if (port && Number(port[1]) <= 65535 && /^(?:localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/i.test(user)) return match;
    bump(counts, "url_password");
    return `${prefix}[REDACTED:url_password]${at}`;
  });

  out = out.replace(ENV_ASSIGNMENT, (match, name, value) => {
    const [secret, tail] = peelClosers(value);
    if (!isSecretValue(secret)) return match;
    // A lower- or mixed-case name with a bare identifier (api_key=api_key,
    // connect(password=db_password)) is a keyword argument, not a secret.
    if (name !== name.toUpperCase() && /^[A-Za-z_]+$/.test(secret)) return match;
    bump(counts, "secret_value");
    return `${name}${redactValue(secret)}${tail}`;
  });
  out = out.replace(JSON_ASSIGNMENT, (match, prefix, value, suffix) => {
    // Check the value as JSON reads it ("p\"ss1234" is p"ss1234).
    let decoded = value;
    try {
      decoded = JSON.parse(`"${value}"`);
    } catch {
      // An invalid escape: check the raw text.
    }
    if (!isSecretValue(decoded)) return match;
    bump(counts, "secret_value");
    return `${prefix}[REDACTED:secret_value]${suffix}`;
  });
  out = out.replace(JSON_ESCAPED_ASSIGNMENT, (match, prefix, _slash, value, suffix) => {
    if (!isSecretValue(value)) return match;
    bump(counts, "secret_value");
    return `${prefix}[REDACTED:secret_value]${suffix}`;
  });
  out = out.replace(AWS_SECRET_LINE, (_match, prefix) => {
    bump(counts, "secret_value");
    return `${prefix}[REDACTED:secret_value]`;
  });
  out = out.replace(YAML_ASSIGNMENT, (match, prefix, value, trailing) => {
    if (!isSecretValue(value)) return match;
    // Unquoted, a bare word (`token: response`) is more often code than a
    // secret; a value with a digit or a symbol is kept as a secret.
    if (!/^["']/.test(value) && /^[A-Za-z_]+$/.test(value.trim())) return match;
    bump(counts, "secret_value");
    return `${prefix}${redactValue(value)}${trailing}`;
  });

  // Rules added last run last, so what the rules above produce is unchanged.
  // Each needs a "--", "-u"/"-U", or ":" in the text, checked first: a JSON
  // string's literals are redacted one by one, so most texts here are short.
  if (out.includes("--")) out = out.replace(SECRET_FLAG, (match, prefix, separator, raw) => {
    const [value, tail] = peelClosers(raw);
    if (!isSecretValue(value)) return match;
    // "--password VALUE" with a bare word is far more often prose or a usage
    // line (use the --token option) than a secret; with "=" or a digit or
    // symbol in the value it is kept as a secret.
    if (separator !== "=" && /^[A-Za-z_]+$/.test(value)) return match;
    bump(counts, "secret_value");
    return `${prefix}${redactValue(value)}${tail}`;
  });
  // Only inside a curl command: -u is a user or group (1000:1000, app:staff)
  // for many other tools. Matches arrive in order, so one forward scan, each
  // character read once, tracks whether the current command began with curl.
  // A command ends at a newline (not one escaped with "\") or at |, ; or &
  // outside quotes (curl "https://x/?a=1&b=2" -u … is still curl).
  for (const pattern of out.includes("curl") ? CURL_USERS : []) {
    const curl = { pos: 0, active: false, quote: "" };
    out = out.replace(pattern, (match, prefix, password, offset, whole) => {
      scanCurl(curl, whole, offset);
      if (!curl.active) return match;
      if (!isSecretValue(password)) return match;
      bump(counts, "secret_value");
      return `${prefix}[REDACTED:secret_value]`;
    });
  }
  const header = (match, prefix, raw) => {
    const [value, tail] = peelClosers(raw);
    if (!isSecretValue(value)) return match;
    bump(counts, "header");
    return `${prefix}[REDACTED:header]${tail}`;
  };
  if (out.includes(":")) out = out.replace(HEADER_SECRET, header);
  if (out.includes(":")) out = out.replace(AUTHORIZATION, header);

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
