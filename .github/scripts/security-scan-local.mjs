#!/usr/bin/env node
// The security scan run from a local checkout, outside GitHub Actions, with
// the security-scan workflow's skill, rules, limits and two passes, and no
// GitHub writes. It needs Node, git 2.41 or later, and the CLI the kit pins
// (Claude Code, or OpenCode on the opencode runner); gh only to read a pull
// request, the repository's variables or its default branch, and to post.
//
// Run it as the default branch's copy, written outside the checkout: a
// head can change the copy in the checkout, and any writer can change the
// copy on a branch they push and open a pull request against; either copy
// would run with your model key, files and gh login. From the checkout,
// with <owner/repo> the base repository, named in full (the one the pull
// request is opened against, not the head's fork), and <default> its
// default branch:
//
//   scan=$(mktemp -d)/security-scan-local.mjs &&
//     gh api --method GET "repos/<owner/repo>/contents/.github/scripts/security-scan-local.mjs" \
//       -f 'ref=<default>' --jq .content | base64 -d > "$scan" &&
//     test -s "$scan" &&
//     node "$scan" [--pr <n>] [--base <branch>] [--head <rev>]
//       [--repo <owner/name>] [--provider <p>] [--runner <r>] [--model <m>] [--effort <e>]
//       [--max-turns <n>] [--claude <path>] [--opencode <path>] [--allow-unpinned]
//       [--no-fetch] [--out <file>]
//   test -s "$scan" && node "$scan" post --result <file> [--dry-run]
//
// The launch runs none of the repository's git: until this command has
// checked it, that repository's configuration can name programs git runs
// and the place a fetch reads from. The branch goes in as a field (-f), which
// gh encodes, not in the URL, where a # or % in a branch name would change
// the request; in single quotes, a ' in it written '\''. The lines are
// chained so that node never runs an empty file, which would exit 0. The
// command must be on the default branch: without it there is no local
// scan, and nothing to stand in for the hosted one. A result whose base is
// not the default branch stands in for no hosted scan.
//
// It stops when it is not the default branch's copy; that check runs after
// the file has been read, so it cannot undo what a changed copy already
// did. The
// gh, base64, mktemp and node above are your shell's, found in the
// checkout before the command starts: a relative or in-repository PATH
// entry, a direnv .envrc or a path: version in mise or asdf runs the
// head's code then, and a base the pull request names could carry them
// as well. Launch it from a working tree with the default branch checked
// out, with --head <sha>, or at least check command -v gh base64 mktemp
// node first.
//
// The scan: the head (HEAD unless --head) against the base branch (the pull
// request's base with --pr, otherwise the default branch, unless --base),
// fetched from origin as the workflow fetches it. It prints the findings,
// writes the result file (--out, or one in the system's temporary
// directory) and exits 0 for no findings, 2 for findings and 3 for a scan
// that did not complete; any other status is a scan that did not complete
// too. `post` puts one comment with a result on its pull request, after the
// default branch's public-content check passes its text, and exits 0 when it posted
// and 3 when it did not. The kit's setup guide (docs/setup.md, "The local
// security scan") says when a result may stand in for the hosted scan.
// `post --dry-run` prints the comment and exits 0 without posting.
//
// The workflow's steps this follows are named where each part is. The
// workflow is not changed to share this code; tests in
// tests/security-scan-local.test.mjs run its steps and this command on the
// same fixtures and compare what the model is given and how its answers and
// errors are handled ("Write the model-error classifier" included).
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXIT = { CLEAN: 0, FINDINGS: 2, INCOMPLETE: 3 };
export const RESULT_KIND = "gh-agent-kit local security scan";
export const COMMENT_MARKER = "<!-- security-scan-local -->";
const SETTINGS_FILE = ".github/gh-agent-kit.yml";
const WORKFLOW_FILE = ".github/workflows/security-scan.yml";
const SELF = ".github/scripts/security-scan-local.mjs";

// A scan that did not complete, with the reason it prints.
export class Incomplete extends Error {}
const fail = (message) => {
  throw new Incomplete(message);
};

// Text for the terminal and the comment carries no C0 or C1 control
// character (an escape sequence in a file name or a model's answer could
// rewrite the terminal): printable keeps line breaks, oneLine does not.
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;
export const printable = (s) => String(s).replace(CONTROLS, " ");
export const oneLine = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");
const say = (line = "") => process.stdout.write(`${printable(line)}\n`);
const warn = (line) => process.stderr.write(`warning: ${printable(line)}\n`);
const sayError = (line) => process.stderr.write(`error: ${printable(line)}\n`);
// A child's stderr, or a log's text, written to the terminal cleaned.
const relay = (text) => process.stderr.write(printable(text));
// A child's stderr stream, decoded as UTF-8 across chunks and cleaned on
// its way to the terminal, with backpressure.
const STDERR_GRACE_MS = 2000;
const relayStream = (stream) => {
  stream.setEncoding("utf8");
  stream
    .pipe(
      new Transform({
        decodeStrings: false,
        transform(chunk, _encoding, callback) {
          callback(null, printable(chunk));
        },
      }),
    )
    .pipe(process.stderr, { end: false });
};

// What an interrupt (SIGINT, SIGTERM) stops and removes: the CLI processes
// running, and the scan's work directory and incomplete result.
const children = new Set();
const running = { work: null, abort: null, interrupted: null };

// ---------------------------------------------------------------------------
// Settings: the settings job's "Read the settings file and variables" and
// "Read the scan settings", with the same checks and messages.

// Every setting the kit reads, in any of its workflows.
export const KNOWN = [
  "KIT_REVIEW_MODE",
  "KIT_REVIEW_PROVIDER",
  "KIT_REVIEW_RUNNER",
  "KIT_REVIEW_MODEL",
  "KIT_REVIEW_EFFORT",
  "KIT_REVIEW_MAX_TURNS",
  "KIT_REVIEW_TIMEOUT_MINUTES",
  "KIT_REVIEW_MAX_FILES",
  "KIT_REVIEW_MAX_LINES",
  "KIT_REVIEW_SKILLS",
  "KIT_SECURITY_SCAN",
  "KIT_SECURITY_PROVIDER",
  "KIT_SECURITY_RUNNER",
  "KIT_SECURITY_MODEL",
  "KIT_SECURITY_EFFORT",
  "KIT_SECURITY_MAX_TURNS",
  "KIT_SECURITY_TIMEOUT_MINUTES",
  "KIT_SECURITY_MAX_FILES",
  "KIT_SECURITY_MAX_LINES",
  "KIT_ISSUE_TRIAGE",
  "KIT_TRIAGE_PROVIDER",
  "KIT_TRIAGE_RUNNER",
  "KIT_TRIAGE_MODEL",
  "KIT_TRIAGE_EFFORT",
  "KIT_TRIAGE_MAX_TURNS",
  "KIT_TRIAGE_TIMEOUT_MINUTES",
  "KIT_UPDATE_CHECK",
  "KIT_ISSUE_LINK_CHECK",
];
// The settings the scan reads (the settings job's SETTINGS).
export const SCAN_SETTINGS = [
  "KIT_SECURITY_SCAN",
  "KIT_SECURITY_PROVIDER",
  "KIT_SECURITY_RUNNER",
  "KIT_SECURITY_MODEL",
  "KIT_SECURITY_EFFORT",
  "KIT_SECURITY_MAX_TURNS",
  "KIT_SECURITY_TIMEOUT_MINUTES",
  "KIT_SECURITY_MAX_FILES",
  "KIT_SECURITY_MAX_LINES",
];
const LISTS = ["KIT_REVIEW_SKILLS"];
const SPACE = "[ \\t\\n\\r\\f\\v]";
const ITEM = "[A-Za-z0-9._,-]";
const shape = (name) =>
  LISTS.includes(name) ? "names joined by commas, with no spaces" : "one word or number";

// The file's settings: { value, at } by name, or Incomplete with the
// workflow's message. A line is never quoted: it could hold a secret.
export function parseSettingsFile(content) {
  const value = {};
  const at = {};
  const pair = new RegExp(
    `^${SPACE}+("(${ITEM}*)"|'(${ITEM}*)'|(${ITEM}+))(${SPACE}+#.*)?${SPACE}*$|^(${SPACE}+#.*)?${SPACE}*$`,
  );
  // As bash reads "$(...)" through a here-string: trailing newlines go,
  // and the rest is read a line at a time.
  const lines = content.replace(/\n+$/, "").split("\n");
  lines.forEach((raw, i) => {
    const n = i + 1;
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (new RegExp(`^${SPACE}*(#.*)?$`).test(l) || (l === "---" && Object.keys(at).length === 0))
      return;
    const m = l.match(/^([A-Z][A-Z0-9_]*):(.*)$/s);
    if (!m) fail(`${SETTINGS_FILE} line ${n} is not a NAME: value line`);
    const [, name, rest] = m;
    if (!KNOWN.includes(name)) {
      if (/KEY|TOKEN|SECRET|PASSWORD/.test(name))
        fail(
          `${SETTINGS_FILE} line ${n} names a secret; secrets go in the repository's Actions secrets, never in a committed file`,
        );
      if (name.startsWith("KIT_"))
        fail(
          `${SETTINGS_FILE} line ${n}: ${name} is not a setting the kit reads (the kit's setup guide lists them)`,
        );
      fail(`${SETTINGS_FILE} line ${n} is not a kit setting`);
    }
    if (at[name]) fail(`${SETTINGS_FILE} sets ${name} twice, on lines ${at[name]} and ${n}`);
    const p = rest.match(pair);
    if (!p) fail(`${SETTINGS_FILE} line ${n}: ${name} must be ${shape(name)}, quoted or not`);
    const v = (p[2] ?? "") + (p[3] ?? "") + (p[4] ?? "");
    if (v.includes(",") && !LISTS.includes(name))
      fail(`${SETTINGS_FILE} line ${n}: ${name} must be ${shape(name)}, quoted or not`);
    value[name] = v;
    at[name] = n;
  });
  return { value, at };
}

// Each scan setting: the variable when set, else the file's value, else
// unset, with where it came from, checked as the workflow checks it.
export function pickSettings(file, vars) {
  const out = {};
  for (const name of SCAN_SETTINGS) {
    let v = vars[name] ?? "";
    let from;
    if (v !== "") from = "the repository variable";
    else if (file.value[name]) {
      v = file.value[name];
      from = `${SETTINGS_FILE} line ${file.at[name]}`;
    } else from = "unset";
    if (!new RegExp(`^${ITEM}*$`).test(v) || (v.includes(",") && !LISTS.includes(name)))
      fail(`the setting ${name} must be ${shape(name)}, as the kit's setup guide lists (${from})`);
    const states = name === "KIT_SECURITY_SCAN" ? ["push", "open", "off"] : [];
    if (states.length && v !== "" && !states.includes(v))
      fail(`the setting ${name} must be ${states.join(", ")} or unset, not '${v}' (${from})`);
    out[name] = { value: v, from };
  }
  return out;
}

// "Read the scan settings": the values with their defaults, or Incomplete.
// raw maps each name to { value, from }.
export function checkScanSettings(raw) {
  const from = (name) => raw[name]?.from ?? "unset";
  const get = (name) => raw[name]?.value ?? "";
  const warnings = [];
  const s = {};
  const number = (name, def, max) => {
    const value = get(name) || String(def);
    if (!/^[1-9][0-9]*$/.test(value) || value.length > 6 || Number(value) > max)
      fail(
        `the setting ${name} must be a whole number from 1 to ${max}, not '${value}' (${from(name)})`,
      );
    return Number(value);
  };
  const effort = (name, def) => {
    const value = get(name) || def;
    if (value && !/^(low|medium|high|xhigh|max)$/.test(value))
      fail(
        `the setting ${name} must be low, medium, high, xhigh or max, not '${value}' (${from(name)})`,
      );
    return value;
  };
  const provider = get("KIT_SECURITY_PROVIDER");
  const runner = get("KIT_SECURITY_RUNNER");
  switch (runner) {
    case "":
      s.runner = provider === "opencode-go" ? "opencode" : "claude-code";
      break;
    case "claude-code":
      s.runner = "claude-code";
      if (provider === "opencode-go")
        warnings.push(
          `the setting KIT_SECURITY_RUNNER is claude-code on OpenCode Go, where Claude Code runs Go's models slower than OpenCode's CLI; the kit recommends leaving it unset (${from("KIT_SECURITY_RUNNER")})`,
        );
      break;
    case "opencode":
      if (provider !== "opencode-go")
        fail(
          `the setting KIT_SECURITY_RUNNER is opencode, which needs KIT_SECURITY_PROVIDER set to opencode-go, not '${provider || "unset"}' (${from("KIT_SECURITY_RUNNER")}; KIT_SECURITY_PROVIDER: ${from("KIT_SECURITY_PROVIDER")})`,
        );
      s.runner = "opencode";
      break;
    default:
      fail(
        `the setting KIT_SECURITY_RUNNER must be claude-code, opencode or unset, not '${runner}' (${from("KIT_SECURITY_RUNNER")})`,
      );
  }
  if (provider === "" || provider === "anthropic") {
    s.provider = "anthropic";
    s.model = get("KIT_SECURITY_MODEL") || "claude-opus-5-5";
    if (!/^claude-[a-z0-9.-]+$/.test(s.model))
      fail(
        `the setting KIT_SECURITY_MODEL must be a Claude model name such as claude-opus-5-5, not '${s.model}' (${from("KIT_SECURITY_MODEL")})`,
      );
    s.effort = effort("KIT_SECURITY_EFFORT", "xhigh");
  } else if (provider === "opencode-go") {
    s.provider = "opencode-go";
    s.model = get("KIT_SECURITY_MODEL") || "deepseek-v4.1-flash";
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(s.model))
      fail(
        `the setting KIT_SECURITY_MODEL must be an OpenCode Go model id such as deepseek-v4.1-flash, not '${s.model}' (${from("KIT_SECURITY_MODEL")})`,
      );
    if (s.model.endsWith("-contributor"))
      fail(
        `the setting KIT_SECURITY_MODEL names a Go Contributor model, which trains on prompts (opencode.ai/docs/go); choose another, not '${s.model}' (${from("KIT_SECURITY_MODEL")})`,
      );
    s.effort = effort("KIT_SECURITY_EFFORT", "");
  } else {
    fail(
      `the setting KIT_SECURITY_PROVIDER must be anthropic, opencode-go or unset, not '${provider}' (${from("KIT_SECURITY_PROVIDER")})`,
    );
  }
  s.maxTurns = number("KIT_SECURITY_MAX_TURNS", 80, 500);
  s.timeoutMinutes = number("KIT_SECURITY_TIMEOUT_MINUTES", 30, 360);
  s.maxFiles = number("KIT_SECURITY_MAX_FILES", 300, 300);
  s.maxLines = number("KIT_SECURITY_MAX_LINES", 20000, 20000);
  s.mode = get("KIT_SECURITY_SCAN");
  return { settings: s, warnings };
}

// ---------------------------------------------------------------------------
// The programs the command runs, and git and gh.

// Whether p is dir or under it.
function within(p, dir) {
  const r = path.relative(dir, p);
  // Outside means a parent component, "..", not a name that begins with
  // two dots ("..tools").
  return r === "" || (r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
}
// A path as the disk names it: symlinks resolved and, on a disk that folds
// case, each name in the case the disk keeps (realpathSync.native; plain
// realpathSync keeps the case it is given). For a path that is not there,
// its deepest existing directory so, and the rest as given. Paths are
// compared in this form, so that two spellings of one directory compare
// equal. The path is resolved by the disk as given, never by its string
// first: the system follows a link before a .. after it (lnk/.. is the
// link's target's parent), which path.resolve would cancel out.
function canon(p) {
  const raw = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
  const rest = [];
  for (let cur = raw; ;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...rest);
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(raw);
      rest.unshift(path.basename(cur));
      cur = up;
    }
  }
}
// Whether a path that is not there names a . or .. segment, whose meaning
// would depend on links not yet made.
const dotted = (p) => {
  if (!p.split(path.sep).some((s) => s === "." || s === "..")) return false;
  try {
    fs.realpathSync.native(p);
    return false;
  } catch {
    return true;
  }
};
// Directories no program may come from: the user's repository, whose
// files the head may have written, and the scan's working directory.
const untrusted = new Set();
export function distrust(dir) {
  untrusted.add(canon(dir));
  for (const k of Object.keys(found)) delete found[k];
}
const isUntrusted = (p) => {
  const c = canon(p);
  return [...untrusted].some((d) => within(c, d));
};

// Before any program runs: the directory the command runs in, the top of
// the checkout it is in (the nearest directory above it holding .git,
// found with fs alone) and, when that .git is a file (a linked worktree
// or a submodule), the checkout whose .git directory holds the gitdir it
// names: the main worktree (through its commondir) or the superproject.
// Checkouts further up are not distrusted: a home directory kept in git
// would otherwise rule out the user's own bin directory.
export function distrustCheckout(cwd) {
  distrust(cwd);
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const dotGit = path.join(d, ".git");
    const st = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (st) {
      distrust(d);
      if (st.isFile()) {
        const named = fs
          .readFileSync(dotGit, "utf8")
          .match(/^gitdir: (.+)$/m)?.[1]
          ?.trim();
        if (named) {
          const gitdir = path.resolve(d, named);
          let common = gitdir;
          try {
            common = path.resolve(
              gitdir,
              fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim(),
            );
          } catch {
            // a submodule's gitdir has no commondir
          }
          for (const g of [gitdir, common]) {
            const parts = canon(g).split(path.sep);
            const at = parts.lastIndexOf(".git");
            if (at > 0) distrust(parts.slice(0, at).join(path.sep) || path.sep);
          }
        }
      }
      return;
    }
    if (path.dirname(d) === d) return;
  }
}

// PATH for git and gh themselves (git runs ssh, credential helpers and the
// like from it): absolute entries outside the untrusted directories, and
// none that is not there and holds a . or .. segment.
const childPath = (value = process.env.PATH ?? "") =>
  value
    .split(path.delimiter)
    .filter((e) => e && path.isAbsolute(e) && !dotted(e) && !isUntrusted(e))
    .join(path.delimiter);

// A program on PATH, as an absolute real path: only absolute PATH entries,
// and neither an entry nor the file (after its symlinks) in an untrusted
// directory, so that a relative entry (bin), an entry inside the checkout
// (node_modules/.bin, a direnv bin) or a link into it cannot supply it.
// null when none is found.
export function which(name, value = process.env.PATH ?? "") {
  for (const dir of value.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir) || dotted(dir)) continue;
    if (isUntrusted(dir)) continue;
    try {
      // Joined as a string, so that the system resolves any .. after links,
      // as it does when it runs the program.
      const f = `${dir}${path.sep}${name}`;
      fs.accessSync(f, fs.constants.X_OK);
      const real = canon(f);
      if (fs.statSync(real).isFile() && !isUntrusted(real)) return real;
    } catch {
      // not here
    }
  }
  return null;
}
// A program by name, found once per set of untrusted directories; the
// name itself when none is found, so that spawning it fails as missing.
const found = {};
const tool = (name) => (found[name] ??= which(name) ?? `${name}-not-found-outside-the-repository`);

// The hooks the repository's configuration defines (hook.<name>.command
// and hook.<name>.event, which git runs from 2.54.0 on, as its release
// notes say, read 2026-12-08), by name, as readRepositoryConfig finds
// them; each is turned off for every git and gh the command runs after
// that.
const configHooks = new Set();

// The environment git and gh get: the user's, with PATH as childPath gives
// it, without the model's credentials (ANTHROPIC_*, OPENCODE_* and
// CLAUDE_CODE_*), which neither needs, and with the settings of GIT_SAFE
// and hook.<name>.enabled false for each hook the configuration defines,
// added after any configuration the user's environment passes
// (GIT_CONFIG_COUNT), so that the git gh runs gets them too, and a name
// holding any character goes through whole. The GitHub tokens stay: gh
// reads them, and a credential helper git runs for a fetch (gh's, for one)
// may too.
const MODEL_CREDENTIALS = /^(ANTHROPIC_|OPENCODE_|CLAUDE_CODE_)/;
const toolEnv = (env = process.env) => {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !MODEL_CREDENTIALS.test(k)));
  out.PATH = childPath(env.PATH ?? "");
  let n = /^[0-9]+$/.test(env.GIT_CONFIG_COUNT ?? "") ? Number(env.GIT_CONFIG_COUNT) : 0;
  for (const [key, value] of [
    ["core.hooksPath", os.devNull],
    ["core.fsmonitor", "false"],
    ...[...configHooks].map((name) => [`hook.${name}.enabled`, "false"]),
  ]) {
    out[`GIT_CONFIG_KEY_${n}`] = key;
    out[`GIT_CONFIG_VALUE_${n}`] = value;
    n += 1;
  }
  out.GIT_CONFIG_COUNT = String(n);
  return out;
};
// Settings every git the command runs gets, ahead of the repository's own:
// no hooks from a folder (core.hooksPath may name one in the working tree,
// which a head's checkout writes) and no file-system monitor (core.fsmonitor
// may name a program there too). Hooks the configuration defines are
// turned off through toolEnv.
const GIT_SAFE = ["-c", `core.hooksPath=${os.devNull}`, "-c", "core.fsmonitor=false"];

// git in dir; stdout as a string (or a Buffer with raw), Incomplete on a
// failure unless ok is given, which then gets null.
function git(dir, args, { env, raw = false, ok = false, input } = {}) {
  const r = spawnSync(tool("git"), [...GIT_SAFE, ...args], {
    cwd: dir,
    env: env ?? toolEnv(),
    input,
    maxBuffer: 1 << 30,
    encoding: raw ? "buffer" : "utf8",
  });
  if (r.error?.code === "ENOENT")
    fail("git is not on PATH outside this repository and the scan's working directory");
  if (r.status !== 0) {
    if (ok) return null;
    fail(
      `git ${args.join(" ")} failed: ${String(r.stderr ?? r.error)
        .trim()
        .slice(0, 300)}`,
    );
  }
  return raw ? r.stdout : r.stdout.replace(/\n$/, "");
}

// A repository of the command's own in work, whose object store is the
// user's (through objects/info/alternates) and whose git reads no
// configuration or attributes but the commits' own: no repository, user or
// system configuration (so no smudge filter, diff prefix or colour of the
// user's), an empty home and XDG_CONFIG_HOME, and core.attributesFile the
// null device (so no global attributes file, which GIT_CONFIG_GLOBAL alone
// leaves on). Every git operation that makes the checkout or the inputs
// runs here, as on a runner; the user's repository is only read as an
// object store, and fetched into. Returns run(args, options), git there.
export function scratchRepo(userRepo, work) {
  const home = path.join(work, "git-home");
  fs.mkdirSync(path.join(home, "config"), { recursive: true });
  const gitDir = path.join(work, "git");
  const objects = git(userRepo, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const format = git(userRepo, ["rev-parse", "--show-object-format"], { ok: true }) || "sha1";
  const env = {
    PATH: childPath(),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
  };
  git(work, ["init", "-q", "--bare", "--template=", `--object-format=${format}`, gitDir], { env });
  fs.mkdirSync(path.join(gitDir, "objects", "info"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "objects", "info", "alternates"), `${objects}\n`);
  return (args, { env: extra = {}, ...options } = {}) =>
    git(work, ["-c", `core.attributesFile=${os.devNull}`, ...args], {
      ...options,
      env: { ...env, GIT_DIR: gitDir, ...extra },
    });
}

// gh with these arguments: { status, stdout, stderr }; status null when gh
// is missing. Only reads, but for post's one comment.
function gh(args) {
  const r = spawnSync(tool("gh"), args, {
    env: toolEnv(),
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (r.error) return { status: null, stdout: "", stderr: String(r.error.message) };
  return r;
}

// owner/name from a GitHub remote URL, or null.
export function repoFromUrl(url) {
  const m = String(url).match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

// A repository's owner/name as GitHub allows it, never a path segment of
// its own (".", "..") or anything else that would change an API path.
export const isRepoName = (s) =>
  typeof s === "string" &&
  /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9_.-]+$/.test(s) &&
  !/\/\.\.?$/.test(s);

// The repository's owner type and default branch from the API, or null with
// the reason when gh cannot read them.
function readRepository(repo) {
  const r = gh(["api", "--method", "GET", `repos/${repo}`]);
  if (r.status !== 0) {
    warn(`gh could not read ${repo}: ${(r.stderr || "gh is not installed").trim().slice(0, 200)}`);
    return { info: null, why: "gh could not read the repository" };
  }
  try {
    const j = JSON.parse(r.stdout);
    return {
      info: { ownerType: j?.owner?.type ?? null, defaultBranch: j?.default_branch ?? null },
    };
  } catch {
    return { info: null, why: "gh's answer for the repository was not JSON" };
  }
}

// The repository's default branch and its commit, as GitHub has them now,
// or null with the reason. GraphQL takes the names as variables, so no
// branch name goes into a URL.
function readDefaultBranchTip(repo) {
  const [owner, name] = repo.split("/");
  const r = gh([
    "api",
    "graphql",
    "-f",
    "query=query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name target { oid } } } }",
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
  ]);
  if (r.status !== 0) {
    warn(`gh could not read ${repo}: ${(r.stderr || "gh is not installed").trim().slice(0, 200)}`);
    return { tip: null, why: "gh could not read the repository's default branch" };
  }
  try {
    const ref = JSON.parse(r.stdout)?.data?.repository?.defaultBranchRef;
    if (!isBranch(ref?.name) || !isCommit(ref?.target?.oid))
      return { tip: null, why: "gh did not name the default branch and its commit" };
    return { tip: { name: ref.name, oid: ref.target.oid } };
  } catch {
    return { tip: null, why: "gh's answer for the default branch was not JSON" };
  }
}

// The repository's variables the workflow's vars context would hold for
// these names (a repository variable wins over an organization one:
// docs.github.com, "Variables reference", read 2026-12-07), or null with
// the reason when they cannot be read. Only an organization's repository has
// organization variables: for a user's, GitHub answers that endpoint with
// HTTP 422 (seen on 2026-12-07), so it is not asked.
function readVariables(repo, ownerType) {
  if (!ownerType) return { vars: null, why: "the repository's owner could not be read with gh" };
  const vars = {};
  const scopes =
    ownerType === "Organization" ? ["organization-variables", "variables"] : ["variables"];
  for (const scope of scopes) {
    const r = gh([
      "api",
      "--method",
      "GET",
      "--paginate",
      `repos/${repo}/actions/${scope}?per_page=30`,
      "--jq",
      ".variables[] | [.name, .value] | @json",
    ]);
    if (r.status !== 0) {
      warn(
        `the repository's ${scope === "variables" ? "" : "organization "}variables could not be read: ${(r.stderr || "gh is not installed").trim().slice(0, 200)}`,
      );
      return {
        vars: null,
        why: `the repository's ${scope === "variables" ? "" : "organization "}variables could not be read with gh`,
      };
    }
    for (const line of r.stdout.split("\n").filter(Boolean)) {
      const [name, value] = JSON.parse(line);
      if (SCAN_SETTINGS.includes(name)) vars[name] = value;
    }
  }
  return { vars, why: "" };
}

// ---------------------------------------------------------------------------
// The CLI pins: the base's security-scan.yml "Install Claude Code" and
// "Install OpenCode" steps, whose SHA-256 is the linux-x64 build's.

export function readPins(workflowText) {
  const pin = (name) => {
    const at = workflowText.indexOf(`- name: ${name}\n`);
    if (at === -1) return null;
    const step = workflowText.slice(at, workflowText.indexOf("run: |", at));
    const version = step.match(/^\s+VERSION: (\S+)$/m)?.[1];
    const sha256 = step.match(/^\s+SHA256: ([0-9a-f]{64})$/m)?.[1];
    return version ? { version, checksums: sha256 ? { "linux-x64": sha256 } : {} } : null;
  };
  return { "claude-code": pin("Install Claude Code"), opencode: pin("Install OpenCode") };
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// The CLI checked against the pin: { version, checksum, ineligible[] }, or
// Incomplete when it differs and allowUnpinned is not given.
export function checkCli({ runner, cli, pin, platform, versionText, allowUnpinned }) {
  const name = runner === "opencode" ? "OpenCode" : "Claude Code";
  const version = String(versionText).match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  const problems = [];
  let checksum;
  if (!pin) {
    problems.push(`the base's ${WORKFLOW_FILE} pins no ${name} version`);
    checksum = "no pin";
  } else {
    if (version !== pin.version)
      problems.push(
        `${name} is ${version ?? "of an unknown version"}, not ${pin.version}, the version the kit pins`,
      );
    const want = pin.checksums[platform];
    if (!want) checksum = `none held for ${platform}`;
    else {
      const got = sha256(fs.readFileSync(fs.realpathSync(cli)));
      if (got === want) checksum = `matches the kit's ${platform} pin`;
      else {
        checksum = `differs from the kit's ${platform} pin`;
        problems.push(`the ${name} build's SHA-256 differs from the kit's ${platform} pin`);
      }
    }
  }
  if (problems.length && !allowUnpinned)
    fail(
      `${problems.join("; ")}; install the pinned build, or pass --allow-unpinned to scan anyway (the result then cannot stand in for the hosted scan)`,
    );
  return { version, pinned: pin?.version ?? null, checksum, ineligible: problems };
}

// ---------------------------------------------------------------------------
// The checkout the model reads: the steps "Remove executable Claude
// configuration from the checkout", "Use the base branch's scan rules",
// "Remove the checkout's symlinks" and "Remove the checkout's OpenCode
// configuration", on a copy of the head written from a temporary index,
// with no .git: nothing in it leads back to the user's repository.
//
// Each name is removed in two layers. The first asks the disk: every path
// the workflow removes, and AGENTS.md, CLAUDE.md, CLAUDE.local.md and
// .claude in every directory, removed by that exact path, so whatever the
// disk folds to it goes too (a Mac's disk folds case, and more: "ſ" to "s",
// "ﬆ" to "st", NFC and NFD forms). The second compares names, for a disk
// that does not fold, with fold() below. A check after both
// (checkProtected) holds the result to what the docs promise. What only
// the name layer, or a fold the workflow's exact names lack, removes is
// listed in the result (case_variants_removed); the change is still in the
// diff. Nested .claude directories go too, which the workflow leaves; they
// are listed apart (nested_claude_removed).

const lsTree = (run, rev, paths = []) =>
  run(["ls-tree", "-r", "-z", "--full-tree", rev, "--", ...paths], { raw: true })
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((e) => {
      const tab = e.indexOf("\t");
      const [mode, type, oid] = e.slice(0, tab).split(" ");
      return { mode, type, oid, path: e.slice(tab + 1) };
    });

// The name fold: canonical decomposition, then lower, upper and lower case
// (Unicode's full case mappings, which take "ß" and "ẞ" to "ss", "ſ" to
// "s" and "ﬆ" to "st"), decomposed again. Checked against APFS on
// 2026-12-07 (macOS 27.2): every code point from U+0080 to U+2FFFF that
// APFS matches to an ASCII letter, digit, ".", "-", "_" or pair of letters,
// this matches too, and NFC and NFD forms match; fullwidth letters
// ("ＣＬＡＵＤＥ.md") match on neither. toLowerCase alone misses "ſ", "ﬆ"
// and "ß"; NFD then upper then lower case misses "ẞ" (U+1E9E), which APFS
// folds to "ss"; NFKC would match the fullwidth names, which APFS keeps
// apart.
export const fold = (s) =>
  s.normalize("NFD").toLowerCase().toUpperCase().toLowerCase().normalize("NFD");

const TOP_LEVEL = [
  ".claude",
  ".mcp.json",
  ".claude.json",
  "CLAUDE.local.md",
  ".gitmodules",
  ".ripgreprc",
  ".husky",
];
const OPENCODE = [".opencode", "opencode.json", "opencode.jsonc"];
// The names removed in every directory, but an AGENTS.md the base owns.
const EVERY_DIR = ["AGENTS.md", "CLAUDE.md", "CLAUDE.local.md", ".claude"];
const INSTRUCTIONS = ".github/security-review-instructions.md";
const SKILLS = [
  ".agents/skills/github-security-scan/SKILL.md",
  ".agents/skills/review-guidelines/SKILL.md",
];
const named = (names, name) => names.some((n) => fold(n) === fold(name));

// The base's rule files: the instructions file and the two skills where the
// base has them, and every AGENTS.md it has (by name, as the workflow's
// grep), each with its blob.
function baseRules(run, base) {
  const entries = new Map(lsTree(run, base).map((e) => [e.path, e]));
  // git cat-file -e finds no object for a submodule.
  const blob = (f) => entries.get(f)?.type === "blob";
  const rules = [
    INSTRUCTIONS,
    ...SKILLS,
    ...[...entries.keys()].filter((p) => /(^|\/)AGENTS\.md$/.test(p)),
  ].filter(blob);
  return { entries, rules, blob };
}

// Every directory of the checkout, as the disk names it, not through a
// symlink.
function directories(dir) {
  const out = [""];
  for (let i = 0; i < out.length; i++)
    for (const e of fs.readdirSync(path.join(dir, out[i]), { withFileTypes: true }))
      if (e.isDirectory() && !e.isSymbolicLink()) out.push(out[i] ? `${out[i]}/${e.name}` : e.name);
  return out;
}

// A path under dir removed through the disk, with every parent that is not
// a directory (a symlink or a file the head put there) removed first, so
// nothing outside the checkout is reached through one.
function rmUnder(dir, f) {
  const parts = f.split("/");
  for (let i = 1; i < parts.length; i++) {
    const d = path.join(dir, ...parts.slice(0, i));
    const st = fs.lstatSync(d, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory()) {
      fs.rmSync(d, { force: true });
      return;
    }
  }
  if (!fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })) return;
  fs.rmSync(path.join(dir, f), { recursive: true, force: true });
}

// The disk layer: each fixed top-level name, each of paths (the rule files
// the base owns, and the instructions file when it does not), and
// AGENTS.md, CLAUDE.md, CLAUDE.local.md and .claude in every directory,
// removed by exact path, so that whatever the disk folds to one of them
// goes, whatever its name.
export function removeByPath(dir, paths) {
  for (const f of [...TOP_LEVEL, ...OPENCODE, ...paths]) rmUnder(dir, f);
  for (const d of directories(dir)) for (const n of EVERY_DIR) rmUnder(dir, d ? `${d}/${n}` : n);
}

export function prepareCheckout({ run, head, base, dir, work }) {
  const env = { GIT_INDEX_FILE: path.join(work, "index"), GIT_WORK_TREE: dir };
  fs.mkdirSync(dir, { recursive: true });
  run(["read-tree", head], { env });
  run(["checkout-index", "-a", "-f", `--prefix=${dir}${path.sep}`], { env });
  fs.rmSync(path.join(work, "index"), { force: true });
  const removed = [];
  const nested = [];
  // What the workflow's exact names would not remove, by kind: a .claude
  // directory below the top level (which the workflow keeps, in any case),
  // or a case or Unicode variant of a name it removes.
  const record = (p) => {
    const parts = p.split("/");
    const list = parts.length > 1 && fold(parts.at(-1)) === fold(".claude") ? nested : removed;
    if (!list.includes(p)) list.push(p);
  };
  const rm = (f) => rmUnder(dir, f);
  const headTree = lsTree(run, head);
  const { entries, rules, blob } = baseRules(run, base);
  const owned = new Set(rules.map(fold));
  if (!blob(INSTRUCTIONS)) owned.add(fold(INSTRUCTIONS));
  // The name layer, from the head's tree (which names the same on any
  // disk): the fixed top-level names, the per-directory names and every
  // path the base's rules own. Listed when the workflow's exact names would
  // not remove it.
  const exactly = (p) => {
    const parts = p.split("/");
    const last = parts.at(-1);
    return (
      (parts.length === 1 && (TOP_LEVEL.includes(last) || OPENCODE.includes(last))) ||
      ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"].includes(last) ||
      rules.includes(p) ||
      p === INSTRUCTIONS
    );
  };
  for (const e of headTree) {
    const parts = e.path.split("/");
    let hit = null;
    if (named([...TOP_LEVEL, ...OPENCODE], parts[0])) hit = parts[0];
    else {
      const at = parts.findIndex((n) => named(EVERY_DIR, n));
      if (at !== -1) hit = parts.slice(0, at + 1).join("/");
      else if (owned.has(fold(e.path))) hit = e.path;
    }
    if (hit === null) continue;
    if (!exactly(hit)) record(hit);
    rm(hit);
  }
  removeByPath(dir, blob(INSTRUCTIONS) ? rules : [...rules, INSTRUCTIONS]);
  // The name layer again, on the disk as it now is, for whatever the tree's
  // names reach only through the disk's own names.
  for (const d of directories(dir))
    for (const n of fs.readdirSync(path.join(dir, d))) {
      const p = d ? `${d}/${n}` : n;
      if (
        named(EVERY_DIR, n) ||
        (!d && named([...TOP_LEVEL, ...OPENCODE], n)) ||
        owned.has(fold(p))
      ) {
        record(p);
        rm(p);
      }
    }
  // The base's copies.
  for (const f of rules) {
    const entry = entries.get(f);
    rm(f);
    // A symlink would go with the next step.
    if (entry.mode === "120000") continue;
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), run(["cat-file", "blob", entry.oid], { raw: true }), {
      mode: entry.mode === "100755" ? 0o755 : 0o644,
    });
  }
  // Every symlink.
  const links = [];
  for (const d of directories(dir))
    for (const e of fs.readdirSync(path.join(dir, d), { withFileTypes: true }))
      if (e.isSymbolicLink()) links.push(d ? `${d}/${e.name}` : e.name);
  for (const p of links) {
    fs.rmSync(path.join(dir, p), { force: true });
    say(`removed a symlink: ${oneLine(p)}`);
  }
  for (const p of removed)
    say(`removed, as a case or Unicode variant of a name the scan removes: ${oneLine(p)}`);
  for (const p of nested)
    say(
      `removed a .claude directory below the top level, which the hosted scan keeps: ${oneLine(p)}`,
    );
  checkProtected({ run, base, dir });
  return { caseVariantsRemoved: removed, nestedClaudeRemoved: nested };
}

// The checkout's invariant, checked after it is prepared and before any CLI
// starts: at each protected path, what the disk returns is the base's file,
// byte for byte, where the base owns that path, and nothing otherwise. The
// protected paths: the fixed top-level names, the instructions file, the
// skills the base has, and AGENTS.md, CLAUDE.md, CLAUDE.local.md and
// .claude in every directory, by exact path and by fold(). A violation
// stops the scan.
export function checkProtected({ run, base, dir }) {
  const { entries, rules, blob } = baseRules(run, base);
  const content = (f) => run(["cat-file", "blob", entries.get(f).oid], { raw: true });
  const allowed = new Map();
  for (const f of rules) {
    if (entries.get(f).mode === "120000") continue;
    const st = fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false });
    if (!st?.isFile() || !fs.readFileSync(path.join(dir, f)).equals(content(f)))
      fail(`the prepared checkout's ${oneLine(f)} is not the base's copy, so the scan stops`);
    allowed.set(`${st.dev}:${st.ino}`, f);
  }
  // Nothing there, a base copy, or a directory (such as a .claude holding
  // the base's .claude/AGENTS.md) that holds base copies alone.
  const ok = (p) => {
    const st = fs.lstatSync(path.join(dir, p), { throwIfNoEntry: false });
    if (!st || allowed.has(`${st.dev}:${st.ino}`)) return true;
    if (!st.isDirectory()) return false;
    const inside = fs.readdirSync(path.join(dir, p));
    return inside.length > 0 && inside.every((n) => ok(`${p}/${n}`));
  };
  const bad = (p) => fail(`the prepared checkout still holds ${oneLine(p)}, so the scan stops`);
  for (const f of [...TOP_LEVEL, ...OPENCODE]) if (!ok(f)) bad(f);
  if (!blob(INSTRUCTIONS) && !ok(INSTRUCTIONS)) bad(INSTRUCTIONS);
  const owned = new Set(rules.map(fold));
  if (!blob(INSTRUCTIONS)) owned.add(fold(INSTRUCTIONS));
  for (const d of directories(dir)) {
    for (const n of EVERY_DIR) if (!ok(d ? `${d}/${n}` : n)) bad(d ? `${d}/${n}` : n);
    for (const n of fs.readdirSync(path.join(dir, d))) {
      const p = d ? `${d}/${n}` : n;
      const protectedName =
        named(EVERY_DIR, n) || (!d && named([...TOP_LEVEL, ...OPENCODE], n)) || owned.has(fold(p));
      if (protectedName && !ok(p)) bad(p);
    }
  }
}

// Before the model runs, and again after each CLI run: no directory above
// the checkout may hold what Claude Code loads from the directories above
// its working directory, for that would reach the model and not the hosted
// scan's. Claude Code's memory docs (code.claude.com/docs/en/memory, read
// 2026-12-07) name CLAUDE.md and CLAUDE.local.md "from your current working
// directory and every directory above it", and AGENTS.md and
// .claude/AGENTS.md "in your working directory and the directories above
// it"; a .claude directory holds the rest (.claude/CLAUDE.md, rules). Each
// name is asked of the disk by its exact path and compared by fold().
// Returns the paths found.
const ABOVE = ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md"];
export function instructionsAbove(dir) {
  const found = new Set();
  const chains = [path.resolve(dir)];
  try {
    chains.push(fs.realpathSync(dir));
  } catch {
    // the logical chain only
  }
  const isDir = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  for (const start of chains) {
    for (let d = start; ; d = path.dirname(d)) {
      for (const n of ABOVE)
        if (fs.lstatSync(path.join(d, n), { throwIfNoEntry: false })) found.add(path.join(d, n));
      if (isDir(path.join(d, ".claude"))) found.add(path.join(d, ".claude"));
      let names = [];
      try {
        names = fs.readdirSync(d);
      } catch {
        // not listable: the exact paths above
      }
      for (const n of names) {
        const p = path.join(d, n);
        if (named(ABOVE, n)) found.add(p);
        else if (named([".claude"], n) && isDir(p)) found.add(p);
      }
      if (path.dirname(d) === d) break;
    }
  }
  return [...found];
}

// Claude Code's managed configuration, which an empty home and
// CLAUDE_CONFIG_DIR do not move: managed-settings.json, a
// managed-settings.d directory and managed-mcp.json in
// "/Library/Application Support/ClaudeCode/" on macOS and
// "/etc/claude-code/" on Linux (code.claude.com/docs/en/managed-settings,
// "File-based", read 2026-12-07), and the managed CLAUDE.md in the same
// directory (code.claude.com/docs/en/memory, read 2026-12-07). A runner has
// none. SECURITY_SCAN_MANAGED_DIRS adds directories to look in (for tests);
// it cannot take one away.
const MANAGED_DIRS = {
  darwin: ["/Library/Application Support/ClaudeCode"],
  linux: ["/etc/claude-code"],
};
const MANAGED_FILES = [
  "managed-settings.json",
  "managed-settings.d",
  "managed-mcp.json",
  "CLAUDE.md",
];
export function managedConfig(platform = process.platform, extra = "") {
  const dirs = [...(MANAGED_DIRS[platform] ?? []), ...extra.split(path.delimiter).filter(Boolean)];
  const found = [];
  for (const d of dirs)
    for (const f of MANAGED_FILES)
      if (fs.lstatSync(path.join(d, f), { throwIfNoEntry: false })) found.push(path.join(d, f));
  return found;
}

// ---------------------------------------------------------------------------
// The scan's inputs, schemas and Claude Code settings: "Write the scan's
// inputs and the model's settings".

export const SCAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["files_reviewed", "findings"],
  properties: {
    files_reviewed: { type: "integer", minimum: 0 },
    findings: {
      type: "array",
      maxItems: 50,
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "file",
          "line",
          "severity",
          "category",
          "description",
          "exploit_scenario",
          "recommendation",
          "confidence",
        ],
        properties: {
          file: { type: "string" },
          line: { type: "integer", minimum: 1 },
          severity: { type: "string", enum: ["HIGH", "MEDIUM", "LOW"] },
          category: { type: "string" },
          description: { type: "string" },
          exploit_scenario: { type: "string" },
          recommendation: { type: "string" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
      },
    },
  },
};
export const VERIFY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "keep", "confidence", "reason"],
        properties: {
          id: { type: "string" },
          keep: { type: "boolean" },
          confidence: { type: "integer", minimum: 1, maximum: 10 },
          reason: { type: "string" },
        },
      },
    },
  },
};
export const ALLOWED = "Read,Grep,Glob";
const DENIED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Agent",
  "Task",
  "Workflow",
  "Skill",
  "SendMessage",
  "TaskStop",
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "RemoteTrigger",
  "EnterWorktree",
  "ExitWorktree",
  "Monitor",
  "PushNotification",
  "Artifact",
  "SendUserFile",
  "ShareOnboardingGuide",
];
export const denied = (checkout) => [
  ...DENIED_TOOLS,
  "Read(//proc/**)",
  "Read(//dev/**)",
  `Read(//${checkout.replace(/^\//, "")}/.git/**)`,
];
export const claudeSettings = (checkout) => ({
  permissions: { blockReadsOutsideWorkingDirectories: true, deny: denied(checkout) },
  env: { GH_TOKEN: "", GITHUB_TOKEN: "" },
});

// diff.patch and files.txt, with the base's .gitattributes, in the
// command's own repository (run, from scratchRepo).
export function writeInputs({ run, base, head, input }) {
  fs.mkdirSync(input, { recursive: true });
  const diff = (extra) =>
    run(
      [
        "-c",
        "core.quotePath=false",
        `--attr-source=${base}`,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        ...extra,
        `${base}...${head}`,
      ],
      { raw: true },
    );
  const patch = diff([]);
  fs.writeFileSync(path.join(input, "diff.patch"), patch);
  fs.writeFileSync(path.join(input, "files.txt"), diff(["--numstat", "--no-renames"]));
  return sha256(patch);
}

// "Refuse pull requests beyond the scan's limits": the checkout's diff,
// and with a pull request its own counts.
export function checkLimits({ run, base, head, maxFiles, maxLines, pr }) {
  if (pr) {
    const lines = pr.additions + pr.deletions;
    if (pr.changedFiles > maxFiles || lines > maxLines)
      fail(
        `${pr.changedFiles} files and ${lines} changed lines exceed what this repository scans (${maxFiles} files, ${maxLines} lines; GitHub's diff stops at 300 and 20,000); split the pull request`,
      );
  }
  // With the base's .gitattributes, as the workflow counts and as
  // writeInputs writes the scanner's diff: a file the base marks -diff
  // counts no lines, as it passes unread.
  const diff = (extra, options) =>
    run([`--attr-source=${base}`, "diff", "-M", "-z", ...extra, `${base}...${head}`], options);
  const names = diff(["--name-only"], { raw: true });
  const count = [...names].filter((b) => b === 0).length;
  const numstat = diff(["--numstat"])
    .split("\0")
    .map((l) => l.split("\t"));
  let lines = 0;
  for (const f of numstat)
    if (f.length >= 2 && /^[0-9]+$/.test(f[0])) lines += Number(f[0]) + Number(f[1]);
  if (count > maxFiles || lines > maxLines)
    fail(
      `the checkout's diff against the base has ${count} files and ${lines} changed lines, beyond what this repository scans (${maxFiles} files, ${maxLines} lines); split the pull request`,
    );
  if (pr && count < pr.changedFiles)
    fail(
      `the checkout shows ${count} changed files but the pull request reports ${pr.changedFiles}; the scan would be incomplete`,
    );
  return { count, lines };
}

// What the scan did not cover, as "Summarise the scan's findings" works it
// out: files with no text diff, and how many have one.
export function coverage({ run, base, head }) {
  const out = run([
    "--attr-source=" + base,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--numstat",
    "--no-renames",
    "-z",
    `${base}...${head}`,
  ]);
  const unread = [];
  let text = 0;
  for (const e of out.split("\0").filter(Boolean)) {
    if (e.startsWith("-\t-\t")) unread.push(oneLine(e.slice(4)).replace(/`/g, " ").slice(0, 200));
    else text++;
  }
  return { not_inspected: unread, text_files: text };
}

// ---------------------------------------------------------------------------
// The model's environment: a new home and configuration of its own (empty
// but for OpenCode's seed, which skips its plugin install: see
// seedOpencodeHome), no GitHub token, nothing else of the user's but PATH,
// and of PATH only its absolute directories outside the work directory
// (which holds the checkout) and the user's repository: a relative entry
// would resolve in the checkout the head wrote, and one in the repository
// holds files the head may have written.

// Entries are compared as the disk names them (canon), so a link to a
// directory, or another case of its name on a disk that folds case, is the
// directory. A directory outside both that holds links to files inside
// them stays: the filter goes by directory, not by file.
export function modelPath(work, value = process.env.PATH ?? "") {
  const w = canon(work);
  return childPath(value)
    .split(path.delimiter)
    .filter((e) => e && !within(canon(e), w))
    .join(path.delimiter);
}

export function modelEnv(work, extra = {}) {
  const home = path.join(work, "home");
  for (const d of ["", "config", "data", "cache", "state", "tmp"])
    fs.mkdirSync(path.join(home, d), { recursive: true });
  return {
    PATH: modelPath(work),
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    XDG_STATE_HOME: path.join(home, "state"),
    TMPDIR: path.join(home, "tmp"),
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    ...extra,
  };
}

// The seed the workflow's OpenCode steps write into the home, before the
// CLI first loads its configuration there (the model listing). It exists
// only to skip OpenCode's install of @opencode-ai/plugin (unused here),
// which blocks its server for a minute or more (#153): 1.19.3 skips it
// when the configuration folder has a node_modules and a lock whose root
// names the package, by name only, so the version does not matter
// (packages/core/src/npm.ts, read 2026-12-07).
export const OPENCODE_LOCK = '{"packages":{"":{"dependencies":{"@opencode-ai/plugin":"*"}}}}\n';
export function seedOpencodeHome(env) {
  const dir = path.join(env.XDG_CONFIG_HOME, "opencode");
  fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package-lock.json"), OPENCODE_LOCK);
  return env;
}

const prompt = ({ repo, pr, input, verify, candidates, opencode }) =>
  verify
    ? `Read .agents/skills/github-security-scan/SKILL.md and follow it. This is the verification of the scan of ${repo} pull request ${pr}. The input directory is ${input}: candidates.json holds the ${candidates} candidate findings, files.txt lists the changed files and diff.patch is the diff.${opencode ? " The verification runs in OpenCode's CLI." : ""}`
    : `Read .agents/skills/github-security-scan/SKILL.md and follow it. This is the scan of ${repo} pull request ${pr}. The input directory is ${input}: files.txt lists the changed files and diff.patch is the diff.${opencode ? " The scan runs in OpenCode's CLI." : ""}`;
export { prompt as scanPrompt };

// The result object of a CLI run (a stream's last result).
const lastResult = (value) =>
  Array.isArray(value) ? (value.filter((e) => e?.type === "result").at(-1) ?? null) : value;

function printSummary(result, costLabel, reasoning = false) {
  const u = result?.usage ?? {};
  const tokens = `input ${u.input_tokens ?? null}, cache read ${u.cache_read_input_tokens ?? null}, cache write ${u.cache_creation_input_tokens ?? null}, output ${u.output_tokens ?? null}${reasoning ? `, reasoning ${u.reasoning_tokens ?? null}` : ""}`;
  say(`subtype: ${result?.subtype ?? null}`);
  say(`is_error: ${result?.is_error ?? null}`);
  say(`turns: ${result?.num_turns ?? null}`);
  say(`${costLabel}: ${result?.total_cost_usd ?? null}`);
  say(`tokens: ${tokens}`);
  say(`errors: ${oneLine((Array.isArray(result?.errors) ? result.errors : []).join("; "))}`);
  say(`result: ${oneLine(String(result?.result ?? "").slice(0, 2000))}`);
}

// ---------------------------------------------------------------------------
// "Write the model-error classifier": its jq program and shell functions,
// read the way jq 1.7 reads them. Only the class names leave these: never
// the provider's or the model's text. Tests run both on the same errors.

// The classifier's patterns, as the workflow writes them in jq. Oniguruma,
// jq's regular expressions, takes \b by its Unicode word characters and .
// for any character but a newline; JavaScript's \b and . do neither, so each
// is rewritten. Its word characters are Alphabetic, marks, decimal digits
// and connector punctuation, and ² ³ ¹ ¼ ½ ¾: not the other numbers (⁴,
// ①), and the Alphabetic symbols (Ⓐ) included. Measured on every code
// point through jq 1.7.1's match("\\w") on macOS and on Ubuntu 24.04
// (libonig5 6.9.9), 2026-12-07; the two differ from this class only in
// characters Unicode added after 15.0, which Node knows and Oniguruma 6.9.9
// does not.
export const MODEL_ERROR_PATTERNS = {
  allowance:
    "(?<!not your )usage.?limit|spend.?limit reached|hit your .{0,40}spend limit|insufficient.?(quota|credit|balance|funds)|credit balance|out of (credits?|allowance)|(credits?|allowance) (is |are |has been |have been )?(exhausted|used up|depleted)",
  capacity: "ttft_admission_refused|at capacity",
  apiKey: "api error:? 40[123]\\b",
  apiTimeout: "api error:? 408\\b",
  apiOther: "api error:? 4(?!29)[0-9][0-9]\\b",
  rate: "\\b429\\b|rate.?limit|too many requests|limiting requests",
  key: "\\b40[123]\\b|api.?key|invalid authentication|credential|unauthori[sz]ed|forbidden|not logged in|login expired|credit balance|insufficient.?(credit|balance|quota|funds)|quota|billing|payment required",
  overload:
    "\\b5[0-9][0-9]\\b|overload|high load|inference service|server error|internal error|bad gateway|service unavailable|gateway time|econnreset|econnrefused|etimedout|epipe|socket hang up|connection (reset|refused|closed|dropped|error|lost)|unable to connect|reach the api|fetch failed|network error|timed out|timeout|stream error",
  turns: "max(imum)?.?turns|turn limit",
};
const ONIG_WORD = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\u00b2\\u00b3\\u00b9\\u00bc-\\u00be]";
export const onigRegExp = (pattern) =>
  new RegExp(
    pattern
      .replaceAll("\\b", `(?:(?<=${ONIG_WORD})(?!${ONIG_WORD})|(?<!${ONIG_WORD})(?=${ONIG_WORD}))`)
      .replace(/(?<!\\)\./g, "[^\\n]"),
    "u",
  );
const ERROR_RE = Object.fromEntries(
  Object.entries(MODEL_ERROR_PATTERNS).map(([k, p]) => [k, onigRegExp(p)]),
);
const OVERLOAD = "provider overload or server error";
const TRANSPORT = [
  "ECONNRESET",
  "ZlibError",
  "ProviderHeaderTimeoutError",
  "ProviderResponseStreamError",
];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : null);

// model_error_class: the class of an error, OpenCode's error object or
// Claude Code's result (any other value is {}). A data or metadata field
// that is not an object reads as absent, as the workflows' jq normalizes it,
// so an APIError with a non-object metadata falls through to the text checks.
export function modelErrorClass(value) {
  const e = isObject(value) ? value : {};
  const d = isObject(own(e, "data")) ? own(e, "data") : {};
  const meta = own(d, "metadata");
  const metaCode = isObject(meta) ? own(meta, "code") : null;
  const errors = own(e, "errors");
  const text = [
    own(d, "message"),
    own(d, "responseBody"),
    metaCode,
    own(e, "message"),
    ...(Array.isArray(errors) ? errors : []),
    own(e, "is_error") === true ? own(e, "result") : null,
  ]
    .filter((s) => typeof s === "string")
    .join(" ")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
  let status = own(d, "statusCode");
  if (status === null || status === false) status = own(e, "statusCode");
  const code = typeof status === "number" ? status : null;
  const name = own(e, "name");
  const retryable = own(d, "isRetryable");
  const allowance = ERROR_RE.allowance.test(text);
  if (own(e, "subtype") === "error_max_turns") return "turn limit";
  if (name === "ProviderAuthError") return "key or credit";
  if (ERROR_RE.capacity.test(text)) return "capacity refusal";
  if (code === 429 && allowance) return "key or credit";
  if (code === 429) return "rate limit";
  if (code === 408) return OVERLOAD;
  if (code === 401 || code === 402 || code === 403) return "key or credit";
  if (code !== null && code >= 500) return OVERLOAD;
  if (code !== null) return "other";
  if (name === "APIError") {
    if (TRANSPORT.includes(metaCode) && retryable !== false && !allowance) return OVERLOAD;
  }
  if (ERROR_RE.apiKey.test(text)) return "key or credit";
  if (ERROR_RE.apiTimeout.test(text)) return OVERLOAD;
  if (ERROR_RE.apiOther.test(text)) return "other";
  if (retryable !== false && !allowance && ERROR_RE.rate.test(text)) return "rate limit";
  if (allowance || ERROR_RE.key.test(text)) return "key or credit";
  if (retryable !== false && ERROR_RE.overload.test(text)) return OVERLOAD;
  if (ERROR_RE.turns.test(text)) return "turn limit";
  return "other";
}

// model_error_carries: the classes a wait can fix, after which a run
// carries on (Go's capacity refusal has a carry-on of its own on OpenCode).
export const modelErrorCarries = (cls) => cls === OVERLOAD || cls === "rate limit";

// claude_retry_class: the class when Claude Code's answer (raw, the text
// of its output) from a run that exited with status is a run that ended in
// error within its first turn on a class a wait can fix or Go's capacity
// refusal; null otherwise. No MCP server runs in the scan, so there is no
// state file, and nothing posted. Where jq fails (not JSON, a stream entry
// or a result that is not an object) there is no rerun.
export function claudeRetryClass(raw, status) {
  if (!raw) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  let result = value;
  if (Array.isArray(value)) {
    if (value.some((x) => x !== null && !isObject(x))) return null;
    result = value.filter((x) => x !== null && own(x, "type") === "result").at(-1) ?? null;
  }
  if (result === null || result === false) result = {};
  if (!isObject(result)) return null;
  if (status === 0 && own(result, "is_error") === false && own(result, "subtype") === "success")
    return null;
  const turns = own(result, "num_turns");
  if (!(typeof turns === "number" && turns <= 1)) return null;
  const cls = modelErrorClass(result);
  return cls === "capacity refusal" || modelErrorCarries(cls) ? cls : null;
}

// "Run the scan" and "Verify the candidate findings": Claude Code.
export async function runClaude({
  cli,
  checkout,
  input,
  work,
  settings,
  keys,
  text,
  schema,
  sleep = realSleep,
}) {
  const extra = {
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  if (settings.provider === "opencode-go") {
    if (!keys.OPENCODE_API_KEY)
      fail("KIT_SECURITY_PROVIDER is opencode-go but OPENCODE_API_KEY is not set");
    Object.assign(extra, {
      ANTHROPIC_BASE_URL: "https://opencode.ai/inference/go/anthropic",
      ANTHROPIC_AUTH_TOKEN: keys.OPENCODE_API_KEY,
      ANTHROPIC_DEFAULT_OPUS_MODEL: settings.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: settings.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: settings.model,
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
      ENABLE_TOOL_SEARCH: "false",
    });
  } else if (!keys.ANTHROPIC_API_KEY) {
    fail(
      `KIT_SECURITY_PROVIDER is anthropic (the default) but ANTHROPIC_API_KEY is not set${keys.OPENCODE_API_KEY ? ", or set KIT_SECURITY_PROVIDER to opencode-go to use OPENCODE_API_KEY instead" : ""}`,
    );
  } else extra.ANTHROPIC_API_KEY = keys.ANTHROPIC_API_KEY;
  const args = [
    "-p",
    text,
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    "--model",
    settings.model,
    ...(settings.effort ? ["--effort", settings.effort] : []),
    "--max-turns",
    String(settings.maxTurns),
    "--restricted",
    "--strict-mcp-config",
    "--permission-prompts",
    "none",
    "--no-session-persistence",
    "--settings",
    path.join(work, "claude-settings.json"),
    "--add-dir",
    input,
    "--disallowedTools",
    denied(checkout).join(","),
    "--allowedTools",
    ALLOWED,
  ];
  const out = path.join(work, "claude-result.json");
  // The CLI, its answer in out and its exit status returned.
  const runOnce = async () => {
    const fd = fs.openSync(out, "w");
    const code = await new Promise((resolve) => {
      const child = spawn(cli, args, {
        cwd: checkout,
        env: modelEnv(work, extra),
        stdio: ["ignore", fd, "pipe"],
      });
      children.add(child);
      relayStream(child.stderr);
      child.on("error", () => resolve(127));
      // On exit, not close: a helper the CLI leaves running may hold stderr
      // open. What it writes in the next 2 seconds is still shown.
      child.on("exit", (code, signal) => {
        children.delete(child);
        const done = () => {
          child.stderr.destroy();
          resolve(code ?? (signal ? 128 : 1));
        };
        if (child.stderr.readableEnded) return done();
        const timer = setTimeout(done, STDERR_GRACE_MS);
        child.stderr.once("end", () => {
          clearTimeout(timer);
          done();
        });
      });
    });
    fs.closeSync(fd);
    return code;
  };
  let status = await runOnce();
  // A run that ended in error within its first turn on an error a wait can
  // fix runs once more, a minute later, as the workflow's run steps do; a
  // second failure is final.
  const retry = claudeRetryClass(fs.readFileSync(out, "utf8"), status);
  if (retry) {
    warn(
      `Claude Code's run ended in error in its first turn with nothing posted (${retry}), so it runs once more in 60 s`,
    );
    await sleep(60);
    status = await runOnce();
  }
  const raw = fs.readFileSync(out, "utf8");
  if (!raw) fail(`Claude Code exited with status ${status} and no result; cause: other`);
  let result;
  try {
    result = lastResult(JSON.parse(raw));
  } catch {
    fail(`Claude Code exited with status ${status} and a result that is not JSON`);
  }
  printSummary(
    result,
    settings.provider === "opencode-go" ? "cost_usd (Claude prices, not Go's)" : "cost_usd",
  );
  if (status !== 0 || result?.is_error !== false || result?.subtype !== "success")
    fail(
      `Claude Code's run ended in error (exit status ${status}); cause: ${modelErrorClass(result)}`,
    );
  return result;
}

// ---------------------------------------------------------------------------
// "Run the scan on OpenCode" and "Verify the candidate findings on
// OpenCode": the same session flow through OpenCode's own server.

const jqType = (v) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// The workflow's fits: the schema keywords its schemas use.
export function fits(v, s) {
  const t = s.type ?? null;
  const type = jqType(v);
  if (!(t === null || t === type || (t === "integer" && type === "number" && v === Math.floor(v))))
    return false;
  if (s.enum != null && !s.enum.some((e) => same(e, v))) return false;
  if (s.minimum != null && !(v >= s.minimum)) return false;
  if (s.maximum != null && !(v <= s.maximum)) return false;
  if (s.maxItems != null && !(v.length <= s.maxItems)) return false;
  if (type === "object") {
    if (!(s.required ?? []).every((k) => Object.hasOwn(v, k))) return false;
    const props = s.properties ?? {};
    if (s.additionalProperties === false && Object.keys(v).some((k) => !Object.hasOwn(props, k)))
      return false;
    if (
      !Object.entries(v).every(
        ([k, x]) => !Object.hasOwn(props, k) || props[k] == null || fits(x, props[k]),
      )
    )
      return false;
  }
  if (type === "array" && s.items != null && !v.every((x) => fits(x, s.items))) return false;
  return true;
}

// The answer in a reply: its last text when that is one JSON object, alone
// or as the whole of one code fence, that fits the schema; else null.
export function readAnswer(reply, schema) {
  const texts = (Array.isArray(reply?.parts) ? reply.parts : [])
    .filter((p) => p?.type === "text")
    .map((p) => p.text);
  const last = texts.length ? texts.at(-1) : "";
  if (typeof last !== "string") return null;
  const parse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  let value = parse(last);
  if (value === null || value === false) {
    const m = last.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/);
    value = m ? parse(m[1]) : null;
  }
  return value !== null && value !== undefined && fits(value, schema) ? value : null;
}

// The seconds a capacity refusal names (0 when none, an hour at most), or
// null for any other reply: the run steps' refusal_pause.
const REFUSAL_AFTER = onigRegExp("after ([0-9]+) ?s\\b");
export function refusalPause(reply) {
  const error = reply?.info?.error;
  if (error === undefined || error === null || error === false) return null;
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (!ERROR_RE.capacity.test(text)) return null;
  const m = text.match(REFUSAL_AFTER);
  return m ? Math.min(Number(m[1]), 3600) : 0;
}

// The opencode-go model's entry in `opencode models opencode-go --verbose`.
export function modelInfo(listing, model) {
  const want = `opencode-go/${model}`;
  const out = [];
  let on = false;
  for (const line of listing.split("\n")) {
    if (line === want) {
      on = true;
      continue;
    }
    if (on && /^[^ {}"]+\/[^ ]+$/.test(line)) break;
    if (on) out.push(line);
  }
  try {
    const info = JSON.parse(out.join("\n"));
    return jqType(info) === "object" ? info : null;
  } catch {
    return null;
  }
}

export const opencodeConfig = ({ input, model, maxTurns }) => ({
  $schema: "https://opencode.ai/config.json",
  autoupdate: false,
  share: "disabled",
  lsp: false,
  formatter: false,
  model: `opencode-go/${model}`,
  small_model: `opencode-go/${model}`,
  // 10 minutes for the response headers, not 1.19.3's 5, as the workflow's
  // run step sets out (anomalyco/opencode#67243).
  provider: {
    "opencode-go": { options: { apiKey: "{env:OPENCODE_API_KEY}", headerTimeout: 600000 } },
  },
  permission: {
    "*": "deny",
    external_directory: { "*": "deny", [input]: "allow", [`${input}/*`]: "allow" },
    read: { "*": "allow", ".git": "deny", ".git/*": "deny" },
    grep: "allow",
    glob: "allow",
  },
  agent: { build: { steps: maxTurns } },
});

const realSleep = (s) => new Promise((resolve) => setTimeout(resolve, s * 1000));

// One request to OpenCode's server, as the workflow's curl sends it (no
// --max-time): node:http, with no socket timeout and no wait limit, for the
// server answers a message only when the model's whole run is over. Node's
// fetch() would give up after 300 s without response headers (Undici's
// headersTimeout, default 300e3: undici docs/api/Client.md, read
// 2026-12-07). { status, text }: status 0, 22 for an HTTP error (curl
// --fail-with-body) or 7 when the connection fails or drops.
export function serverRequest(url, method, auth, body) {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      url,
      {
        method,
        agent: false,
        headers: {
          authorization: auth,
          "content-type": "application/json",
          ...(payload === undefined ? {} : { "content-length": Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode >= 200 && res.statusCode < 300 ? 0 : 22, text }),
        );
        res.on("error", () => resolve({ status: 7, text: "" }));
        res.on("close", () => {
          if (!res.complete) resolve({ status: 7, text: "" });
        });
      },
    );
    req.on("error", () => resolve({ status: 7, text: "" }));
    req.end(payload);
  });
}

// An OpenCode call whose stdout is a file in the work directory, as the
// workflow redirects it, read back as its stdout: OpenCode exits before a
// pipe, or the socket pair Node's spawnSync uses, has taken all of a long
// output (1.19.3 on macOS, 2026-12-07: an export of 205,008 bytes came
// through a shell pipe as 131,072), and a file takes all of it. stderr
// still comes through spawnSync's socket pair, with room for 64 MiB
// (spawnSync's default, 1 MiB, would have it killed past that).
function spawnToFile(cli, args, options, file) {
  const fd = fs.openSync(file, "w");
  let r;
  try {
    r = spawnSync(cli, args, { ...options, stdio: ["pipe", fd, "pipe"], maxBuffer: 1 << 26 });
  } finally {
    fs.closeSync(fd);
  }
  return { ...r, stdout: fs.readFileSync(file, "utf8") };
}

// Why a call failed: it could not be started, it was killed by a signal
// (and why, when the command killed it), or its exit status.
const ended = (r) =>
  r.error && !r.pid
    ? `it could not be started: ${r.error.code ?? r.error.message}`
    : r.signal
      ? `killed by signal ${r.signal}${r.error ? ` (${r.error.code ?? r.error.message})` : ""}`
      : `exit status ${r.status}`;
// The last 20 lines of a call's stderr.
const stderrTail = (r) =>
  String(r.stderr ?? "")
    .replace(/\n$/, "")
    .split("\n")
    .slice(-20)
    .join("\n");

export async function runOpencode({
  cli,
  checkout,
  input,
  work,
  settings,
  keys,
  text,
  schema,
  started,
  sleep = realSleep,
}) {
  if (!keys.OPENCODE_API_KEY)
    fail("KIT_SECURITY_RUNNER is opencode but OPENCODE_API_KEY is not set");
  const config = JSON.stringify(
    opencodeConfig({ input, model: settings.model, maxTurns: settings.maxTurns }),
  );
  const isolated = modelEnv(work, {
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_PURE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_API_KEY: keys.OPENCODE_API_KEY,
  });
  seedOpencodeHome(isolated);
  const list = JSON.stringify({
    provider: { "opencode-go": { options: { apiKey: "{env:OPENCODE_API_KEY}" } } },
  });
  const models = spawnToFile(
    cli,
    ["models", "opencode-go", "--verbose"],
    { cwd: checkout, env: { ...isolated, OPENCODE_CONFIG_CONTENT: list }, encoding: "utf8" },
    path.join(work, "opencode-models"),
  );
  if (models.status !== 0) {
    relay(
      String(models.stderr ?? "")
        .split("\n")
        .slice(-20)
        .join("\n"),
    );
    fail(
      `OpenCode could not list its models (exit status ${models.status}), so KIT_SECURITY_MODEL could not be checked`,
    );
  }
  const info = modelInfo(models.stdout, settings.model);
  if (!info)
    fail(
      `the setting KIT_SECURITY_MODEL is '${settings.model}', which the pinned OpenCode does not list for OpenCode Go`,
    );
  const variants = info.variants ?? {};
  if (settings.effort && !Object.hasOwn(variants, settings.effort)) {
    const offered = Object.keys(variants).sort();
    fail(
      `the setting KIT_SECURITY_EFFORT is '${settings.effort}', which OpenCode does not offer for ${settings.model}; it offers ${offered.length ? offered.join(", ") : "none"}, or leave it unset`,
    );
  }
  say(`variant: ${settings.effort || "none, so the model default applies"}`);
  const password = randomBytes(32).toString("hex");
  const log = path.join(work, "opencode-serve.log");
  const logFd = fs.openSync(log, "w");
  const server = spawn(cli, ["serve", "--print-logs", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: checkout,
    env: { ...isolated, OPENCODE_CONFIG_CONTENT: config, OPENCODE_SERVER_PASSWORD: password },
    stdio: ["ignore", logFd, logFd],
  });
  children.add(server);
  let exited = false;
  const gone = new Promise((resolve) =>
    server.on("close", () => {
      children.delete(server);
      exited = true;
      resolve();
    }),
  );
  server.on("error", () => {
    exited = true;
  });
  const stop = async () => {
    if (!exited) server.kill("SIGTERM");
    await Promise.race([gone, realSleep(10)]);
    if (!exited) server.kill("SIGKILL");
  };
  const tail = () => fs.readFileSync(log, "utf8").split("\n").slice(-50).join("\n");
  try {
    let url = "";
    for (let i = 0; i < 120; i++) {
      url = fs.readFileSync(log, "utf8").match(/http:\/\/127\.0\.0\.1:[0-9]*/)?.[0] ?? "";
      if (url || exited) break;
      await realSleep(1);
    }
    if (!url) {
      relay(`${tail()}\n`);
      fail("OpenCode's server did not start");
    }
    const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    // curl --fail-with-body: the body, and status 22 for an HTTP error.
    const api = (method, route, body) => serverRequest(`${url}${route}`, method, auth, body);
    const created = await api("POST", "/session", {});
    let session;
    try {
      session = JSON.parse(created.text).id;
    } catch {
      session = undefined;
    }
    if (created.status !== 0 || typeof session !== "string")
      fail("OpenCode's server did not start a session");
    const ask = (t) => ({
      model: { providerID: "opencode-go", modelID: settings.model },
      parts: [{ type: "text", text: t }],
      ...(settings.effort ? { variant: settings.effort } : {}),
    });
    let status = 0;
    let answerText = "";
    let answer;
    let structured = null;
    const parseAnswer = () => {
      try {
        return JSON.parse(answerText);
      } catch {
        return undefined;
      }
    };
    const send = async (t) => {
      const r = await api("POST", `/session/${session}/message`, ask(t));
      status = r.status;
      answerText = r.text;
      answer = parseAnswer();
      structured = answer === undefined ? null : readAnswer(answer, schema);
    };
    const servedSteps = async () => {
      const r = await api("GET", `/session/${session}/message`);
      if (r.status !== 0) return null;
      try {
        const messages = JSON.parse(r.text);
        return (Array.isArray(messages) ? messages : [])
          .flatMap((m) => (Array.isArray(m?.parts) ? m.parts : []))
          .filter((p) => p?.type === "step-finish").length;
      } catch {
        return null;
      }
    };
    const reserve = 300;
    const kinds = [];
    let refusals = 0;
    let failures = 0;
    let carried = 0;
    let stopped = null;
    let served = 0;
    // The step's reply_class: the class of the error in the reply; other
    // for none.
    const replyClass = () => modelErrorClass(isObject(answer) ? (answer.info?.error ?? {}) : {});
    // After a capacity refusal, or an error a wait can fix (an overload or
    // server error, a dropped connection, a rate limit: up to three times
    // in the step), the run carries on in the same session, as the
    // workflow's send_through does, with its waits; a wait that no longer
    // fits stops it on the time budget.
    const sendThrough = async (t, kind) => {
      await send(t);
      kinds.push(kind);
      while (status === 0) {
        const pause = answer === undefined ? null : refusalPause(answer);
        const cause = replyClass();
        if (pause === null && (!modelErrorCarries(cause) || carried >= 3)) break;
        const now = await servedSteps();
        if (now !== null && now > served) {
          served = now;
          refusals = 0;
          failures = 0;
        }
        if (pause === null) {
          carried++;
          failures++;
          const delay = failures < 3 ? failures * 60 : 180;
          const remaining =
            settings.timeoutMinutes * 60 - reserve - (Math.floor(Date.now() / 1000) - started);
          if (delay > remaining) {
            warn(
              `OpenCode Go's request failed (${cause}), and a wait of ${delay} s would not fit in what KIT_SECURITY_TIMEOUT_MINUTES leaves, so the scan stops on the error`,
            );
            stopped = "time budget";
            break;
          }
          warn(
            `OpenCode Go's request failed (${cause}), so the run carries on in the same session in ${delay} s (carry-on ${carried} of 3)`,
          );
          await sleep(delay);
          await send(
            "OpenCode Go's last request failed with an error that passes, so your work stopped there. Carry on with the same task from where it stopped: the work you have done is in this session, so do not start again. Your answer is still your last message: one JSON object that fits the schema, with no other text.",
          );
          kinds.push(kind);
          continue;
        }
        refusals++;
        let delay = refusals < 3 ? refusals * 60 : 180;
        if (pause > delay) delay = pause;
        const remaining =
          settings.timeoutMinutes * 60 - reserve - (Math.floor(Date.now() / 1000) - started);
        if (delay > remaining) {
          warn(
            `OpenCode Go turned a request away as at capacity, and a wait of ${delay} s would not fit in what KIT_SECURITY_TIMEOUT_MINUTES leaves, so the scan stops on the refusal`,
          );
          stopped = "time budget";
          break;
        }
        warn(
          `OpenCode Go turned a request away as at capacity, so the run carries on in the same session in ${delay} s (refusal ${refusals} in a row)`,
        );
        await sleep(delay);
        await send(
          "OpenCode Go turned your last request away because it was at capacity, so your work stopped there. Carry on with the same task from where it stopped: the work you have done is in this session, so do not start again. Your answer is still your last message: one JSON object that fits the schema, with no other text.",
        );
        kinds.push(kind);
      }
    };
    await sendThrough(
      `${text} Your answer is your last message: one JSON object that fits this JSON schema, with no other text. ${JSON.stringify(schema)}`,
      "run",
    );
    for (let i = 0; i < 2; i++) {
      const settled =
        answer !== undefined &&
        jqType(answer) === "object" &&
        answer.info != null &&
        (answer.info.error === null || answer.info.error === undefined);
      if (!(status === 0 && structured === null && settled)) break;
      warn(
        "OpenCode's last message was not a JSON object that fits the schema, so the answer is asked for again",
      );
      await sendThrough(
        "That last message was not one JSON object that fits the schema, so the workflow has no answer. Reply now with only that JSON object, your answer to the task above. The work you have done is in this session: do not start again.",
        "ask",
      );
    }
    await stop();
    const exported = spawnToFile(
      cli,
      ["export", session],
      { cwd: checkout, env: { ...isolated, OPENCODE_CONFIG_CONTENT: config }, encoding: "utf8" },
      path.join(work, "opencode-session.json"),
    );
    let sessionData;
    try {
      sessionData = exported.status === 0 ? JSON.parse(exported.stdout) : null;
    } catch {
      sessionData = null;
    }
    if (!Array.isArray(sessionData?.messages)) {
      const why =
        exported.status === 0
          ? "exit status 0, and what it wrote is not a session"
          : ended(exported);
      warn(
        `OpenCode did not export the session (${why}), so the turn count, cost and tokens below are missing`,
      );
      const err = stderrTail(exported);
      if (err.trim()) relay(`OpenCode's stderr from the export, its last 20 lines:\n${err}\n`);
      sessionData = { messages: [] };
    }
    const result = opencodeResult({ status, answer, structured, session: sessionData });
    printSummary(result, "cost_usd (Go prices)", true);
    if (result.is_error !== false) {
      relay(`OpenCode's server log, its last 50 lines:\n${tail()}\n`);
      // The class of the error the run ended on: the reply's, or the
      // server's own when the reply is not a message.
      const a = isObject(answer) ? answer : {};
      const cause = stopped ?? modelErrorClass(a.info == null ? a : (a.info.error ?? {}));
      fail(
        `OpenCode's run ended in error or without an answer that fits the schema (curl status ${status}); cause: ${cause}`,
      );
    }
    if (turnsOfRun(sessionData, kinds) >= settings.maxTurns)
      fail(
        `OpenCode's run reached the turn limit (KIT_SECURITY_MAX_TURNS=${settings.maxTurns}); cause: turn limit`,
      );
    return result;
  } finally {
    await stop();
    fs.closeSync(logFd);
  }
}

// The answer in the shape of Claude Code's result, as the workflow writes
// it. answer is the last reply (undefined when it was not JSON).
export function opencodeResult({ status, answer, structured, session }) {
  let a = answer === undefined || answer === null || answer === false ? {} : answer;
  if (jqType(a) !== "object") fail("OpenCode's reply is not a JSON object");
  const m = (session.messages ?? []).filter((x) => x?.info?.role === "assistant");
  let error;
  if (a.info == null) error = Object.keys(a).length === 0 ? { name: "no answer" } : a;
  else
    error =
      a.info.error === null || a.info.error === undefined || a.info.error === false
        ? structured === null
          ? { name: "no JSON answer that fits the schema" }
          : null
        : a.info.error;
  const sum = (f) => m.reduce((n, x) => n + (f(x) ?? 0), 0);
  const parts = m.flatMap((x) => (Array.isArray(x.parts) ? x.parts : []));
  const texts = parts.filter((p) => p?.type === "text").map((p) => p.text);
  const message = (e) =>
    jqType(e) === "object" ? (e.data?.message ?? e.message ?? e.name ?? "error") : String(e);
  return {
    type: "result",
    subtype: status === 0 && error === null ? "success" : "error",
    is_error: status !== 0 || error !== null,
    num_turns: parts.filter((p) => p?.type === "step-start").length,
    total_cost_usd: sum((x) => x.info.cost),
    usage: {
      input_tokens: sum((x) => x.info.tokens?.input),
      cache_read_input_tokens: sum((x) => x.info.tokens?.cache?.read),
      cache_creation_input_tokens: sum((x) => x.info.tokens?.cache?.write),
      output_tokens: sum((x) => x.info.tokens?.output),
      reasoning_tokens: sum((x) => x.info.tokens?.reasoning),
    },
    errors: error === null ? [] : [message(error)],
    result: texts.length ? texts.at(-1) : "",
    structured_output: structured,
  };
}

// The run's steps: those after a prompt that ran or carried the run on.
export function turnsOfRun(session, kinds) {
  let at = -1;
  let turns = 0;
  for (const msg of session.messages ?? []) {
    if (msg?.info?.role === "user") at++;
    else if (msg?.info?.role === "assistant" && at >= 0 && kinds[at] === "run")
      turns += (msg.parts ?? []).filter((p) => p?.type === "step-start").length;
  }
  return turns;
}

// ---------------------------------------------------------------------------
// The answers: "Collect the scan's candidate findings" and "Apply the
// verification".

const isInt = (v) => typeof v === "number" && Number.isFinite(v) && Math.floor(v) === v;

export function collectCandidates(result) {
  const so = result?.structured_output;
  const ok =
    jqType(so) === "object" &&
    isInt(so.files_reviewed) &&
    so.files_reviewed >= 0 &&
    Array.isArray(so.findings) &&
    so.findings.length <= 50 &&
    so.findings.every(
      (f) =>
        jqType(f) === "object" &&
        typeof f.file === "string" &&
        f.file.length > 0 &&
        isInt(f.line) &&
        f.line >= 1 &&
        ["HIGH", "MEDIUM", "LOW"].includes(f.severity) &&
        [f.category, f.description, f.exploit_scenario, f.recommendation].every(
          (x) => typeof x === "string",
        ) &&
        typeof f.confidence === "number" &&
        f.confidence >= 0 &&
        f.confidence <= 1,
    );
  if (!ok)
    fail(
      "the scan's answer is not the structured output the schema asks for, so no scan completed",
    );
  return {
    findings: so.findings.map((f, i) => ({ ...f, id: `F${i + 1}` })),
    analysis_summary: { files_reviewed: so.files_reviewed, review_completed: true },
  };
}

export function applyVerification(candidates, result) {
  if (candidates.findings.length === 0)
    return {
      ...candidates,
      filtering_summary: { total_original_findings: 0, excluded_findings: 0, kept_findings: 0 },
    };
  const so = result?.structured_output;
  const ok =
    jqType(so) === "object" &&
    Array.isArray(so.verdicts) &&
    so.verdicts.every(
      (v) =>
        jqType(v) === "object" &&
        typeof v.id === "string" &&
        typeof v.keep === "boolean" &&
        typeof v.confidence === "number" &&
        typeof v.reason === "string",
    );
  if (!ok) fail("the verification's answer is not the structured output the schema asks for");
  const judged = candidates.findings.map((f) => {
    const mine = so.verdicts.filter((v) => v.id === f.id);
    const kept = mine.find((v) => v.keep) ?? null;
    if (mine.length === 0)
      return {
        ...f,
        _filter_metadata: {
          verified: false,
          justification: "the verification gave no verdict on this finding; kept unverified",
        },
      };
    if (kept)
      return {
        ...f,
        _filter_metadata: {
          verified: true,
          confidence: kept.confidence,
          justification: kept.reason,
        },
      };
    return {
      ...f,
      _excluded: true,
      _filter_metadata: {
        verified: true,
        confidence: mine[0].confidence,
        justification: mine[0].reason,
      },
    };
  });
  const excluded = judged.filter((f) => f._excluded);
  return {
    findings: judged.filter((f) => !f._excluded),
    excluded_findings: excluded.map((f) =>
      Object.fromEntries(Object.entries(f).filter(([key]) => key !== "_excluded")),
    ),
    analysis_summary: candidates.analysis_summary,
    filtering_summary: {
      total_original_findings: judged.length,
      excluded_findings: excluded.length,
      kept_findings: judged.length - excluded.length,
    },
  };
}

// A finding on one line, as the record lists it: every field the model
// wrote in a code span with backticks and line breaks taken out.
const clean = (v, n) =>
  String(v)
    .replace(/[\u0000-\u001f\u007f-\u009f`]+/g, " ")
    .replace(/^ +| +$/g, "")
    .slice(0, n);
export function findingLine(f, unverified = false) {
  const sev = String(f.severity ?? "")
    .toUpperCase()
    .replace(/[^A-Z]/g, "")
    .slice(0, 10);
  const what = clean(f.description ?? "", 300);
  return (
    `- **${sev || "UNRATED"}** \`${clean(f.category ?? "uncategorised", 60)}\`` +
    ` in \`${clean(f.file ?? "?", 200)}${isInt(f.line) ? `:${f.line}` : ""}\`` +
    (what ? `: \`${what}\`` : "") +
    (unverified || f._filter_metadata?.verified === false ? " (unverified)" : "")
  );
}

// ---------------------------------------------------------------------------
// The scan.

function parseArgs(argv, flags, switches) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = a.match(/^--([a-z-]+)(?:=(.*))?$/s);
    if (!m) fail(`unexpected argument ${JSON.stringify(a)}`);
    const [, name, inline] = m;
    if (switches.includes(name)) {
      if (inline !== undefined) fail(`--${name} takes no value`);
      opts[name] = true;
    } else if (flags.includes(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined || v === "") fail(`--${name} needs a value`);
      opts[name] = v;
    } else fail(`unknown option --${name}`);
  }
  return opts;
}

const SCAN_FLAGS = [
  "base",
  "head",
  "pr",
  "repo",
  "provider",
  "runner",
  "model",
  "effort",
  "max-turns",
  "claude",
  "opencode",
  "out",
];
const SCAN_SWITCHES = ["allow-unpinned", "no-fetch"];

// Where the scan's working directory goes: $XDG_RUNTIME_DIR, the user's
// own, when it is set, else the system's temporary directory ($TMPDIR).
// On Linux that is often the shared /tmp, where another user could put a
// CLAUDE.md above it; refuseAbove catches that, before and after each CLI
// run.
const workRoot = (env) => {
  const runtime = env.XDG_RUNTIME_DIR;
  try {
    if (runtime && path.isAbsolute(runtime) && fs.statSync(runtime).isDirectory()) return runtime;
  } catch {
    // not there
  }
  return os.tmpdir();
};

// What to do when the working directory's disk is full. $XDG_RUNTIME_DIR
// is often a small tmpfs, and while it is set TMPDIR does not apply.
export function noSpaceHint(reason, env) {
  if (!/ENOSPC|No space left on device/.test(reason)) return "";
  const root = workRoot(env);
  const outside = homeHoldsInstructions(env) ? " outside your home folder" : "";
  return root === os.tmpdir()
    ? ` (the working directory, under ${root}, ran out of space: set TMPDIR to a directory${outside} with room for the checkout)`
    : ` (the working directory, under XDG_RUNTIME_DIR ${root}, ran out of space; TMPDIR has no effect while XDG_RUNTIME_DIR is set, so set XDG_RUNTIME_DIR to a directory of your own${outside} with room for the checkout, or unset it)`;
}

function refuseAbove(work, where, env) {
  const above = instructionsAbove(work);
  if (above.length)
    fail(
      `${above.join(", ")} ${above.length === 1 ? "is" : "are"} in a directory above the checkout, ${where} ${above.length === 1 ? "it" : "them"}; set XDG_RUNTIME_DIR or TMPDIR to a directory of your own${homeHoldsInstructions(env) ? " outside your home folder" : ""} with none above it`,
    );
}

// Whether the home folder itself holds what Claude Code loads: then every
// directory under it has one above it, so advice to move the working
// directory must say outside it.
function homeHoldsInstructions(env) {
  const home = env?.HOME;
  if (!home) return false;
  const dir = path.resolve(home);
  return instructionsAbove(dir).some((p) => path.dirname(p) === dir);
}

// This command must be the default branch's copy, written outside the
// checkout, for a head can change the copy in the checkout: run from there,
// the head's code runs with the user's model key, files and gh login. Not
// the base's copy: any writer can push a branch and open a pull request
// against it. The check runs after this file has been evaluated, so it
// cannot undo what a changed copy already did, and a changed copy need not
// check at all; it catches launching another copy by mistake. Launching the
// default branch's copy is how the guide and --help say to run it.
const isSelf = (run, rev) => {
  const entry = lsTree(run, rev, [SELF])[0];
  return (
    entry?.type === "blob" &&
    sha256(run(["cat-file", "blob", entry.oid], { raw: true })) ===
      sha256(fs.readFileSync(fileURLToPath(import.meta.url)))
  );
};
// The SELF blob's SHA-256 at a revision, or null when it holds none.
const selfAt = (run, rev) => {
  const entry = lsTree(run, rev, [SELF])[0];
  return entry?.type === "blob"
    ? sha256(run(["cat-file", "blob", entry.oid], { raw: true }))
    : null;
};
// A word for a POSIX shell: in single quotes, each ' in it written '\''. A
// branch name may hold $, `, ", ', #, &, ; and the like (git
// check-ref-format refuses only control characters, space, ~, ^, :, ?, *,
// [ and \, and some sequences), so the printed command quotes it whole.
const shellWord = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
// The branch goes in as a field (-f), which gh encodes into the query, never
// in the URL, where a # or % in its name would change the request.
export const notDefaultCopy = (repo, defaultBranch) =>
  `this command is not the default branch's copy of ${SELF}, so it stops: a copy the head or another branch changed may already have run. Launch the default branch's copy, written outside the checkout and without the repository's git: gh api --method GET ${shellWord(`repos/${repo}/contents/${SELF}`)} -f ${shellWord(`ref=${defaultBranch}`)} --jq .content, decoded with base64 -d into a file in a new temporary directory, then run node on that file from the checkout if the file is not empty (the kit's setup guide, "The local security scan")`;

// git --attr-source, which the inputs need, came in Git 2.41.0 ("git
// --attr-source=<tree> cmd $args" in its release notes; git 2.39 refuses
// it with exit 129, seen 2026-12-07).
export function gitSupported(versionText) {
  const v = String(versionText).match(/(\d+)\.(\d+)/);
  return !!v && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 41));
}

// The repository the command runs in, untrusted as a place programs come
// from. distrustCheckout has already ruled out cwd and the checkout found
// through the disk, so git here comes from outside them; should git name
// another top (GIT_DIR or GIT_WORK_TREE in the environment, say) that holds
// that git, the command stops.
function trustedRepository(cwd) {
  const first = tool("git");
  const repoDir = git(cwd, ["rev-parse", "--show-toplevel"]);
  distrust(repoDir);
  if (tool("git") !== first)
    fail(
      "the git on PATH is inside this repository, which the head may have written; put a git outside it first on PATH",
    );
  return repoDir;
}

// The repository's git configuration, read once, after the git version
// check and before git fetches or reads anything else. Neither that read
// nor the rev-parse before it runs a hook.
//
// Each hook it defines (hook.<name>.*, from any file or the environment)
// is turned off for every later git and gh (configHooks).
//
// It comes from the user's files alone, none in the working tree (the
// repository and the checkout the command runs in, but for their .git
// directories), which a head's checkout writes: an include (include.path
// or includeIf.<condition>.path, whatever its condition) naming a file
// there, or a file there read as configuration, stops the command. A name
// counts by where it is written (its .. resolved, a link in the working
// tree not followed) and by where it leads. Relative names are taken from
// the top of the working tree, where git reports them from; ~/ is the
// home directory, and ~user/ is not expanded (so such a name is taken as
// relative, and refused only if that lands in the working tree).
function readRepositoryConfig(repoDir) {
  const listing = git(repoDir, ["config", "--list", "--includes", "--show-origin", "--null"], {
    ok: true,
  });
  if (listing === null) fail("could not read this repository's git configuration");
  const gitDirs = ["--absolute-git-dir", "--git-common-dir"].map((a) =>
    canon(git(repoDir, ["rev-parse", "--path-format=absolute", a])),
  );
  const trees = [...untrusted];
  // A tree's .git as written, when it is one of the git directories.
  const dotGits = trees
    .map((d) => path.join(d, ".git"))
    .filter((g) => gitDirs.some((d) => within(canon(g), d)));
  // Where a name is written: the first directory on its way down (the
  // shallowest) that the disk places in a working tree, as the disk names
  // it, and the rest of the name as written, so that a link inside the
  // tree is not followed.
  const written = (p) => {
    const parts = path.resolve(p).split(path.sep);
    for (let i = 1; i <= parts.length; i += 1) {
      const head = canon(parts.slice(0, i).join(path.sep) || path.sep);
      if (trees.some((d) => within(head, d))) return path.join(head, ...parts.slice(i));
    }
    return null;
  };
  const outsideGit = (q, dirs) => !dirs.some((g) => within(q, g));
  const inTree = (p) => {
    const w = written(p);
    if (w && outsideGit(w, [...gitDirs, ...dotGits])) return true;
    return isUntrusted(p) && outsideGit(canon(p), gitDirs);
  };
  // A name joined as a string, so that the disk resolves any .. after a
  // link, as git does when it opens the file.
  const join = (dir, p) => (path.isAbsolute(p) ? p : `${dir}${path.sep}${p}`);
  const home = process.env.HOME ?? os.homedir();
  const hits = new Set();
  const parts = listing.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [key, value = ""] = parts[i + 1].split(/\n(.*)/s);
    // hook.<name>.<variable>: the name is all between the first and last
    // dots, as git reads it.
    const hook = key.match(/^hook\.(.+)\.[^.]+$/is);
    if (hook) configHooks.add(hook[1]);
    if (!parts[i].startsWith("file:")) continue;
    const file = parts[i].slice("file:".length);
    const from = join(repoDir, file);
    if (inTree(from)) hits.add(written(from) ?? canon(from));
    if (/^include(if\..*)?\.path$/i.test(key) && value) {
      const named = value.startsWith("~/")
        ? path.join(home, value.slice(2))
        : join(path.dirname(from), value);
      if (inTree(named)) hits.add(written(named) ?? canon(named));
    }
  }
  if (hits.size)
    fail(
      `this repository's git configuration includes ${[...hits].join(", ")}, in the working tree, which a pull request's head can change; move that configuration out of the working tree (into .git, say), or remove the include, and run it again`,
    );
}

// A shallow clone lacks the history the diff and the merge bases need.
function refuseShallow(repoDir) {
  if (git(repoDir, ["rev-parse", "--is-shallow-repository"], { ok: true }) === "true")
    fail(
      "this repository is a shallow clone, which lacks the history the scan needs; fetch the full history (git fetch --unshallow origin) and run it again",
    );
}

// The result file, written whole (a temporary file renamed over it, so a
// link at its path is replaced, not followed) and readable by the user
// alone: it holds the findings.
function writeResult(out, result) {
  const temp = `${out}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, out);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The result file's directory must be writable before the scan spends the
// model: writeResult creates a temporary file there and renames it over the
// target, so probing that is what a finished scan would need.
function probeResultPath(out) {
  const dir = path.dirname(out);
  const temp = path.join(dir, `.security-scan-local-${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(temp, "", { mode: 0o600, flag: "wx" });
  } catch (e) {
    fail(
      `cannot write the result file in ${dir}: ${e.message}; set --out or TMPDIR to a directory you can write`,
    );
  }
  try {
    fs.rmSync(temp, { force: true });
  } catch {
    // the probe passed; a file left behind is not a reason to stop
  }
}

const isBranch = (b) =>
  typeof b === "string" &&
  b !== "" &&
  !b.startsWith("-") &&
  spawnSync(tool("git"), [...GIT_SAFE, "check-ref-format", `refs/heads/${b}`], {
    env: toolEnv(),
  }).status === 0;
const isCommit = (s) => typeof s === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s);

// A local absolute path never reaches a result: the model is given the
// working directory to read its inputs, and may echo it into a finding,
// which is posted. Longest path first, so a nested one leaves no suffix.
export function scrubLocalPaths(value, paths) {
  if (typeof value === "string") {
    let s = value;
    for (const p of [...paths].sort((a, b) => b.length - a.length))
      s = s.split(p).join("<working directory>");
    return s;
  }
  if (Array.isArray(value)) return value.map((v) => scrubLocalPaths(v, paths));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, scrubLocalPaths(v, paths)]),
    );
  return value;
}
// sleep is the waits' timer: a test's stand-in, never an option of the
// command, which waits as the workflow waits.
export async function scan(
  argv,
  { cwd = process.cwd(), env = process.env, sleep = realSleep } = {},
) {
  const startedAt = new Date();
  const opts = parseArgs(argv, SCAN_FLAGS, SCAN_SWITCHES);
  const ineligible = [];
  const result = {
    kind: RESULT_KIND,
    format: 1,
    completed: false,
    eligible: false,
    ineligible,
    started: startedAt.toISOString(),
  };
  let out = opts.out ? path.resolve(cwd, opts.out) : null;
  let work = null;
  const write = () => {
    if (out) writeResult(out, result);
  };
  try {
    distrustCheckout(cwd);
    const repoDir = trustedRepository(cwd);
    if (!gitSupported(git(cwd, ["--version"])))
      fail("the scan needs git 2.41 or later, for git --attr-source (Git 2.41.0's release notes)");
    readRepositoryConfig(repoDir);
    refuseShallow(repoDir);
    // The command's own repository and working files; on an interrupt they
    // go, and the result says the scan did not complete.
    work = fs.mkdtempSync(path.join(workRoot(env), "security-scan-local-"));
    distrust(work);
    running.work = work;
    running.abort = (why) => {
      result.completed = false;
      result.eligible = false;
      result.error = why;
      result.finished = new Date().toISOString();
      write();
    };
    const run = scratchRepo(repoDir, work);
    // The repository's name: origin's, as configured (insteadOf rewrites
    // only where it is fetched from); --repo naming another stands in for
    // nothing.
    const originRepo = repoFromUrl(
      git(repoDir, ["config", "--get", "remote.origin.url"], { ok: true }) ?? "",
    );
    let repo = opts.repo ?? originRepo;
    if (!repo) {
      const r = gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
      repo = r.status === 0 ? r.stdout.trim() : null;
    }
    if (!isRepoName(repo)) fail("could not tell the repository's name; pass --repo owner/name");
    if (opts.repo && opts.repo.toLowerCase() !== (originRepo ?? "").toLowerCase())
      ineligible.push(
        `--repo names ${opts.repo}, but origin is ${originRepo ?? "not a GitHub repository"}`,
      );
    result.repo = repo;
    // The repository: its owner, for the variables, and its default branch.
    const { info, why: infoWhy } = readRepository(repo);
    // The pull request, read only.
    let pr = null;
    if (opts.pr !== undefined) {
      if (!/^[1-9][0-9]*$/.test(opts.pr)) fail("--pr takes a pull request number");
      const r = gh([
        "pr",
        "view",
        opts.pr,
        "--repo",
        repo,
        "--json",
        "number,state,baseRefName,baseRefOid,headRefOid,changedFiles,additions,deletions,isDraft,headRefName,headRepository,headRepositoryOwner,author",
      ]);
      if (r.status !== 0)
        fail(
          `could not read pull request ${opts.pr} with gh: ${(r.stderr || "").trim().slice(0, 200)}`,
        );
      pr = JSON.parse(r.stdout);
      if (
        !isBranch(pr.baseRefName) ||
        !isCommit(pr.headRefOid) ||
        !isCommit(pr.baseRefOid) ||
        typeof pr.isDraft !== "boolean" ||
        !isBranch(pr.headRefName) ||
        !pr.author?.login ||
        typeof pr.author.is_bot !== "boolean" ||
        !pr.headRepositoryOwner?.login ||
        !pr.headRepository?.name
      )
        fail(`gh's answer for pull request ${opts.pr} is not one this command can read`);
      if (pr.state !== "OPEN")
        ineligible.push(`pull request ${pr.number} is ${String(pr.state).toLowerCase()}, not open`);
      // What the hosted scan's job skips (security-scan.yml's if:), and
      // whose author it refuses for want of write access: a result for one
      // of those cannot stand in for a scan that would never run.
      const headRepo = `${pr.headRepositoryOwner.login}/${pr.headRepository.name}`;
      if (pr.isDraft)
        ineligible.push(`pull request ${pr.number} is a draft, which the hosted scan skips`);
      if (headRepo.toLowerCase() !== repo.toLowerCase())
        ineligible.push(
          `the pull request's head is in ${headRepo}, not ${repo}, so the hosted scan skips it`,
        );
      if (pr.author.is_bot && pr.author.login.includes("dependabot"))
        ineligible.push(
          "the pull request's author is dependabot, whose changes the hosted scan skips",
        );
      if (pr.author.is_bot && pr.headRefName.startsWith("release-please--"))
        ineligible.push("the pull request is a release-please one, which the hosted scan skips");
      if (ineligible.length === 0) {
        const p = gh([
          "api",
          "--method",
          "GET",
          `repos/${repo}/collaborators/${pr.author.login}/permission`,
          "--jq",
          ".permission",
        ]);
        const permission = (p.stdout || "").trim();
        if (p.status !== 0 || !["admin", "write"].includes(permission))
          ineligible.push(
            `the pull request's author ${pr.author.login} has ${permission ? `'${permission}'` : "no readable"} access to ${repo}, not write, so the hosted scan refuses it`,
          );
      }
    } else
      ineligible.push(
        "no pull request was given (--pr), so the result can stand in for no hosted scan",
      );
    result.pr = pr ? pr.number : null;
    // The default branch, for the settings file and as the base: the API's,
    // or origin/HEAD's when gh cannot say, named so the operator knows.
    let defaultBranch = info?.defaultBranch ?? "";
    if (!defaultBranch) {
      defaultBranch =
        git(repoDir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
          ok: true,
        })?.replace(/^origin\//, "") ?? "";
      if (defaultBranch)
        warn(
          `${infoWhy ?? "gh did not name the default branch"}, so the default branch is origin/HEAD's, ${defaultBranch}`,
        );
    }
    if (!defaultBranch)
      fail("could not tell the default branch (gh could not say and there is no origin/HEAD)");
    if (!isBranch(defaultBranch)) fail(`the default branch ${defaultBranch} is not a branch name`);
    const baseName = opts.base ?? pr?.baseRefName ?? defaultBranch;
    if (!isBranch(baseName)) fail(`${baseName} is not a branch name`);
    if (pr && baseName !== pr.baseRefName)
      ineligible.push(`the base ${baseName} is not the pull request's base, ${pr.baseRefName}`);
    // The base as the workflow fetches it.
    if (opts["no-fetch"])
      ineligible.push(
        "--no-fetch: the base and the default branch were not fetched, so they may be older than GitHub's",
      );
    else
      for (const b of new Set([baseName, defaultBranch]))
        git(repoDir, [
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "origin",
          `+refs/heads/${b}:refs/remotes/origin/${b}`,
        ]);
    const baseRef = `refs/remotes/origin/${baseName}`;
    const base = git(repoDir, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
      ok: true,
    });
    if (!base) fail(`there is no origin/${baseName} to scan against`);
    const defaultCommit = git(
      repoDir,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${defaultBranch}^{commit}`],
      { ok: true },
    );
    if (!defaultCommit) fail(`there is no origin/${defaultBranch} to check this command against`);
    // The default branch's copy, or no further: before the settings, the
    // variables, the CLI and the checkout. Not the base's: a writer can open
    // a pull request against a branch they made, holding their own copy.
    const isDefaultCopy = isSelf(run, defaultCommit);
    if (!isDefaultCopy)
      fail(
        `${notDefaultCopy(repo, defaultBranch)}${opts["no-fetch"] ? `. With --no-fetch, origin/${defaultBranch} here may be older than the copy launched: fetch it, or drop --no-fetch` : ""}`,
      );
    if (baseName !== defaultBranch)
      ineligible.push(
        `the base ${baseName} is not the default branch, ${defaultBranch}: a stand-in trusts only the default branch's copy of this command and its public-content check, so it stands in for no hosted scan on another base`,
      );
    const head = git(
      repoDir,
      ["rev-parse", "--verify", "--quiet", `${opts.head ?? "HEAD"}^{commit}`],
      { ok: true },
    );
    if (!head) fail(`${opts.head ?? "HEAD"} is not a commit`);
    if (pr && head !== pr.headRefOid)
      ineligible.push(`the scanned head ${head} is not the pull request's head, ${pr.headRefOid}`);
    // The fetched base against the pull request's: as the hosted record
    // step holds it, a different commit matters when the merge base with
    // the head differs, for then the diff is not the pull request's.
    if (pr && base !== pr.baseRefOid && baseName === pr.baseRefName) {
      const mbScanned = run(["merge-base", base, head], { ok: true });
      const mbPr = run(["merge-base", pr.baseRefOid, head], { ok: true });
      if (!mbPr || mbScanned !== mbPr)
        ineligible.push(
          `the fetched base ${base} is not the pull request's base commit ${pr.baseRefOid}, and its merge base with the head ${mbPr ? "differs" : "could not be found here"}, so the scanned diff may not be the pull request's`,
        );
    }
    result.head = head;
    result.base = { ref: baseName, commit: base };
    result.default_branch = { ref: defaultBranch, commit: defaultCommit };
    if (!out) out = path.join(os.tmpdir(), `security-scan-local-${head.slice(0, 12)}.json`);
    probeResultPath(out);
    // The settings, from the default branch's file and the variables.
    let fileText = "";
    const settingsEntry = lsTree(run, defaultCommit, [SETTINGS_FILE])[0];
    if (settingsEntry) {
      if (settingsEntry.type !== "blob" || settingsEntry.mode === "120000")
        fail(`could not read ${SETTINGS_FILE} from the default branch: not a file`);
      if (Number(run(["cat-file", "-s", settingsEntry.oid])) > 16384)
        fail(`could not read ${SETTINGS_FILE} from the default branch: larger than 16 KiB`);
      fileText = run(["cat-file", "blob", settingsEntry.oid], { raw: true })
        .toString("utf8")
        .replace(/\n+$/, "");
    }
    const { vars, why } = info ? readVariables(repo, info.ownerType) : { vars: null, why: infoWhy };
    if (!vars) ineligible.push(`${why}, so the settings may not be the hosted scan's`);
    const raw = pickSettings(parseSettingsFile(fileText), vars ?? {});
    const overrides = {
      provider: "KIT_SECURITY_PROVIDER",
      runner: "KIT_SECURITY_RUNNER",
      model: "KIT_SECURITY_MODEL",
      effort: "KIT_SECURITY_EFFORT",
      "max-turns": "KIT_SECURITY_MAX_TURNS",
    };
    for (const [flag, name] of Object.entries(overrides))
      if (opts[flag] !== undefined) {
        raw[name] = { value: opts[flag], from: `--${flag}` };
        ineligible.push(`--${flag} overrides ${name}`);
      }
    const { settings, warnings } = checkScanSettings(raw);
    for (const w of warnings) warn(w);
    if (settings.mode !== "push" && settings.mode !== "open")
      ineligible.push(
        `KIT_SECURITY_SCAN is ${settings.mode || "unset"}, so the repository runs no hosted scan`,
      );
    result.settings = {
      provider: settings.provider,
      runner: settings.runner,
      model: settings.model,
      effort: settings.effort,
      max_turns: settings.maxTurns,
      max_files: settings.maxFiles,
      max_lines: settings.maxLines,
      timeout_minutes: settings.timeoutMinutes,
    };
    say(
      `scanning ${head} against ${baseName} at ${base} on ${settings.runner} (${settings.provider}, ${settings.model}, effort ${settings.effort || "default"})`,
    );
    // The kit: the base's lock and this command against the default
    // branch's copy.
    const self = fs.readFileSync(fileURLToPath(import.meta.url));
    const lock = lsTree(run, base, [".github/gh-agent-kit.lock"])[0];
    const lockText = lock?.type === "blob" ? run(["cat-file", "blob", lock.oid]) : "";
    result.kit = {
      lock_ref: lockText.match(/^ {2}"ref": "([0-9a-f]{40})"/m)?.[1] ?? null,
      lock_dirty: lockText ? /^ {2}"dirty": true/m.test(lockText) : null,
      command_sha256: sha256(self),
      command_is_default_copy: isDefaultCopy,
    };
    // The CLI, against the base's pins.
    const workflowEntry = lsTree(run, base, [WORKFLOW_FILE])[0];
    const pins =
      workflowEntry?.type === "blob" ? readPins(run(["cat-file", "blob", workflowEntry.oid])) : {};
    const cliName = settings.runner === "opencode" ? "opencode" : "claude";
    const cli = opts[cliName] ? path.resolve(cwd, opts[cliName]) : which(cliName);
    if (!cli || !fs.existsSync(cli))
      fail(
        `no ${cliName} CLI found on PATH outside this repository; install the version the kit pins or pass --${cliName}`,
      );
    if (isUntrusted(cli))
      fail(
        `--${cliName} names a file in this repository or the scan's working directory, which the head may have written; name one outside it`,
      );
    // Nothing above the checkout that Claude Code would load, and no
    // managed configuration it would apply.
    const checkout = path.join(work, "checkout");
    refuseAbove(work, "where the CLI would load", env);
    if (settings.runner === "claude-code") {
      const managed = managedConfig(process.platform, env.SECURITY_SCAN_MANAGED_DIRS ?? "");
      if (managed.length) {
        warn(
          `Claude Code's managed configuration is on this machine (${managed.join(", ")}), and an empty home does not move it, so it applies to the model`,
        );
        ineligible.push(
          `Claude Code's managed configuration (${[...new Set(managed.map((m) => path.basename(m)))].join(", ")}) is on this machine and applies to the model, as it does not on a runner`,
        );
      }
    }
    // In the scan's own home, not in the user's checkout, where a CLI
    // would find the head's configuration.
    const versionEnv = modelEnv(work, {
      DISABLE_AUTOUPDATER: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
    });
    const versionRun = spawnSync(cli, ["--version"], {
      cwd: versionEnv.HOME,
      env: versionEnv,
      encoding: "utf8",
    });
    const cliCheck = checkCli({
      runner: settings.runner,
      cli,
      pin: pins[settings.runner] ?? null,
      platform: `${process.platform}-${process.arch}`,
      versionText: `${versionRun.stdout ?? ""}`,
      allowUnpinned: !!opts["allow-unpinned"],
    });
    ineligible.push(...cliCheck.ineligible.map((p) => `--allow-unpinned: ${p}`));
    result.cli = {
      name: settings.runner === "opencode" ? "OpenCode" : "Claude Code",
      version: cliCheck.version,
      pinned: cliCheck.pinned,
      checksum: cliCheck.checksum,
      platform: `${process.platform}-${process.arch}`,
    };
    say(
      `${result.cli.name} ${cliCheck.version ?? "(unknown version)"}; the kit pins ${cliCheck.pinned ?? "none"}; checksum: ${cliCheck.checksum}`,
    );
    // The limits, the checkout and the inputs.
    checkLimits({
      run,
      base,
      head,
      maxFiles: settings.maxFiles,
      maxLines: settings.maxLines,
      pr,
    });
    const input = path.join(work, "scan-input");
    const { caseVariantsRemoved, nestedClaudeRemoved } = prepareCheckout({
      run,
      head,
      base,
      dir: checkout,
      work,
    });
    result.case_variants_removed = caseVariantsRemoved.map((p) => clean(p, 200));
    result.nested_claude_removed = nestedClaudeRemoved.map((p) => clean(p, 200));
    result.diff_sha256 = writeInputs({ run, base, head, input });
    const files = fs.readFileSync(path.join(input, "files.txt"), "utf8");
    say(
      `${files.split("\n").filter(Boolean).length} changed files, ${fs.statSync(path.join(input, "diff.patch")).size} bytes of diff`,
    );
    fs.writeFileSync(
      path.join(work, "claude-settings.json"),
      JSON.stringify(claudeSettings(checkout), null, 2),
    );
    const keys = {
      ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? "",
      OPENCODE_API_KEY: env.OPENCODE_API_KEY ?? "",
    };
    const runCli = settings.runner === "opencode" ? runOpencode : runClaude;
    const started = Math.floor(Date.now() / 1000);
    const prSlot = pr ? String(pr.number) : "(none: a local scan of a branch)";
    say("the scan:");
    const runChecked = async (options) => {
      const answer = await runCli(options);
      refuseAbove(work, "added while the CLI ran, where it may have loaded", env);
      return answer;
    };
    const scanned = await runChecked({
      cli,
      checkout,
      input,
      work,
      settings,
      keys,
      started,
      sleep,
      schema: SCAN_SCHEMA,
      text: prompt({ repo, pr: prSlot, input, opencode: settings.runner === "opencode" }),
    });
    if (running.interrupted) return EXIT.INCOMPLETE;
    const candidates = collectCandidates(scanned);
    fs.writeFileSync(
      path.join(input, "candidates.json"),
      `${JSON.stringify(candidates, null, 2)}\n`,
    );
    say(`the scan found ${candidates.findings.length} candidate findings`);
    let verified = null;
    if (candidates.findings.length > 0) {
      say("the verification:");
      verified = await runChecked({
        cli,
        checkout,
        input,
        work,
        settings,
        keys,
        started,
        sleep,
        schema: VERIFY_SCHEMA,
        text: prompt({
          repo,
          pr: prSlot,
          input,
          verify: true,
          candidates: candidates.findings.length,
          opencode: settings.runner === "opencode",
        }),
      });
    }
    let workReal = null;
    try {
      workReal = fs.realpathSync(work);
    } catch {
      // the logical path only
    }
    const localPaths = [...new Set([work, workReal].filter(Boolean))];
    const results = scrubLocalPaths(applyVerification(candidates, verified), localPaths);
    if (running.interrupted) return EXIT.INCOMPLETE;
    const cov = coverage({ run, base, head });
    Object.assign(result, {
      completed: true,
      findings: results.findings,
      excluded_findings: results.excluded_findings ?? [],
      analysis_summary: results.analysis_summary,
      filtering_summary: results.filtering_summary,
      coverage: { ...cov, files_reviewed: results.analysis_summary.files_reviewed },
    });
    result.eligible = ineligible.length === 0;
    result.finished = new Date().toISOString();
    const n = results.findings.length;
    say();
    say(
      `Local security scan: completed, ${n === 0 ? "no findings" : `${n} ${n === 1 ? "finding" : "findings"}`}`,
    );
    for (const f of results.findings) say(findingLine(f));
    if (results.filtering_summary.total_original_findings > 0)
      say(
        `The scan found ${results.filtering_summary.total_original_findings} candidates; the verification kept ${results.filtering_summary.kept_findings}.`,
      );
    for (const line of coverageNotes(result)) say(line);
    say(
      result.eligible
        ? `${ELIGIBLE}.`
        : `Not eligible to stand in: ${ineligible.map((r) => oneLine(r)).join("; ")}.`,
    );
    write();
    say(`result file: ${out}`);
    return n === 0 ? EXIT.CLEAN : EXIT.FINDINGS;
  } catch (e) {
    // An interrupt has written the incomplete result and exits on its own;
    // do not overwrite its reason with the CLI's exit.
    if (running.interrupted) return EXIT.INCOMPLETE;
    const failed = e instanceof Incomplete ? e.message : `unexpected error: ${e?.stack ?? e}`;
    const reason = `${failed}${noSpaceHint(failed, env)}`;
    sayError(reason);
    result.completed = false;
    result.eligible = false;
    result.error = scrubLocalPaths(reason, [work].filter(Boolean));
    result.finished = new Date().toISOString();
    try {
      // Without --out, a scan that stopped before it knew its head (a bad
      // option, no repository) has no result file to name.
      if (out) {
        write();
        say(`result file: ${out}`);
      }
    } catch {
      // the error above is the news
    }
    say("The scan did not complete.");
    return EXIT.INCOMPLETE;
  } finally {
    running.work = null;
    running.abort = null;
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

// What the command says of an eligible result, and the comment with it:
// eligible on a condition the result cannot show, the hosted scan's two
// attempts.
const ELIGIBLE =
  "Eligible to stand in for the hosted scan on this head, if the hosted scan twice failed to complete on this head";

export function coverageNotes(result) {
  const notes = [];
  const c = result.coverage ?? {};
  const unread = c.not_inspected ?? [];
  if (unread.length) {
    const named = unread
      .slice(0, 20)
      .map((f) => `\`${f}\``)
      .join(", ");
    notes.push(
      `Not inspected (no text diff, so the scanner read no content): ${named}${unread.length > 20 ? ` and ${unread.length - 20} more` : ""}. Review those files by hand.`,
    );
  }
  if (isInt(c.files_reviewed) && isInt(c.text_files) && c.files_reviewed < c.text_files)
    notes.push(
      `The scanner reports reading ${c.files_reviewed} of the ${c.text_files} changed files with a text diff; the rest may not have been looked at.`,
    );
  return notes;
}

// ---------------------------------------------------------------------------
// post: one comment with a result on its pull request.

// The kinds the public-content check names, as the workflow's pc_kinds
// reports them: an unknown kind is replaced, so a check cannot echo text.
const KNOWN_KINDS = [
  "a claude.ai link",
  "a Claude-Session trailer",
  "a project attribution marker",
  "a session or thread ID",
  "a local or project-storage path",
  "a bydradev or bydraio repository outside the public list",
  "a bydradev repository outside the public list",
  "an email address other than a noreply one",
  "a Signed-off-by line other than the public footer",
  "a private repository name",
];
export const kindsOf = (out) =>
  [
    ...new Set(
      String(out)
        .split("\n")
        .map(
          (l) => l.match(/^::error title=Public repository content::.*, line [0-9]+: (.+)$/)?.[1],
        )
        .filter(Boolean)
        .map((k) => (KNOWN_KINDS.includes(k) ? k : "a detail the check rules out")),
    ),
  ].sort();

// A revision's public-content check run on text: { status: 0 | 1 | 2,
// kinds, why }, as the workflow's pc_check; status 0 also when the revision
// has none. post runs the default branch's.
export function publicContentCheck({ run, base, text, env = process.env }) {
  let found = null;
  for (const f of [
    ".github/scripts/public-content.mjs",
    ".github/scripts/check_public_content.py",
  ]) {
    const entry = lsTree(run, base, [f])[0];
    if (!entry) continue;
    if (entry.type !== "blob" || (entry.mode !== "100644" && entry.mode !== "100755"))
      return { status: 2, why: `${f} there is not a regular file` };
    found = { f, oid: entry.oid };
    break;
  }
  if (!found) return { status: 0, none: true };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "security-scan-local-post-"));
  try {
    const check = path.join(dir, `public-content-check.${found.f.split(".").at(-1)}`);
    fs.writeFileSync(check, run(["cat-file", "blob", found.oid], { raw: true }));
    const file = path.join(dir, "text.md");
    fs.writeFileSync(file, text);
    const interp = check.endsWith(".py")
      ? [tool("python3"), ["-I", check]]
      : [process.execPath, [check]];
    const r = spawnSync(interp[0], [...interp[1], `--text=${file}`], {
      cwd: dir,
      env: {
        PATH: childPath(env.PATH),
        ...(env.PRIVATE_REPO_NAMES ? { PRIVATE_REPO_NAMES: env.PRIVATE_REPO_NAMES } : {}),
      },
      encoding: "utf8",
      timeout: 30000,
    });
    if (r.status === 0) return { status: 0 };
    if (r.status === 1) {
      const kinds = kindsOf(r.stdout);
      return kinds.length
        ? { status: 1, kinds }
        : { status: 2, why: "exit 1 without naming a line it found" };
    }
    return {
      status: 2,
      why: r.error?.code === "ETIMEDOUT" ? "it ran past 30 seconds" : `exit ${r.status}`,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// JSON for the comment: JSON.stringify escapes C0 controls in strings but
// leaves DEL and C1 as they are, so those are escaped here.
const commentJson = (value) =>
  JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

// The comment for a completed result. Eligibility is worked out from the
// reasons the result records, not taken from its eligible field.
export function commentBody(result) {
  const n = result.findings.length;
  const eligible = result.ineligible.length === 0;
  const lines = [
    COMMENT_MARKER,
    `### Local security scan: completed, ${n === 0 ? "no findings" : `${n} ${n === 1 ? "finding" : "findings"}`}`,
    "",
    `This scan ran outside GitHub Actions, with \`${SELF}\` from the kit; it is not the hosted \`security-scan\` check, which it neither re-runs nor changes, and it is not that check's record.`,
    "",
    eligible
      ? "**Eligible to stand in** for the hosted scan on this head, if the hosted scan twice failed to complete on this head, under the stand-in rule in the kit's setup guide. The `security-scan` check stays red, and merging stays the operator's decision."
      : `**Not eligible to stand in** for the hosted scan: ${result.ineligible.map((r) => clean(r, 300)).join("; ")}.`,
    "",
    `- Head: \`${result.head}\``,
    `- Base: \`${clean(result.base.ref, 200)}\` at \`${result.base.commit}\``,
    `- SHA-256 of the scanned diff: \`${result.diff_sha256}\``,
    `- Kit: lock ref \`${clean(result.kit?.lock_ref ?? "none", 64)}\`${result.kit?.lock_dirty ? " (dirty)" : ""}; command SHA-256 \`${clean(result.kit?.command_sha256 ?? "unknown", 64)}\`${result.kit?.command_is_default_copy ? ", the default branch's copy" : ", not the default branch's copy"}`,
    `- CLI: ${clean(`${result.cli?.name} ${result.cli?.version ?? "(unknown version)"}`, 100)} (the kit pins ${clean(result.cli?.pinned ?? "none", 50)}; checksum: ${clean(result.cli?.checksum, 100)}; ${clean(result.cli?.platform, 50)})`,
    `- Model: \`${clean(result.settings?.model, 100)}\` on ${clean(result.settings?.provider, 50)}, effort ${clean(result.settings?.effort || "the CLI default", 50)}, at most ${clean(result.settings?.max_turns, 10)} turns, runner ${clean(result.settings?.runner, 50)}`,
    `- Scanned from ${clean(result.started, 40)} to ${clean(result.finished, 40)}`,
  ];
  const paths = (list) =>
    list
      .slice(0, 20)
      .map((p) => `\`${clean(p, 200)}\``)
      .join(", ");
  if (result.case_variants_removed?.length)
    lines.push(
      `- Removed from the checkout as case or Unicode variants of names the hosted scan removes (it would not): ${paths(result.case_variants_removed)}`,
    );
  if (result.nested_claude_removed?.length)
    lines.push(
      `- Removed from the checkout as \`.claude\` directories below the top level, which the hosted scan keeps: ${paths(result.nested_claude_removed)}`,
    );
  lines.push(
    "",
    "Before posting, the command checked the head, the base, the hosted scan's rule for a base that moved, and the SHA-256 of the diff against the pull request and the repository, and that it and its public-content check (when the default branch ships one) are the default branch's as GitHub has it, with a base other than that branch never eligible. The rest (what else made it eligible or not, the settings, the CLI and the findings) is reported by the person who ran it.",
  );
  if (n > 0) lines.push("", ...result.findings.slice(0, 30).map((f) => findingLine(f)));
  if (n > 30) lines.push(`- and ${n - 30} more, in the structured result below`);
  if (result.filtering_summary?.total_original_findings > 0)
    lines.push(
      "",
      `The scan found ${result.filtering_summary.total_original_findings} candidate ${result.filtering_summary.total_original_findings === 1 ? "finding" : "findings"}; a separate verification run kept ${result.filtering_summary.kept_findings}.`,
    );
  const notes = coverageNotes(result).map((l) => oneLine(l));
  if (notes.length) lines.push("", ...notes);
  const structured = (r) => {
    const { kind, format, ...rest } = r;
    return commentJson({ kind, format, ...rest, eligible });
  };
  const tail = (json) => [
    "",
    "<details><summary>Structured result</summary>",
    "",
    "````json",
    json,
    "````",
    "",
    "</details>",
  ];
  let body = [...lines, ...tail(structured(result))].join("\n");
  if (body.length > 60000) {
    // Each model-written string, at any depth, cut as the inline comments
    // cut it.
    const cut = (v) =>
      typeof v === "string"
        ? v.slice(0, 1500)
        : Array.isArray(v)
          ? v.map(cut)
          : v && typeof v === "object"
            ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)]))
            : v;
    const smaller = {
      ...result,
      findings: cut(result.findings),
      excluded_findings: cut(result.excluded_findings ?? []),
    };
    body = [
      ...lines,
      "",
      "The findings' text fields longer than 1,500 characters are cut below to fit one comment; the full text is in the result file.",
      ...tail(structured(smaller)),
    ].join("\n");
  }
  if (body.length > 65000)
    fail("the result is too long for one comment; read it from the result file instead");
  return `${body}\n`;
}

// A result file's fields that post uses, as a scan writes them; anything
// else is refused before it reaches an API path or the comment.
function checkResultFile(result) {
  if (result?.kind !== RESULT_KIND || result.format !== 1)
    fail("that file is not a local security scan's result");
  if (result.completed !== true) fail("the scan did not complete, so there is no result to post");
  if (result.pr === null || result.pr === undefined)
    fail("the scan was not of a pull request (--pr), so there is nowhere to post it");
  const problems = [];
  if (!isRepoName(result.repo)) problems.push("repo");
  if (!Number.isSafeInteger(result.pr) || result.pr < 1) problems.push("pr");
  if (!isCommit(result.head)) problems.push("head");
  if (!isCommit(result.base?.commit) || !isBranch(result.base?.ref)) problems.push("base");
  if (!isCommit(result.default_branch?.commit) || !isBranch(result.default_branch?.ref))
    problems.push("default_branch");
  if (typeof result.diff_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(result.diff_sha256))
    problems.push("diff_sha256");
  if (!Array.isArray(result.ineligible) || !result.ineligible.every((r) => typeof r === "string"))
    problems.push("ineligible");
  if (!Array.isArray(result.findings)) problems.push("findings");
  if (problems.length)
    fail(
      `the result file's ${problems.join(", ")} ${problems.length === 1 ? "is" : "are"} not as a scan writes them`,
    );
}

export async function post(argv, { cwd = process.cwd(), env = process.env } = {}) {
  let work = null;
  try {
    const opts = parseArgs(argv, ["result"], ["dry-run"]);
    if (!opts.result) fail("post needs --result <file>, the file a scan wrote");
    let result;
    try {
      result = JSON.parse(fs.readFileSync(path.resolve(cwd, opts.result), "utf8"));
    } catch (e) {
      fail(`could not read the result file: ${e.message}`);
    }
    distrustCheckout(cwd);
    checkResultFile(result);
    const repoDir = trustedRepository(cwd);
    if (!gitSupported(git(cwd, ["--version"])))
      fail("posting needs git 2.41 or later, for git --attr-source (Git 2.41.0's release notes)");
    readRepositoryConfig(repoDir);
    work = fs.mkdtempSync(path.join(workRoot(env), "security-scan-local-post-"));
    distrust(work);
    // post runs its children synchronously, so an interrupt from the
    // terminal (which reaches gh too) ends the child, and the failure below
    // says what to check, then finally removes the working files. The
    // signal handler runs only after post has returned.
    const run = scratchRepo(repoDir, work);
    // What this command trusts comes from the repository, never from the
    // result file alone, before anything the result names is printed as a
    // command or run: the repository is origin's, its default branch is the
    // one GitHub names, and the copy and the public-content check are
    // those at that branch's tip as origin's ref holds it here.
    const originRepo = repoFromUrl(
      git(repoDir, ["config", "--get", "remote.origin.url"], { ok: true }) ?? "",
    );
    if (!originRepo || originRepo.toLowerCase() !== result.repo.toLowerCase())
      fail(
        `the result's repository ${result.repo} is not origin's, ${originRepo ?? "not a GitHub repository"}; post from a checkout of the repository it scanned`,
      );
    const { tip, why } = readDefaultBranchTip(result.repo);
    if (!tip)
      fail(
        `${why}, so the default branch this command trusts cannot be checked; nothing is posted`,
      );
    const defaultBranch = tip.name;
    if (result.default_branch.ref !== defaultBranch)
      fail(
        `the result's default branch ${result.default_branch.ref} is not the repository's, ${defaultBranch}; scan again`,
      );
    const defaultTip = git(
      repoDir,
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${defaultBranch}^{commit}`],
      { ok: true },
    );
    if (!defaultTip) fail(`there is no origin/${defaultBranch} here; fetch it and post again`);
    if (defaultTip !== tip.oid)
      fail(
        `origin/${defaultBranch} here is ${defaultTip.slice(0, 12)}, but GitHub's ${defaultBranch} is ${tip.oid.slice(0, 12)}: fetch ${defaultBranch} and post again, so the copy and the check are the branch's as it stands`,
      );
    // The default branch's copy, as it stands, and the one the scan ran.
    const selfSha = sha256(fs.readFileSync(fileURLToPath(import.meta.url)));
    const tipCopy = selfAt(run, defaultTip);
    const recorded = result.kit?.command_sha256;
    if (tipCopy !== selfSha) {
      if (recorded && recorded !== selfSha && tipCopy === recorded)
        fail(
          `origin/${defaultBranch} here still holds the copy the scan ran (${String(recorded).slice(0, 12)}), not this one (${selfSha.slice(0, 12)}): fetch ${defaultBranch}, then scan again with its copy. ${notDefaultCopy(result.repo, defaultBranch)}`,
        );
      fail(
        `${notDefaultCopy(result.repo, defaultBranch)}. If origin/${defaultBranch} here is older than GitHub's, fetch it first`,
      );
    }
    if (recorded !== selfSha)
      fail(
        `the command changed on ${defaultBranch} since the scan (the scan ran ${String(recorded ?? "an unrecorded copy").slice(0, 12)}, this copy is ${selfSha.slice(0, 12)}): scan again with this copy`,
      );
    const r = gh([
      "pr",
      "view",
      String(result.pr),
      "--repo",
      result.repo,
      "--json",
      "state,headRefOid,baseRefName,baseRefOid",
    ]);
    if (r.status !== 0)
      fail(
        `could not read pull request ${result.pr} with gh: ${(r.stderr || "").trim().slice(0, 200)}`,
      );
    const live = JSON.parse(r.stdout);
    if (live.state !== "OPEN")
      fail(
        `pull request ${result.pr} is ${String(live.state ?? "of unknown state").toLowerCase()}, not open, so the result is not posted`,
      );
    if (live.headRefOid !== result.head)
      fail(
        `the pull request's head moved to ${live.headRefOid} after this scan of ${result.head}; a result stands in only for the head it scanned, so scan again`,
      );
    if (live.baseRefName !== result.base.ref)
      fail(
        `the pull request's base is now ${live.baseRefName}, not ${result.base.ref}; scan again`,
      );
    // The hosted record step's rule: a base that moved since the scan
    // matters when it moved the merge base with the head.
    if (live.baseRefOid !== result.base.commit) {
      if (!isCommit(live.baseRefOid))
        fail(
          "gh did not give the pull request's base commit, so the scan cannot be checked against it",
        );
      const mbScanned = run(["merge-base", result.base.commit, result.head], { ok: true });
      const c = gh([
        "api",
        "--method",
        "GET",
        `repos/${result.repo}/compare/${live.baseRefOid}...${result.head}`,
        "--jq",
        ".merge_base_commit.sha",
      ]);
      const mbLive = c.status === 0 ? c.stdout.trim() : "none";
      if (!mbScanned || mbScanned !== mbLive)
        fail(
          `the base ${result.base.ref} moved to ${live.baseRefOid} after this scan diffed against ${result.base.commit}, and the pull request's diff changed with it; scan again`,
        );
    }
    // The diff the result names, from this repository.
    let diff;
    try {
      diff = writeInputs({
        run,
        base: result.base.commit,
        head: result.head,
        input: path.join(work, "input"),
      });
    } catch {
      fail(
        "the scanned commits are not in this repository, so the result's diff cannot be checked",
      );
    }
    if (diff !== result.diff_sha256)
      fail(
        `the result's diff SHA-256 is not that of the diff between its base and head (${diff}), so it is not posted`,
      );
    // The branch rule, from what post has checked, not only from the
    // reasons the result records: a base other than the default branch
    // stands in for nothing.
    if (
      result.base.ref !== defaultBranch &&
      !result.ineligible.some((r) =>
        r.startsWith(`the base ${result.base.ref} is not the default branch`),
      )
    )
      result.ineligible.push(
        `the base ${result.base.ref} is not the default branch, ${defaultBranch}, so it stands in for no hosted scan`,
      );
    const body = commentBody(result);
    // The default branch's public-content check, as the hosted scan holds
    // its text: run here, so from the branch this command trusts, never
    // the base's, which any writer can make.
    const check = publicContentCheck({ run, base: defaultTip, text: body, env });
    if (check.status === 1)
      fail(
        `the default branch's public-content check found in the comment ${check.kinds.join("; ")}, so it is not posted (the text stays in the result file)`,
      );
    if (check.status === 2)
      fail(
        `the default branch's public-content check could not run (${check.why}), so the comment is not posted`,
      );
    if (check.none)
      process.stderr.write(
        "the default branch ships no public-content check, so the comment goes as the hosted scan's would\n",
      );
    if (opts["dry-run"]) {
      process.stdout.write(body);
      say("(dry run: nothing posted)");
      return EXIT.CLEAN;
    }
    const file = path.join(work, "comment.json");
    fs.writeFileSync(file, JSON.stringify({ body }));
    const posted = gh([
      "api",
      "--method",
      "POST",
      `repos/${result.repo}/issues/${result.pr}/comments`,
      "--input",
      file,
      "--jq",
      ".html_url",
    ]);
    // gh stopped by a signal (an interrupt reaches it too) or failing may
    // still have posted the comment.
    if (posted.status !== 0)
      fail(
        `gh did not finish posting the comment (${posted.signal ? `stopped by ${posted.signal}` : (posted.stderr || "").trim().slice(0, 200)}); it may have been posted, so check the pull request for the comment before posting again`,
      );
    say(`posted: ${posted.stdout.trim()}`);
    return EXIT.CLEAN;
  } catch (e) {
    sayError(e instanceof Incomplete ? e.message : `unexpected error: ${e?.stack ?? e}`);
    return EXIT.INCOMPLETE;
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (first === "--help" || first === "-h") {
    const text = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
    say(
      text
        .slice(
          1,
          text.findIndex((l) => l.startsWith("import")),
        )
        .map((l) => l.replace(/^\/\/ ?/, ""))
        .join("\n"),
    );
    return EXIT.CLEAN;
  }
  if (first === "post") return post(rest);
  return scan(first === "scan" ? rest : process.argv.slice(2));
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  const crash = (e) => {
    sayError(`unexpected error: ${e?.stack ?? e}`);
    process.exit(EXIT.INCOMPLETE);
  };
  process.on("uncaughtException", crash);
  process.on("unhandledRejection", crash);
  // An interrupt stops the CLI, writes the result as not completed (when
  // the scan has a result file) and removes the working files.
  let interrupting = false;
  const interrupted = async (signal) => {
    if (interrupting) return;
    interrupting = true;
    running.interrupted = signal;
    const kids = [...children];
    for (const child of kids) child.kill("SIGTERM");
    sayError(`interrupted by ${signal}`);
    try {
      running.abort?.(`interrupted by ${signal}`);
    } catch {
      // the interrupt is the news
    }
    // Wait briefly for them to stop, then insist: a server slow to exit
    // must not keep the model key or the working directory.
    const gone = (child) =>
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => child.once("exit", resolve));
    await Promise.race([Promise.all(kids.map(gone)), realSleep(5)]);
    for (const child of kids)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.race([Promise.all(kids.map(gone)), realSleep(1)]);
    if (running.work) {
      try {
        fs.rmSync(running.work, { recursive: true, force: true });
      } catch {
        // a child still holds it: the next run's temporary directory
        // cleanup takes it, and the interrupt is still reported
      }
    }
    say("The scan did not complete.");
    process.exit(EXIT.INCOMPLETE);
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  main().then((code) => process.exit(code), crash);
}
