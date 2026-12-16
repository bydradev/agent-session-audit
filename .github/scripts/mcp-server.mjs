#!/usr/bin/env node
// The bots' only GitHub reads and writes, as an MCP server over stdio.
// Claude Code starts it from --mcp-config with the job token in this
// process's environment only; the model's own process and shell have none,
// and its Bash tool is denied, so every operation below is the whole list
// of what the model can do with the token. Mode "review" serves the pull
// request reviewer, mode "triage" the issue bot and the sweep.
//
// No dependencies: the MCP stdio transport is newline-delimited JSON-RPC.
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mode = process.argv[2];
const env = process.env;
// The job token comes from a file the workflow wrote for the runner user
// only (GH_TOKEN_FILE, outside the checkout); the server's configuration
// is passed inline, so the token must not be in it, and the model's own
// environment has GH_TOKEN blanked.
if (env.GH_TOKEN_FILE) env.GH_TOKEN = fs.readFileSync(env.GH_TOKEN_FILE, "utf8").trim();
const repo = env.GITHUB_REPOSITORY;
const LIMIT = 24000; // characters per tool result, under Claude Code's preview cut
const LABELS_ADD = ["bug", "feature", "chore", "P0", "P1", "P2", "P3", "triaged", "needs-operator"];
const LABELS_RESET = ["agent:approved"];
// needs-triage is removable (every triage ends by swapping it) but never
// added: applying it starts another run that cancels this one.
const LABELS_REMOVE = [...LABELS_ADD, "needs-triage"];
const STATE_LABELS = ["needs-triage", "triaged", "in-progress", "needs-operator"];
const digits = (s) => typeof s === "string" && /^[0-9]+$/.test(s);
const repoName = (s) =>
  typeof s === "string" &&
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s) &&
  !s.split("/").some((part) => /^\.+$/.test(part));
// A ref the model may name: the fetched base exactly (whatever characters
// its branch name has), or a plain name or sha from a conservative set.
const refName = (s) =>
  typeof s === "string" &&
  (s === `origin/${env.BASE}` ||
    (/^[A-Za-z0-9_./:-]+$/.test(s) && !s.startsWith("-") && !s.includes("..")));
// <ref>..<ref> or <ref>...<ref>, each side a ref as above.
const rangeArg = (s) => {
  if (typeof s !== "string") return false;
  const m = /^(.+?)(\.\.\.?)(.+)$/.exec(s);
  return Boolean(m) && refName(m[1]) && refName(m[3]);
};
const pathArg = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  !s.startsWith("-") &&
  !s.startsWith("/") &&
  !s.split("/").includes("..") &&
  !s.startsWith(".git/") &&
  s !== ".git";

function gh(args, input) {
  return execFileSync("gh", args, { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 }).trim();
}
function git(args) {
  return execFileSync("git", args, {
    cwd: env.GITHUB_WORKSPACE,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}
// A diff, patch or range-diff as the base's attributes give it. git reads
// .gitattributes from the working tree, the pull request's head, which
// could mark a file -diff or binary and so hide its change from the
// reviewer; --attr-source reads them from the base instead (git 2.41,
// RelNotes/2.41.0; the runner's ubuntu-24.04 image has 2.55, read
// 2026-10-23), so the head's own .gitattributes change is reviewed as
// content. diff and show run no external diff or textconv driver either;
// range-diff passes the attribute source to the git log it runs but not
// the two flags, so there a textconv driver would need the base's
// attributes and the runner's git config, neither of which a head sets.
function gitDiff(attrs, command, args) {
  return git([`--attr-source=${attrs}`, command, "--no-ext-diff", "--no-textconv", ...args]);
}
function getJson(path) {
  return JSON.parse(gh(["api", "--method", "GET", path]));
}
function getPage(path, page) {
  const sep = path.includes("?") ? "&" : "?";
  return getJson(`${path}${sep}per_page=100&page=${page}`);
}
// Projected listing (the fields the skills use and no more), paged by
// size: from a 0-based start index, as many items as fit under LIMIT, in
// the API's order (oldest first). next_start is the first item not
// returned, null at the end, so no item is ever dropped. A body that
// would not fit on a page of its own is cut with a marker naming the
// comment_body tool, which serves one comment in pages.
function paged(fetchPage, start, project) {
  const from = Number.isInteger(start) && start >= 0 ? start : 0;
  const items = [];
  let idx = from;
  let size = 120;
  let more = true;
  while (more) {
    const raw = fetchPage(Math.floor(idx / 100) + 1);
    more = raw.length === 100;
    const slice = raw.slice(idx % 100);
    if (slice.length === 0) break;
    for (const r of slice) {
      const item = project(r);
      // The item as it will print, nested two levels deep in the page.
      const printed = (it) => {
        const j = JSON.stringify(it, null, 1);
        return j.length + 2 * j.split("\n").length + 2;
      };
      let cost = printed(item);
      if (size + cost > LIMIT) {
        if (items.length > 0) return { start: from, count: items.length, next_start: idx, items };
        if (typeof item.body === "string") {
          const marker = item.id
            ? `\n[body cut; read it whole with comment_body, id ${item.id}${item.state !== undefined ? ", kind review" : ""}]`
            : "\n[body cut]";
          const room = LIMIT - size - (cost - item.body.length) - marker.length - 40;
          item.body = item.body.slice(0, Math.max(room, 0)) + marker;
          cost = printed(item);
        }
      }
      items.push(item);
      size += cost;
      idx += 1;
    }
  }
  return { start: from, count: items.length, next_start: more ? idx : null, items };
}
const listing = (path, start, project) => paged((page) => getPage(path, page), start, project);
const startProp = {
  start: {
    type: "integer",
    description: "index of the first item, 0-based; pass next_start to continue",
  },
};
// One comment whole, in pages: an issue comment (a report or triage plan),
// an inline review comment, or (review mode, this pull request) a review's
// summary body. With screen, the write-access rule below applies.
function commentBody(path, id, page, screen = false) {
  if (!Number.isInteger(id) || id <= 0) return fail("id must be a positive integer");
  const c = getJson(`${path}/${id}`);
  if (!ofThisRepo(c)) return fail(MOVED(`comment ${id}`));
  const item = {
    ...commentFields(c),
    created_at: c.created_at ?? c.submitted_at,
    state: c.state,
    path: c.path,
    line: c.line ?? c.original_line,
  };
  const reason = screen && withheldReason(c.user);
  return text(
    reason ? { ...item, body: null, withheld: `${reason}; the body is not shown` } : item,
    page,
  );
}
const commentFields = (c) => ({
  id: c.id,
  author: c.user && c.user.login,
  author_type: c.user && c.user.type,
  created_at: c.created_at,
  body: c.body,
});
const inlineFields = (c) => ({
  ...commentFields(c),
  path: c.path,
  line: c.line ?? c.original_line,
  in_reply_to_id: c.in_reply_to_id ?? null,
});

// Text longer than LIMIT is served in pages of LIMIT characters, each
// headed by its number and the count, so nothing is silently dropped;
// listings page by item count instead and are built under LIMIT.
// The page count of a text and the page a call for page is served, as
// text() pages it.
function paging(value, page) {
  const s = typeof value === "string" ? value : JSON.stringify(value, null, 1);
  const pages = Math.max(1, Math.ceil(s.length / LIMIT));
  return { s, pages, p: Number.isInteger(page) && page > 0 ? Math.min(page, pages) : 1 };
}
function text(value, page) {
  const { pages, p } = paging(value, page);
  let { s } = paging(value, page);
  if (s.length > LIMIT) {
    const next = p < pages ? `pass page: ${p + 1} for the next` : "the last";
    s =
      `[page ${p} of ${pages}, ${LIMIT} characters each; ${next}]\n` +
      s.slice((p - 1) * LIMIT, p * LIMIT);
  }
  return { content: [{ type: "text", text: s }] };
}
const pageProp = { page: { type: "integer", description: "page of a long text, 1-based" } };
const isPr = (i) => Boolean(i && i.pull_request);
function fail(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// What this run has posted, against its per-run limits. With STATE_FILE
// set (outside the checkout, where the model cannot write), the counts
// outlive this process: OpenCode carries a run on after Go's capacity
// refusal in a new CLI process, which starts a new server.
// closed, once set, means a text held a private repository name.
const runState = { report: false, inline: 0, issues: 0, comment: false };
// Replaced whole: a reader sees the old state or the new one, never a write
// cut short by a kill.
function writeState() {
  if (!env.STATE_FILE) return;
  const temp = `${env.STATE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(runState) + "\n");
  fs.renameSync(temp, env.STATE_FILE);
}
if (env.STATE_FILE && fs.existsSync(env.STATE_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(env.STATE_FILE, "utf8"));
    if (!saved || typeof saved !== "object" || Array.isArray(saved))
      throw new Error("not an object");
    Object.assign(runState, saved);
  } catch {
    // A cut or empty file is the safe case: nothing is taken as posted, and
    // what the run writes is withheld.
    runState.closed = true;
    process.stderr.write(
      `agent-kit: the run state file ${env.STATE_FILE} could not be read; the run is treated as closed\n`,
    );
    writeState();
  }
}
function record(change) {
  Object.assign(runState, change);
  writeState();
}

// The repository's public-content check, for a public repository that ships
// one (.github/scripts/public-content.mjs or check_public_content.py): the
// workflow installs the base or default branch's copy root-owned and names
// it in PUBLIC_CONTENT_CHECK, never the head's. Every text a tool posts is
// checked first and refused when the check finds something, or when it
// cannot run (a configured check fails closed). Unset, posts go as before.
// The check gets only PATH and PRIVATE_REPO_NAMES (read from a file the
// runner user alone can read, like the token), never GH_TOKEN, and its
// output never reaches the model: a refusal names the line and one of the
// kinds the kit recognizes, so a check that printed what it matched
// could not repeat it through the model. A private repository name is the
// exception: the names are a secret the model never sees, so a refusal
// that said which line held one, or let the model try again, would let it
// confirm guesses one post at a time. A text holding one is refused with
// no detail, and the run posts nothing more.
const privateRepoNames = env.PRIVATE_REPO_NAMES_FILE
  ? fs.readFileSync(env.PRIVATE_REPO_NAMES_FILE, "utf8").trim()
  : "";
const CONTENT_KINDS = new Set([
  "a claude.ai link",
  "a Claude-Session trailer",
  "a project attribution marker",
  "a session or thread ID",
  "a local or project-storage path",
  "a bydradev or bydraio repository outside the public list",
  "a bydradev repository outside the public list",
  "an email address other than a noreply one",
  "a Signed-off-by line other than the public footer",
]);
const CONTENT_FINDING = /^::error title=Public repository content::.*, line ([0-9]+): (.+)$/;
const CONTENT_SHOWN = 10;
const PRIVATE_NAME = "a private repository name";
const POSTS_CLOSED =
  "the repository's public-content check found something this run may not post, so nothing was posted, and this run posts nothing more; the operator has to look at the job";
// Why the texts must not be posted, or null. texts: [[label, text], ...].
function contentProblem(texts) {
  if (runState.closed) return POSTS_CLOSED;
  const check = env.PUBLIC_CONTENT_CHECK;
  if (!check) return null;
  const cannot = (why) => {
    // To the job log as well, where the operator can find it.
    process.stderr.write(`agent-kit: the public-content check could not run (${why})\n`);
    return `the repository's public-content check could not run (${why}), so nothing was posted; a configured check that cannot run refuses every post, and the operator has to look at it`;
  };
  if (!fs.existsSync(check)) return cannot("it is not installed");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-kit-content-"));
  try {
    const found = [];
    // Each text as given, and again without zero-width characters (U+200B
    // to U+200D, U+2060, U+FEFF) when it holds any, so neither the model
    // nor the server's own word joiners (post_report's neutralising) can
    // hide an address, a link or a name behind one. Removing them can also
    // join text into a form the check lets through (a URL's user
    // information), so the text as given is always checked too.
    const zeroWidth = new RegExp("[\\u200b-\\u200d\\u2060\\ufeff]", "g");
    const versions = texts.flatMap(([label, value]) => {
      const bare = value.replace(zeroWidth, "");
      return bare === value
        ? [[label, value]]
        : [
            [label, value],
            [label, bare],
          ];
    });
    for (const [label, value] of versions) {
      const file = path.join(dir, "text");
      fs.writeFileSync(file, value, { mode: 0o600 });
      const python = check.endsWith(".py");
      const r = spawnSync(
        python ? "python3" : process.execPath,
        [...(python ? ["-I"] : []), check, `--text=${file}`],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 30000,
          maxBuffer: 16 * 1024 * 1024,
          env: {
            PATH: env.PATH || "/usr/bin:/bin",
            ...(privateRepoNames ? { PRIVATE_REPO_NAMES: privateRepoNames } : {}),
          },
        },
      );
      if (r.status === 0) continue;
      if (r.status !== 1)
        return cannot(r.error ? r.error.code || "error" : r.signal || `exit ${r.status}`);
      const hits = (r.stdout || "")
        .split(/\r?\n/)
        .map((l) => CONTENT_FINDING.exec(l))
        .filter(Boolean);
      // Exit 1 without a line it locates: a finding of another format, or
      // a crash (Node exits 1 on an uncaught error). Either way, unposted.
      if (hits.length === 0) return cannot("exit 1 without naming a line it found");
      if (hits.some(([, , kind]) => kind === PRIVATE_NAME)) {
        record({ closed: true });
        process.stderr.write(
          "agent-kit: a text held a private repository name, so this run posts nothing more\n",
        );
        return POSTS_CLOSED;
      }
      for (const [, line, kind] of hits)
        found.push(
          `${label} line ${line}: ${CONTENT_KINDS.has(kind) ? kind : "a detail the check rules out"}`,
        );
    }
    if (found.length === 0) return null;
    // A finding in both versions of a text is one finding.
    found.splice(0, found.length, ...new Set(found));
    const shown = found.slice(0, CONTENT_SHOWN).join("; ");
    const more = found.length > CONTENT_SHOWN ? `; and ${found.length - CONTENT_SHOWN} more` : "";
    return (
      `the repository's public-content check found ${found.length} problem(s), so nothing was posted: ${shown}${more}. ` +
      "Reword those lines according to this repository's public-content policy and post again. The check withholds the matched text."
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- review mode ----------
const pr = env.PR;
const INLINE_LIMIT = 40; // inline findings per run; the report carries the rest
const ISSUE_LIMIT = 5; // backlog issues per run; the report names the rest
// This pull request's filed issues by finding ID, read once per run from
// the issues this repository's bot opened, open or closed (the operator
// may have closed one as not planned), and kept current as the run files.
let filedByFinding = null;
const FINDING_ID = /^R[0-9]+-[0-9]+$/;
const SIZES = ["S (one session)", "M (one PR, several sessions)", "L (needs a phased plan)"];
// The hidden line an issue the reviewer filed carries: which pull request
// and finding it came from, so a later round does not file it again.
const issueMarker = (finding) => `<!-- pr-review finding ${repo}#${pr} ${finding} -->`;
// The finding IDs whose markers for this pull request a body carries.
const findingIdsIn = (body) =>
  [...body.matchAll(/<!-- pr-review finding ([^ ]+) (R[0-9]+-[0-9]+) -->/g)]
    .filter((m) => m[1] === `${repo}#${pr}`)
    .map((m) => m[2]);
// GitHub notifies whoever a comment or issue @mentions (a team too, as
// @org/team), and nothing the model posts should notify anyone: text the
// run was steered by, or a mistake, would page people from this
// repository. GitHub finds mentions in the rendered text (the open-source
// html-pipeline's MentionFilter, read 2026-10-29), where emphasis markup
// is gone, character references are decoded (in raw HTML a numeric one
// needs no semicolon) and a link before an @ ends a text node. So every
// @, written as itself or as a character reference (&#64;, &#x40;,
// &commat;, or the first two without the semicolon), gets a zero-width
// space after it, as Renovate does in the release notes it posts
// (lib/util/markdown.ts, sanitizeMarkdown, read 2026-10-29): the text
// reads the same, and no login follows an @ directly. Addresses, code,
// URLs and suggestion blocks get it too. No block is left as written:
// picking out the ones GitHub is sure to render as code means following
// its parser, a reading that falls out of step with it leaves a mention
// live, and the reviewer is not asked for suggestions.
const MENTION = /(@|&#0*64(?![0-9]);?|&#[xX]0*40(?![0-9A-Fa-f]);?|&commat;)/g;
const noMentions = (t) => t.replace(MENTION, "$1\u200b");
// The model's text in a filed issue, kept from forging the form's
// structure: no HTML comment (a dedupe marker is one) and no heading, and
// kept from notifying anyone (noMentions, last, so that what the stripping
// joins, such as "&#6<!---->4;login", is quieted too).
// Comment openers and both closers ("-->" and "--!>") are stripped until
// nothing changes, so "<!<!---->" cannot rebuild one. Headings are
// escaped in every form GitHub renders: an ATX "#" after any indent,
// quote or list marker, a setext underline ("---" or "===" under a line,
// quoted or indented too), and an <h1> to <h6> tag.
function unforged(t) {
  let out = t;
  for (let prev; prev !== out;) {
    prev = out;
    out = out.replace(/<!--|--!?>/g, "");
  }
  return out
    .replace(/^([ \t>*+\-0-9.)]*)#/gm, "$1\\#")
    .replace(/^([ \t>]*)(=+|-+)([ \t]*)$/gm, "$1\\$2$3")
    .replace(/<(\/?h[1-6])/gi, "&lt;$1");
}
const plain = (t) => noMentions(unforged(t));
// The body of a filed issue in the Task form's layout (its headings, as
// GitHub renders a submitted form), for the operator, who adds needs-triage
// to have it planned or closes it: its author is github-actions[bot], and
// issue-triage.yml triages such an issue only once someone with write
// access adds needs-triage, vouching for its text, so it is labelled
// needs-operator, not needs-triage. Under a fixed line the
// model cannot change: the reviewer wrote the text after reading the pull
// request's conversation, which people without write access can add to,
// so it is unverified until the operator checks.
function taskBody({ outcome, acceptance, references, out_of_scope, size, finding }) {
  const banner =
    `> Filed by the automated review of #${pr} (finding ${finding}, head \`${env.HEAD_SHA}\`), outside that pull request's scope. ` +
    "The text below is the reviewer's, written after reading the pull request and its conversation, which people without write access can comment on: verify the finding before approving work on it.";
  const sections = [
    ["Outcome", plain(outcome)],
    ["Acceptance criteria", plain(acceptance)],
    ["References", references ? plain(references) : "_No response_"],
    ["Out of scope", out_of_scope ? plain(out_of_scope) : "_No response_"],
    ["Size", size || "_No response_"],
  ];
  return `${banner}\n\n${sections.map(([h, b]) => `### ${h}\n\n${b.trim() || "_No response_"}`).join("\n\n")}\n\n${issueMarker(finding)}\n`;
}
// The base this run diffs against, fixed when the run started: a retarget
// during the run would otherwise mix diffs against two bases, and stale()
// refuses to post after one.
function prBase() {
  return env.BASE;
}
// Why a write must be refused now, or null. A head pushed since the
// checkout was not reviewed. A base that moved (a push to the base branch
// raises no pull request event) matters only when it changes the diff
// this run read: the pull request's diff is the three-dot diff from the
// merge base, so a base push that leaves the merge base alone (the usual
// merge of another pull request) leaves the reviewed diff exact, while a
// retarget, a force-push of the base or a base that now contains part of
// the head does not. A report or inline comment on a changed diff would
// describe a change the run never saw, so the run ends without one.
function stale() {
  const p = getJson(`repos/${repo}/pulls/${pr}`);
  // No event cancels the run when the pull request closes or goes back
  // to draft, and a review of either is not wanted: a reopened or
  // readied pull request gets its own run.
  if (p.state !== "open")
    return `the pull request is now ${p.merged ? "merged" : "closed"}; nothing posted`;
  if (p.draft)
    return "the pull request was converted to a draft; nothing posted, it is reviewed when marked ready";
  if (p.base.ref !== env.BASE)
    return `the pull request was retargeted from ${env.BASE} to ${p.base.ref} after this run started; nothing posted, it needs a run against the new base`;
  if (p.head.sha !== env.HEAD_SHA)
    return `the pull request's head moved to ${p.head.sha} after this run checked out ${env.HEAD_SHA}; nothing posted, the new head needs its own run`;
  let local = "";
  try {
    local = git(["rev-parse", `origin/${p.base.ref}`]).trim();
  } catch {
    return `the pull request's base is now ${p.base.ref}, which this run did not fetch; nothing posted`;
  }
  if (p.base.sha === local) return null;
  const reviewed = git(["merge-base", local, "HEAD"]).trim();
  const live = getJson(`repos/${repo}/compare/${p.base.sha}...${env.HEAD_SHA}`).merge_base_commit
    .sha;
  if (reviewed !== live)
    return `the base ${p.base.ref} moved to ${p.base.sha} after this run diffed against ${local}, and the pull request's diff changed with it; nothing posted, the pull request needs a run against the new base`;
  return null;
}
function hasCommit(ref) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: env.GITHUB_WORKSPACE,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}
// The base commit a report this server posted recorded, from its own
// Base reviewed line, or null. post_report writes the four reviewed lines
// as one block directly before the run marker, so that block is read, and
// no line elsewhere in the body (the model's text, which a server from
// before that posted unneutralised). A report from before #132 has no
// such block unless the model wrote its lines last; its server accepted
// exactly one line starting "Base reviewed:" (lines split on "\n" alone),
// and only with the base the run diffed against, so that one line is read.
const SERVER_BLOCK =
  /\n\nCloses reviewed: [^\n]*\nBase reviewed: [^\s]+ at ([0-9a-f]{40})\nTitle reviewed: [^\n]*\nHead reviewed: [0-9a-f]{40}\n\n<!-- pr-review run [0-9]+\.[0-9]+ -->\n?$/;
function reportBase(body) {
  const block = SERVER_BLOCK.exec(body);
  if (block) return block[1];
  const lines = body.split("\n").filter((l) => l.startsWith("Base reviewed:"));
  const one = lines.length === 1 && /^Base reviewed: \S+ at ([0-9a-f]{40})$/.exec(lines[0]);
  return one ? one[1] : null;
}
// A base commit gone from the checkout (the base branch force-pushed, or
// merged and deleted) is fetched by sha, but only one a report this
// server posted on this pull request (by github-actions[bot], with
// post_report's run marker) recorded as its Base reviewed commit; since
// post_report writes only the base the run diffed against on that line
// (and before #132 accepted no other), that is a commit an earlier run
// had as its base, not one the model picked. GitHub served a commit no branch
// reaches but a refs/pull/<n>/head ref does when tested on 2026-10-22; one
// no ref reaches at all may be refused ("not our ref"). The job token
// goes to git through its environment only, as the workflow's fetches pass
// it, and nothing is written to .git/config or FETCH_HEAD.
function fetchReviewedBase(sha) {
  if (!/^[0-9a-f]{40}$/.test(sha))
    return "only a full 40-character sha can be fetched (pass the Base reviewed line's)";
  const posted = /\n<!-- pr-review run [0-9]+\.[0-9]+ -->\n?$/;
  let found = false;
  for (let page = 1; !found; page++) {
    const raw = getPage(`repos/${repo}/issues/${pr}/comments`, page);
    found = raw.some(
      (c) =>
        c.user &&
        c.user.login === "github-actions[bot]" &&
        posted.test(c.body || "") &&
        reportBase(c.body) === sha,
    );
    if (raw.length < 100) break;
  }
  if (!found) return "no report on this pull request names it as its Base reviewed commit";
  const auth = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString("base64");
  try {
    execFileSync(
      "git",
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "origin",
        sha,
      ],
      {
        cwd: env.GITHUB_WORKSPACE,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 120000,
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
        },
      },
    );
  } catch (e) {
    const said =
      String(e.stderr || "")
        .trim()
        .split("\n")
        .pop() || "no reason given";
    return `fetching it by sha failed (${said}; GitHub may no longer serve a commit no ref reaches)`;
  }
  return hasCommit(sha) ? null : "fetching it by sha did not bring it in";
}
// The issue numbers a pull request body closes, as the workflow's refs()
// reads them, so the server and the workflow agree on one list (a test
// runs one set of cases, ASCII and not, through both): grep -oiE with the
// pattern below, line by line, then its three seds, then this
// repository's own name dropped (case-insensitively), sorted and unique.
// refs() runs grep with LC_ALL=C, so whatever the runner's locale:
// \b's word characters are ASCII letters, digits and underscore (any
// other character before the keyword is a boundary), [[:space:]] is the
// six ASCII spaces (none crosses a line here), and -i folds ASCII letters
// only. Hence no u flag: with it, i would fold "ſ" to "s" and "K" (the
// Kelvin sign) to "k".
const CLOSING_REF =
  /(?<![A-Za-z0-9_])(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved):?[ \t\v\f\r]+(?:(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#|https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/)[0-9]+/gi;
function closingRefs(body) {
  const found = [];
  for (const line of String(body ?? "").split("\n"))
    for (const [m] of line.matchAll(CLOSING_REF)) {
      // The s flag: sed's "." matches a CR (or any character but the
      // newline it splits on), JavaScript's does not without it.
      let ref = m;
      const url = /^.*https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/([0-9]+)$/is.exec(ref);
      if (url) ref = `${url[1]}#${url[2]}`;
      else {
        const named = /^.*[ \t\v\f\r\n]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+)$/s.exec(ref);
        if (named) ref = named[1];
        else {
          const bare = /^.*[ \t\v\f\r\n]#([0-9]+)$/s.exec(ref);
          if (bare) ref = `#${bare[1]}`;
        }
      }
      if (ref.toLowerCase().startsWith(`${repo.toLowerCase()}#`)) ref = ref.slice(repo.length);
      found.push(ref);
    }
  return [...new Set(found)].sort();
}
const sameRefs = (a, b) => a.length === b.length && a.every((r, i) => r === b[i]);
// The four reviewed lines, which post_report writes itself from what the
// run read: the title and closing references the pr tool last served
// (kept in the state file), the base branch and commit this run diffed
// against, and the head it checked out. The model's text is kept as it
// wrote it, but neutralised so that no reader takes any of it for one of
// those lines or for the run marker: a "reviewed" after "closes", "base",
// "title" or "head", or a word ending in one ("database"), and any run of
// spaces (in any case) gets a word joiner
// (U+2060, which GitHub does not show) after its "r", unless it has one
// there already, and the "<" of every "<!--" becomes "&lt;", which
// GitHub shows as "<", so an unclosed comment cannot swallow what follows
// it. Both
// count a word written with zero-width characters between its letters
// (U+200B to U+200D, U+2060, U+FEFF) as the word, and such characters as
// spaces. Any other "reviewed" (a "Reviewed:" bullet, "unreviewed", a
// URL) is left as written. The readers look for "Closes reviewed:" and
// the other three, and for "<!-- pr-review", as written: the workflow's
// report check and its three skip steps (grep), fetchReviewedBase, and
// the pre-#132 report check; none drops a word joiner or decodes a
// character reference before it matches, and one that drops zero-width
// spaces (U+200B) first still finds neither. Neither change can make a
// new match: what is inserted holds no "<" and splits the one word all
// four lines share, and neutralising text twice changes nothing more.
const ZW = "[\\u200b-\\u200d\\u2060\\ufeff]*";
const spread = (word) => [...word].join(ZW);
const REVIEWED_WORD = new RegExp(
  `(?<=(?:${["closes", "base", "title", "head"].map(spread).join("|")})[\\s\\u200b-\\u200d\\u2060\\ufeff]*)r(?!\\u2060)(?=${ZW}${spread("eviewed")})`,
  "gi",
);
const COMMENT_OPEN = new RegExp(`<(?=${ZW}${spread("!--")})`, "gi");
const neutralised = (body) => body.replace(REVIEWED_WORD, "$&\u2060").replace(COMMENT_OPEN, "&lt;");
// The issue tools read this repository only. A closing reference to
// another repository's issue is named in the report as not read.
const NOT_READ =
  "post_report names it in Closes reviewed; say in the report that it was not read and its criteria are not checkable";
function repoOption(r) {
  if (r === undefined) return null;
  if (typeof r === "string" && r.toLowerCase() === repo.toLowerCase())
    return fail(
      `repo is not an option: ${repo} is this repository, the one the issue tools read; call again without repo`,
    );
  return fail(
    `repo is not an option: the issue tools read this repository only. An issue in another repository is not read: ${NOT_READ}`,
  );
}
// GitHub answers the URL of an issue transferred to another repository
// with a redirect to it there (REST API, "Get an issue", read 2026-10-29),
// so an issue or comment read by number or id must name this repository
// as its own, by its API URL or, failing that, its page URL. A reply that
// names neither is taken as this repository's: GitHub's issues, comments
// and reviews always carry repository_url, issue_url or pull_request_url.
function ofThisRepo(item) {
  const api = item && (item.repository_url ?? item.issue_url ?? item.pull_request_url);
  const page = item && item.html_url;
  const m =
    typeof api === "string"
      ? /\/repos\/([^/]+\/[^/]+?)(?:\/|$)/.exec(api)
      : typeof page === "string"
        ? /^https:\/\/[^/]+\/([^/]+\/[^/]+?)(?:\/|$)/.exec(page)
        : undefined;
  if (m === undefined) return true;
  return Boolean(m) && m[1].toLowerCase() === repo.toLowerCase();
}
const MOVED = (what) => `${what} is now in another repository (it was transferred) and is not read`;
// A listing's projection that refuses a comment of another repository,
// with what to do about it (why) after the refusal.
const ownComments = (project, why) => (c) => {
  if (!ofThisRepo(c)) throw new Error(`${MOVED(`comment ${c.id}`)}${why}`);
  return project(c);
};
// Who may put text in front of the reviewer and the triage bot. Anyone who
// can read the repository can comment on its pull requests and issues or
// open an issue, while the workflows admit only authors and actors with
// write access, and what the model reads shapes everything it posts. So a
// comment, review or inline comment, or a linked issue's title and body
// (review), or a comment on the triaged issue, another issue's title and
// body, or a title search or open_prs lists (triage), reaches the model
// only when its author has write access to this repository (admin or
// write; the permission field reports maintain as write, the same reading
// as the workflows' gates) or is a GitHub App (user type Bot), which only
// the account's owner or a repository admin can install; the triage bot's
// own plans are by github-actions[bot], an App. An issue github-actions[bot]
// opened is the exception (see vouchedText): its text may be the
// reviewer's (file_issue), written after reading a pull request's
// conversation, so read_issue, search and the review's issue tool show it
// only once the operator vouched for it. Every item is of this
// repository: no tool reads an issue or comment of another, where an App
// is anyone's and the job token cannot check access. Any other item keeps
// its place with its text withheld, so the model knows it is there; a
// failed lookup withholds too.
const access = new Map();
function withheldReason(user) {
  if (!user || typeof user.login !== "string") return "the author is unknown";
  if (user.type === "Bot") return null;
  const login = user.login;
  if (!access.has(login)) {
    let reason = "the author's access could not be checked";
    // A login is letters, digits and dashes; a managed user's (Enterprise
    // Managed Users) adds an underscore and the enterprise's alphanumeric
    // shortcode (docs.github.com, "Username considerations for external
    // authentication", read 2026-10-22).
    if (/^[A-Za-z0-9-]+(_[A-Za-z0-9]+)?$/.test(login)) {
      try {
        const permission = getJson(`repos/${repo}/collaborators/${login}/permission`).permission;
        reason =
          permission === "admin" || permission === "write"
            ? null
            : `the author has ${permission} access, not write`;
      } catch (e) {
        if (/HTTP 404/.test(String(e.stderr))) reason = "the author has no access, not write";
      }
    }
    access.set(login, reason);
  }
  return access.get(login);
}
const screened = (fields) => (c) => {
  const item = fields(c);
  const reason = withheldReason(c.user);
  return reason ? { ...item, body: null, withheld: `${reason}; the body is not shown` } : item;
};
// A listing item whose title is the only text shown (search results, pull
// requests that mention an issue), screened the same way; open_prs also
// counts a closing pull request only when this finds no reason. A listing can
// name a hundred authors a page, so in a repository a user account owns,
// where only the owner and collaborators can hold write access, an author
// GitHub associates with it as neither is withheld without a lookup
// (author_association, GitHub's GraphQL schema CommentAuthorAssociation,
// read 2026-10-23). An organization's member whose membership is private
// may be reported as a contributor or none to a token that cannot see the
// membership, so an organization's repository, or one whose owner cannot
// be read, looks every author up.
let userOwned;
const ASSOCIATED = new Set(["OWNER", "COLLABORATOR"]);
function listedReason(i) {
  if (
    i.user &&
    i.user.type !== "Bot" &&
    typeof i.author_association === "string" &&
    !ASSOCIATED.has(i.author_association)
  ) {
    if (userOwned === undefined) {
      try {
        userOwned = getJson(`repos/${repo}`).owner.type === "User";
      } catch {
        userOwned = false;
      }
    }
    if (userOwned)
      return `the author is not a collaborator (${i.author_association.toLowerCase()}), not write`;
  }
  return withheldReason(i.user);
}
const titleScreened =
  (fields, reasonOf = listedReason) =>
  (i) => {
    const item = fields(i);
    const reason = reasonOf(i);
    return reason ? { ...item, title: null, withheld: `${reason}; the title is not shown` } : item;
  };
// An issue's fields read in one GraphQL query, its last body edit
// (lastEditedAt, "" when never edited), and its timeline, every page.
// Errors propagate.
function issueFields(number, fields) {
  const [owner, name] = repo.split("/");
  const q = `query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { issue(number: $n) { ${fields} } } }`;
  return JSON.parse(
    gh([
      "api",
      "graphql",
      "-f",
      `query=${q}`,
      "-f",
      `o=${owner}`,
      "-f",
      `r=${name}`,
      "-F",
      `n=${number}`,
    ]),
  ).data.repository.issue;
}
const lastEditedAt = (number) => issueFields(number, "lastEditedAt").lastEditedAt || "";
const timeline = (number) =>
  JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/timeline?per_page=100`]),
  ).flat();
// An issue github-actions[bot] opened, such as one the reviewer filed with
// file_issue. Other GitHub Apps' issues keep the rule for an App.
const KIT_BOT = "github-actions[bot]";
const isKitBotIssue = (i) => Boolean(i.user && i.user.type === "Bot" && i.user.login === KIT_BOT);
// Such an issue's text is shown only once the operator vouched for it, the
// signal #80 established: needs-triage added by a person with write access
// after the title and body last changed (the latest of lastEditedAt and
// the latest renamed and reopened events, strictly later, as the triage
// gate reads it), and still on the issue; or, once the triage bot has
// removed it by answering, the state that follows from the vouch: the
// issue carries triaged and the bot's latest triage comment is a plan
// posted after that change (a questions answer, or none, withholds). A
// removal by anyone else withdraws the vouch. The text shown is the one read, with its
// lastEditedAt and labels, in a query before the timeline and found
// unchanged in a second query after it, so the vouch read covers that text and no other.
// A failed lookup withholds.
const UNVOUCHED_BOT = `${KIT_BOT} opened it and showing its text requires a current needs-triage vouch from someone with write access. If triage removes needs-triage, the issue must carry triaged and have a current plan. If triage asks questions and swaps needs-triage for needs-operator, the operator answers the questions and adds needs-triage again`;
const SNAPSHOT = "title body lastEditedAt labels(first: 100) { nodes { name } }";
// The bot's triage comments, by their first line: a plan, or questions.
const TRIAGE_HEADING = /^## Triage(?: \(revised\)|(: questions))?[ \t]*(?:\r?\n|$)/;
function vouchedText(number) {
  try {
    const before = issueFields(number, SNAPSHOT);
    const events = timeline(number);
    const after = issueFields(number, SNAPSHOT);
    if (
      before.title !== after.title ||
      before.body !== after.body ||
      before.lastEditedAt !== after.lastEditedAt ||
      JSON.stringify(before.labels) !== JSON.stringify(after.labels)
    )
      return {
        reason: `${KIT_BOT} opened it and its text or labels changed while it was being read`,
      };
    const latest = (type) =>
      events
        .filter((e) => e.event === type)
        .map((e) => e.created_at)
        .pop() || "";
    const changedAt =
      [before.lastEditedAt || "", latest("renamed"), latest("reopened")]
        .filter(Boolean)
        .sort()
        .pop() || "";
    const marks = events.filter(
      (e) =>
        (e.event === "labeled" || e.event === "unlabeled") &&
        e.label &&
        e.label.name === "needs-triage",
    );
    let at = -1;
    for (let k = marks.length - 1; k >= 0; k--) {
      const e = marks[k];
      if (e.event === "labeled" && e.actor && e.actor.type !== "Bot" && !withheldReason(e.actor)) {
        at = k;
        break;
      }
    }
    if (at === -1 || !(marks[at].created_at > changedAt)) return { reason: UNVOUCHED_BOT };
    const later = marks.slice(at + 1).filter((e) => e.event === "unlabeled");
    if (later.some((e) => !(e.actor && e.actor.login === KIT_BOT)))
      return { reason: UNVOUCHED_BOT };
    if (later.length) {
      const labels = ((before.labels && before.labels.nodes) || []).map((l) => l.name);
      const answers = JSON.parse(
        gh([
          "api",
          "--paginate",
          "--slurp",
          `repos/${repo}/issues/${number}/comments?per_page=100`,
        ]),
      )
        .flat()
        .filter(
          (c) =>
            c.user &&
            c.user.login === KIT_BOT &&
            typeof c.body === "string" &&
            TRIAGE_HEADING.test(c.body),
        );
      const answer = answers[answers.length - 1];
      const plan = answer && !TRIAGE_HEADING.exec(answer.body)[1] && answer.created_at > changedAt;
      if (!labels.includes("triaged") || !plan) return { reason: UNVOUCHED_BOT };
    }
    return { reason: null, title: before.title, body: before.body };
  } catch {
    return {
      reason: `${KIT_BOT} opened it and whether the operator vouched for its text could not be checked`,
    };
  }
}
// An issue's title and body as a tool may show them, or the reason they
// are withheld.
const issueText = (i) =>
  isKitBotIssue(i)
    ? vouchedText(i.number)
    : { reason: withheldReason(i.user), title: i.title, body: i.body };
const reviewTools = {
  pr: {
    description:
      "The pull request: number, title, closes (the issues the body closes, in the forms GitHub links, this repository's as #n), base (the branch this run diffs against, fixed when it started), base_sha (that branch's commit the diff is against), head (the commit this run checked out and diffs), live_head and live_base (the pull request's head and base now; when either differs, or the base moved in a way that changes the pull request's diff (its merge base with the head), or the pull request closed or went back to draft, the run is stale and post_report, inline_comment and file_issue refuse), draft, author, state, and last the body; page 1 carries every field but a long body, which comes in pages (unless the closing references alone fill a page, and then every page must be read anyway). post_report refuses until this run was served every page of the current title and body. The server keeps the title and closes it served last: post_report writes them into the report's Title reviewed and Closes reviewed lines, with base, base_sha and head in Base reviewed and Head reviewed.",
    schema: { type: "object", properties: { ...pageProp }, additionalProperties: false },
    run: ({ page }) => {
      const p = getJson(`repos/${repo}/pulls/${pr}`);
      const closes = closingRefs(p.body);
      // What the report's Title and Closes reviewed lines will say: what
      // this run read, not what the pull request says when it posts. With
      // the SHA-256 of the title and of the body (UTF-8, as served) they
      // came from: the workflow's report check supersedes the run only for
      // a change it can show, and a title or body with those digests is
      // no change.
      const sha256 = (s) => crypto.createHash("sha256").update(s, "utf8").digest("hex");
      const read = { title: sha256(p.title ?? ""), body: sha256(p.body ?? "") };
      // The body last, after every short field: page 1 carries the closing
      // references post_report writes, however long the body is (unless the
      // references alone fill a page, and then every page must be read anyway).
      const value = {
        number: p.number,
        title: p.title,
        closes,
        base: env.BASE,
        base_sha: git(["rev-parse", `origin/${env.BASE}`]).trim(),
        head: env.HEAD_SHA,
        live_head: p.head.sha,
        live_base: p.base.ref,
        draft: p.draft,
        author: p.user.login,
        state: p.state,
        body: p.body,
      };
      // The pages of this title and body the run has been served, so
      // post_report attests only what the run was given to read: a title
      // or body with other digests, or another page count, starts again.
      const { pages, p: served } = paging(value, page);
      const before = runState.pr_pages;
      const same =
        before &&
        runState.pr_read &&
        runState.pr_read.title === read.title &&
        runState.pr_read.body === read.body &&
        before.of === pages;
      record({
        pr_title: p.title,
        pr_closes: closes,
        pr_read: read,
        pr_pages: {
          of: pages,
          served: [...new Set([...(same ? before.served : []), served])].sort((a, b) => a - b),
        },
      });
      return text(value, page);
    },
  },
  conversation: {
    description:
      "The pull request's issue comments (reports and discussion), oldest first, as many as fit a page; follow next_start until null.",
    schema: { type: "object", properties: { ...startProp }, additionalProperties: false },
    run: ({ start }) =>
      text(listing(`repos/${repo}/issues/${pr}/comments`, start, screened(commentFields))),
  },
  inline: {
    description:
      "The pull request's review comments (inline findings), oldest first, as many as fit a page; follow next_start until null.",
    schema: { type: "object", properties: { ...startProp }, additionalProperties: false },
    run: ({ start }) =>
      text(listing(`repos/${repo}/pulls/${pr}/comments`, start, screened(inlineFields))),
  },
  reviews: {
    description:
      "The pull request's reviews (state and body), as many as fit a page; follow next_start until null.",
    schema: { type: "object", properties: { ...startProp }, additionalProperties: false },
    run: ({ start }) =>
      text(
        listing(
          `repos/${repo}/pulls/${pr}/reviews`,
          start,
          screened((r) => ({
            id: r.id,
            author: r.user && r.user.login,
            state: r.state,
            submitted_at: r.submitted_at,
            body: r.body,
          })),
        ),
      ),
  },
  checks: {
    description:
      "Check runs on the pull request's head: name, status, conclusion; a long list comes in pages.",
    schema: { type: "object", properties: { ...pageProp }, additionalProperties: false },
    run: ({ page }) => {
      const head = getJson(`repos/${repo}/pulls/${pr}`).head.sha;
      const runs = JSON.parse(
        gh([
          "api",
          "--paginate",
          "--slurp",
          `repos/${repo}/commits/${head}/check-runs?per_page=100`,
        ]),
      ).flatMap((p) => p.check_runs || []);
      return text(
        runs.map((c) => ({ name: c.name, status: c.status, conclusion: c.conclusion })),
        page,
      );
    },
  },
  issue: {
    description:
      "An issue of this repository the body closes: title, body, labels, state; a long body comes in pages. An issue opened by an author without write access (a GitHub App aside), or by github-actions[bot] (the reviewer's file_issue) before the operator vouched for it with needs-triage, has its title and body withheld, with the reason. An issue in another repository is not read.",
    schema: {
      type: "object",
      properties: { number: { type: "integer" }, ...pageProp },
      required: ["number"],
      additionalProperties: false,
    },
    run: ({ number, repo: r, page }) => {
      const refused = repoOption(r);
      if (refused) return refused;
      if (!Number.isInteger(number) || number <= 0)
        return fail("number must be a positive integer");
      const i = getJson(`repos/${repo}/issues/${number}`);
      if (!ofThisRepo(i)) return fail(`${MOVED(`#${number}`)}: ${NOT_READ}`);
      if (isPr(i)) return fail(`#${number} is a pull request, not an issue`);
      // An issue's author can edit its title and body at any time, so an
      // issue opened without write access is screened as a comment is, and
      // one github-actions[bot] opened until the operator vouched for it.
      const { reason, title, body } = issueText(i);
      const item = {
        number: i.number,
        title,
        body,
        state: i.state,
        labels: (i.labels || []).map((l) => l.name),
        author: i.user && i.user.login,
      };
      return text(
        reason
          ? {
              ...item,
              title: null,
              body: null,
              withheld: `${reason}; the title and body are not shown`,
            }
          : item,
        page,
      );
    },
  },
  issue_comments: {
    description:
      "The comments of an issue of this repository, oldest first, as many as fit a page (follow next_start until null); triage plans count only when author is github-actions[bot].",
    schema: {
      type: "object",
      properties: { number: { type: "integer" }, ...startProp },
      required: ["number"],
      additionalProperties: false,
    },
    run: ({ number, repo: r, start }) => {
      const refused = repoOption(r);
      if (refused) return refused;
      if (!Number.isInteger(number) || number <= 0)
        return fail("number must be a positive integer");
      return text(
        listing(
          `repos/${repo}/issues/${number}/comments`,
          start,
          ownComments(screened(commentFields), `: ${NOT_READ}`),
        ),
      );
    },
  },
  comment_body: {
    description:
      "One comment of this repository whole, in pages: kind issue (a conversation or issue comment), inline (a review comment) or review (a review's summary body, this pull request only), by id.",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["issue", "inline", "review"] },
        id: { type: "integer" },
        ...pageProp,
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    run: ({ kind, id, repo: r, page }) => {
      const refused = repoOption(r);
      if (refused) return refused;
      if (kind === "review")
        return commentBody(`repos/${repo}/pulls/${pr}/reviews`, id, page, true);
      if (kind === "issue") return commentBody(`repos/${repo}/issues/comments`, id, page, true);
      if (kind === "inline") return commentBody(`repos/${repo}/pulls/comments`, id, page, true);
      return fail("kind must be issue, inline or review");
    },
  },
  files: {
    description:
      "Every file the pull request changes (git --attr-source=origin/<base> diff --no-ext-diff --no-textconv --numstat --no-renames origin/<base>...HEAD, so the base's .gitattributes decide what is binary, not the head's): added, deleted, path, a rename as its old path deleted and its new path added; read each with diff.",
    schema: { type: "object", properties: { ...pageProp }, additionalProperties: false },
    run: ({ page }) => {
      const base = `origin/${prBase()}`;
      return text(gitDiff(base, "diff", ["--numstat", "--no-renames", `${base}...HEAD`]), page);
    },
  },
  diff: {
    description:
      "The pull request's diff against its base (git --attr-source=origin/<base> diff --no-ext-diff --no-textconv origin/<base>...HEAD, so the base's .gitattributes decide what is binary, not the head's), optionally for one path; long output comes in numbered pages.",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, ...pageProp },
      additionalProperties: false,
    },
    run: ({ path, page }) => {
      if (path !== undefined && !pathArg(path))
        return fail("path must be a relative path inside the checkout");
      const base = `origin/${prBase()}`;
      const args = [`${base}...HEAD`];
      if (path !== undefined) args.push("--", path);
      return text(gitDiff(base, "diff", args), page);
    },
  },
  show: {
    description:
      "A file at a ref (ref:path), or a commit's patch (ref alone, with the base's .gitattributes, as diff reads them). Refs: a sha, HEAD, or origin/<base>.",
    schema: {
      type: "object",
      properties: { ref: { type: "string" }, path: { type: "string" }, ...pageProp },
      required: ["ref"],
      additionalProperties: false,
    },
    run: ({ ref, path, page }) => {
      if (!refName(ref)) return fail("ref must be a sha, HEAD or origin/<branch>");
      if (path !== undefined && !pathArg(path))
        return fail("path must be a relative path inside the checkout");
      const target = path !== undefined ? `${ref}:${path}` : ref;
      return text(gitDiff(`origin/${prBase()}`, "show", [target]), page);
    },
  },
  log: {
    description: "git log --oneline for a range such as origin/<base>..HEAD or <sha>..<sha>.",
    schema: {
      type: "object",
      properties: { range: { type: "string" }, ...pageProp },
      required: ["range"],
      additionalProperties: false,
    },
    run: ({ range, page }) => {
      if (!rangeArg(range)) return fail("range must be <ref>..<ref>");
      return text(git(["log", "--oneline", "--no-decorate", range]), page);
    },
  },
  range_diff: {
    description:
      "git range-diff of two heads against the base, with the base's .gitattributes as diff reads them: shows whether a new head is a rebase only. When the base moved since the last report (a retarget, or a base commit that differs from its Base reviewed line), pass that report's base commit as old_base: the ranges are then old_base..old_head and the current base..new_head, so the same head twice shows what the base change did to the diff. Says so instead when the pull request's diff and commit messages are unchanged (with the changed messages in full and the series when only messages changed), when the base already holds every commit of new_head, or when the last reviewed range was empty; an old_base missing from the checkout is fetched by sha when a report on this pull request recorded it as its Base reviewed commit, and an old_head missing from it (a force-pushed head) is an error that says to run the full follow-up.",
    schema: {
      type: "object",
      properties: {
        old_head: { type: "string" },
        new_head: { type: "string" },
        old_base: {
          type: "string",
          description:
            "the base commit the last report reviewed against; defaults to the current base",
        },
        ...pageProp,
      },
      required: ["old_head", "new_head"],
      additionalProperties: false,
    },
    run: ({ old_head, new_head, old_base, page }) => {
      const sha = (h) => typeof h === "string" && /^[0-9a-f]{7,40}$/.test(h);
      if (![old_head, new_head].every(sha)) return fail("heads must be commit shas");
      if (old_base !== undefined && !sha(old_base)) return fail("old_base must be a commit sha");
      const base = `origin/${prBase()}`;
      const count = (range) => Number(git(["rev-list", "--count", range]).trim());
      // range-diff refuses an empty range ("need two commit ranges"). This
      // answer needs no old_base, so it comes before any fetch of one.
      if (count(`${base}..${new_head}`) === 0)
        return text(
          `${base}..${new_head} is empty: the base already contains every commit of ${new_head}, so the pull request changes nothing against its base.`,
        );
      // A head force-pushed since the last report is gone from the checkout,
      // and no ref is sure to reach it, so it is not fetched.
      if (!hasCommit(old_head))
        return fail(
          `old_head ${old_head} is not in the checkout (the head was force-pushed since the last report); the delta cannot be isolated, so run the full follow-up`,
        );
      if (old_base !== undefined && !hasCommit(old_base)) {
        const why = fetchReviewedBase(old_base);
        if (why)
          return fail(
            `old_base ${old_base} is not in the checkout and ${why}; the base change cannot be isolated, so run the full follow-up`,
          );
      }
      const from = old_base ?? base;
      const oldEmpty = count(`${from}..${old_head}`) === 0;
      // Two-dot ranges: a three-dot range would also hold the base's own
      // new commits when the base moved, and a rebase-only head would then
      // show them as removed patches.
      const series = () =>
        gitDiff(base, "range-diff", [`${from}..${old_head}`, `${base}..${new_head}`]);
      // range-diff compares patch series, so commits the base took in
      // (an empty commit, or two that cancel) show as removed even when the
      // pull request's diff is the same; compare the diffs themselves
      // first. Same diff and the same commit messages, but for commits the
      // base took in: nothing to review. A new, changed or dropped message
      // (a reword, a footer, a squash) still is, so the messages and the
      // series follow.
      // Each side with its base's attributes, as the reviewer read it.
      if (
        gitDiff(from, "diff", [`${from}...${old_head}`]) ===
        gitDiff(base, "diff", [`${base}...${new_head}`])
      ) {
        const same = `The pull request's diff is unchanged: git diff ${from}...${old_head} and git diff ${base}...${new_head}, each with its base's attributes, are byte-identical`;
        // Each new message matched against one old one; an old commit left
        // over was dropped or squashed away, unless the base now holds it.
        // -z ends each commit with a NUL, which git refuses in a message;
        // the sha is the first line. An entry without a well-formed sha
        // never matches and is never in the base, so it counts as changed.
        const commits = (range) =>
          git(["log", "-z", "--format=%H%n%B", range])
            .split("\0")
            .filter((c) => c.trim())
            .map((c) => {
              const nl = c.indexOf("\n");
              const sha = nl === -1 ? c : c.slice(0, nl);
              return {
                sha: /^[0-9a-f]{40}$/.test(sha) ? sha : null,
                message: nl === -1 ? "" : c.slice(nl + 1).trim(),
              };
            });
        const before = commits(`${from}..${old_head}`);
        const added = commits(`${base}..${new_head}`).filter(({ message }) => {
          const i = before.findIndex((c) => c.message === message);
          if (i === -1) return true;
          before.splice(i, 1);
          return false;
        });
        const inBase = (sha) => {
          if (sha === null) return false;
          try {
            git(["merge-base", "--is-ancestor", sha, base]);
            return true;
          } catch {
            return false;
          }
        };
        const dropped = before.filter((c) => !inBase(c.sha));
        if (added.length === 0 && dropped.length === 0)
          return text(
            `${same}, and the commit messages match the last reviewed range but for commits the base now holds, so only which commits the base holds changed.`,
          );
        // The messages in full: range-diff leaves merge commits out, and
        // the log tool gives subjects only.
        const listed = (cs) =>
          cs.length === 0
            ? "(none)"
            : cs
                .map(
                  (c) =>
                    `commit ${c.sha ?? "(unreadable sha)"}\n${c.message.replace(/^/gm, "    ")}`,
                )
                .join("\n\n");
        if (oldEmpty)
          return text(
            `${same}, but ${from}..${old_head} is empty: the last reviewed head added nothing to its base, so every commit in ${base}..${new_head} is new; review them in full:\n\n${listed(added)}`,
            page,
          );
        return text(
          `${same}, but commit messages changed: ${added.length} in ${base}..${new_head} new or changed, ${dropped.length} from the last reviewed range dropped or squashed away; review those messages.\n\nNew or changed in ${base}..${new_head}:\n\n${listed(added)}\n\nDropped or squashed away from ${from}..${old_head}:\n\n${listed(dropped)}\n\ngit range-diff (merge commits left out):\n\n${series()}`,
          page,
        );
      }
      if (oldEmpty)
        return text(
          `${from}..${old_head} is empty: the last reviewed head added nothing to its base, so every commit in ${base}..${new_head} is new; review the diff in full.`,
        );
      return text(series(), page);
    },
  },
  inline_comment: {
    description:
      "Post one finding as a review comment on a line of the reviewed head's diff (path and line as the diff shows them on the new side). It cannot edit or delete; a line outside the diff is refused by GitHub. The server puts a zero-width space after each @, so a mention notifies no one, in a suggestion block too, where applying it would commit the space: describe a change to a line holding an @, or a character reference for one, in words instead.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        line: { type: "integer" },
        body: { type: "string" },
      },
      required: ["path", "line", "body"],
      additionalProperties: false,
    },
    run: ({ path, line, body }) => {
      if (runState.inline >= INLINE_LIMIT)
        return fail(
          `this run has posted ${INLINE_LIMIT} inline comments; put the rest in the report`,
        );
      if (!pathArg(path)) return fail("path must be a relative path inside the checkout");
      if (!Number.isInteger(line) || line < 1) return fail("line must be a positive integer");
      if (typeof body !== "string" || body.trim() === "")
        return fail("body must be non-empty text");
      const why = stale() || contentProblem([["body", body]]);
      if (why) return fail(why);
      const r = gh(
        [
          "api",
          "-X",
          "POST",
          `repos/${repo}/pulls/${pr}/comments`,
          "--input",
          "-",
          "--jq",
          ".html_url",
        ],
        JSON.stringify({
          body: noMentions(body),
          commit_id: env.HEAD_SHA,
          path,
          line,
          side: "RIGHT",
        }),
      );
      record({ inline: runState.inline + 1 });
      return text(`posted ${r}`);
    },
  },
  file_issue: {
    description: `Open one backlog issue, in the Task form's layout and labelled needs-operator (the operator adds needs-triage to have the triage bot plan it, or closes it), for a real finding outside this pull request's scope (pre-existing, in code the pull request does not touch or make worse), instead of reporting it as this pull request's finding. Never use it for a security-relevant finding (a vulnerability, an exposed secret or anything else an attacker could use): give only the generic operator notice in step 4 of \`github-pr-review\`. At most ${ISSUE_LIMIT} per run, one per finding ID per pull request (an issue already filed for it, open or closed, is returned instead, so a later round passes the ID the earlier report filed the problem under); refused once the run is stale, like post_report. Name each filed issue in the report. The server puts a zero-width space after each @, so a mention notifies no one.`,
    schema: {
      type: "object",
      properties: {
        finding: {
          type: "string",
          description:
            "the finding's ID, such as R2-03: the ID an earlier report filed the same problem under (its notes say `R1-03 filed as #57`), else this round's",
        },
        title: { type: "string", description: "one line, at most 120 characters" },
        outcome: { type: "string", description: "what is true when the issue is done" },
        acceptance: { type: "string", description: "checkable statements, as a task list" },
        references: {
          type: "string",
          description: "files, lines and sources the finding rests on",
        },
        out_of_scope: { type: "string" },
        size: { type: "string", enum: SIZES },
      },
      required: ["finding", "title", "outcome", "acceptance"],
      additionalProperties: false,
    },
    run: (args) => {
      const { finding, title, outcome, acceptance, references, out_of_scope, size } = args;
      if (typeof finding !== "string" || !FINDING_ID.test(finding))
        return fail("finding must be a finding ID such as R2-03");
      if (typeof title !== "string" || !title.trim() || title.length > 120 || /[\r\n]/.test(title))
        return fail("title must be one non-empty line of at most 120 characters");
      for (const [name, value] of Object.entries({ outcome, acceptance }))
        if (typeof value !== "string" || !value.trim())
          return fail(`${name} must be non-empty text`);
      for (const [name, value] of Object.entries({ references, out_of_scope }))
        if (value !== undefined && typeof value !== "string") return fail(`${name} must be text`);
      if (size !== undefined && !SIZES.includes(size))
        return fail(`size must be one of: ${SIZES.join("; ")}`);
      if (!filedByFinding) {
        const found = new Map();
        for (let page = 1; ; page++) {
          const raw = getPage(
            `repos/${repo}/issues?state=all&creator=${encodeURIComponent("github-actions[bot]")}`,
            page,
          );
          for (const i of raw) {
            if (isPr(i)) continue;
            for (const id of findingIdsIn(i.body || ""))
              if (!found.has(id)) found.set(id, `#${i.number} (${i.state}) ${i.html_url}`);
          }
          if (raw.length < 100) break;
        }
        filedByFinding = found;
      }
      const earlier = filedByFinding.get(finding);
      if (earlier) return text(`already filed for ${finding}: ${earlier}`);
      if (runState.issues >= ISSUE_LIMIT)
        return fail(`this run has filed ${ISSUE_LIMIT} issues; name the rest in the report`);
      const issueTitle = plain(title.trim());
      const issueBody = taskBody({ outcome, acceptance, references, out_of_scope, size, finding });
      // Each of the reviewer's fields as the body carries it, before its
      // mentions are quieted (the check reads text as the model wrote it,
      // as for the other posts); the rest of the body is the server's
      // fixed text.
      const fields = Object.entries({ outcome, acceptance, references, out_of_scope })
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => [name, unforged(value)]);
      const why = stale() || contentProblem([["title", unforged(title.trim())], ...fields]);
      if (why) return fail(why);
      const r = gh(
        ["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-", "--jq", ".html_url"],
        JSON.stringify({ title: issueTitle, body: issueBody, labels: ["needs-operator"] }),
      );
      record({ issues: runState.issues + 1 });
      filedByFinding.set(finding, `${r} (open, filed by this run)`);
      return text(`filed ${r}`);
    },
  },
  post_report: {
    description:
      'Post the round\'s report as one comment on this pull request. Allowed once per run; it cannot edit or delete. Do not write the reviewed lines: the server ends the report with them, Title reviewed and Closes reviewed as the pr tool last served them in this run, Base reviewed as the base branch and commit this run diffed against, Head reviewed as the commit it checked out. The body\'s own text is kept, but neutralised so that nothing reads it as one of those lines or as the run marker: a "reviewed" after "Closes", "Base", "Title" or "Head", or a word ending in one, and spaces (any case) gets an invisible word joiner after its "r" (any other "reviewed" is left alone), and the "<" of every "<!--" is posted as "&lt;" (GitHub shows "<"; inside code it shows "&lt;"). It refuses when pr was not called in this run, when the pull request\'s title or closing references changed since pr served them (call pr again, check the change, then post), or until pr has served every page of a long title and body (it names every page still to read), and refuses once the run is stale, like inline_comment. The server appends a hidden marker naming this workflow run, which the workflow\'s report check looks for (run id and attempt), and puts a zero-width space after each @, so a mention notifies no one.',
    schema: {
      type: "object",
      properties: { body: { type: "string" } },
      required: ["body"],
      additionalProperties: false,
    },
    run: ({ body }) => {
      if (runState.report) return fail("this run has already posted its report");
      if (typeof body !== "string" || body.trim() === "")
        return fail("body must be non-empty text");
      // Line endings as the workflow's grep reads them. The text as the
      // model wrote it is kept for the public-content check, which reads
      // it as well as what is posted: neutralising and quieting insert
      // characters a check could miss a detail behind.
      const written = body.replace(/\r\n?/g, "\n").trimEnd();
      body = neutralised(written);
      // The workflow checks the report's lines against the live pull
      // request, so a stale run must end without a report. The reason is
      // kept in the state file, where the workflow's report check finds
      // it: such a run ends superseded, not failed, and leaves the verdict
      // to the run the change started.
      const why = stale();
      if (why) {
        record({ stale: why });
        return fail(why);
      }
      if (runState.pr_title === undefined)
        return fail(
          "call the pr tool first: the report's Title reviewed and Closes reviewed lines are the title and closing references it served in this run",
        );
      // The title and closing references the run read must still be the
      // pull request's: a report that named others would describe a change
      // the run never saw.
      const live = getJson(`repos/${repo}/pulls/${pr}`);
      const liveCloses = closingRefs(live.body);
      if (live.title !== runState.pr_title || !sameRefs(liveCloses, runState.pr_closes || []))
        return fail(
          `the pull request's ${live.title !== runState.pr_title ? "title" : "closing references"} changed since the pr tool served them; nothing posted. Call pr again, check the report against the change (a new closing reference's issue too), then post again`,
        );
      // Every page of the title and body the lines attest must have been
      // served to the run: a closing reference on a page it never read
      // would be named as reviewed. (A state file from a server before
      // this records no pages; that run is held to them too.)
      const pages = runState.pr_pages || { of: 1, served: [] };
      const unread = [];
      for (let n = 1; n <= pages.of; n++) if (!pages.served.includes(n)) unread.push(n);
      const list = (ns) =>
        ns.length > 1 ? `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}` : `${ns[0]}`;
      if (unread.length)
        return fail(
          `the pull request's title and body come in ${pages.of} pages and this run was served ${pages.served.length ? `page${pages.served.length > 1 ? "s" : ""} ${list(pages.served)} only` : "none of them"}; nothing posted. Call pr with ${unread.map((n) => `page: ${n}`).join(", then ")}, read ${unread.length > 1 ? "them" : "it"}, then post again`,
        );
      // Each line quieted as the body is, and kept in the state file as
      // posted, so the workflow can tell the server's lines from others.
      const lines = {
        closes: `Closes reviewed: ${runState.pr_closes && runState.pr_closes.length ? runState.pr_closes.join(", ") : "none"}`,
        base: `Base reviewed: ${env.BASE} at ${git(["rev-parse", `origin/${env.BASE}`]).trim()}`,
        title: `Title reviewed: ${runState.pr_title}`,
        head: `Head reviewed: ${env.HEAD_SHA}`,
      };
      for (const k of Object.keys(lines)) lines[k] = noMentions(lines[k]);
      body = `${noMentions(body)}\n\n${Object.values(lines).join("\n")}`;
      const problem = contentProblem([
        ["body", written],
        ["body", body],
      ]);
      if (problem) return fail(problem);
      const r = gh(
        [
          "api",
          "-X",
          "POST",
          `repos/${repo}/issues/${pr}/comments`,
          "-F",
          "body=@-",
          "--jq",
          ".html_url",
        ],
        `${body}\n\n<!-- pr-review run ${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT} -->\n`,
      );
      // Set once the post succeeded (calls run one at a time), so a
      // rejected request can be retried without a duplicate.
      record({ report: true, posted: lines });
      return text(`posted ${r}`);
    },
  },
};

// ---------- triage mode ----------
const n = env.TRIAGE_ISSUE;
const event = env.TRIAGE_EVENT;
// The sweep's dispatches so far, from its log, which a carried-on run's
// server reads back.
const dispatched = new Set(
  env.DISPATCH_LOG && fs.existsSync(env.DISPATCH_LOG)
    ? fs.readFileSync(env.DISPATCH_LOG, "utf8").split("\n").filter(Boolean).map(Number)
    : [],
);
// The issues API serves pull requests too; a dispatched number that names
// one is refused before any read or write.
function issue() {
  const i = getJson(`repos/${repo}/issues/${n}`);
  if (!ofThisRepo(i)) throw new Error(`${MOVED(`#${n}`)}; nothing done`);
  if (isPr(i)) throw new Error(`#${n} is a pull request, not an issue; nothing done`);
  return i;
}
// An issue github-actions[bot] opened is read only once the operator
// vouched for its text by adding needs-triage; the workflow's gate hands
// over the hash of the title and body that vouch covered, and this run's
// issue text is shown only while it still has that hash, so an edit made
// after the gate is never read. Unset, as on every other issue, nothing is
// checked.
const vouchedSha = env.VOUCHED_TEXT_SHA256 || "";
const textSha = (i) =>
  crypto
    .createHash("sha256")
    .update(`${i.title ?? ""}\n${i.body ?? ""}`)
    .digest("hex");
const UNVOUCHED = `#${n}'s title or body changed after needs-triage vouched for it, so it is not shown; the operator adds needs-triage again to vouch for the new text`;
const unvouched = (i) =>
  vouchedSha !== "" && String(i.number) === String(n) && textSha(i) !== vouchedSha;
function ensureOpen() {
  const state = issue().state;
  if (state !== "open") throw new Error(`issue #${n} is ${state}; nothing written`);
}
const hasLabel = (i, name) => (i.labels || []).some((l) => l.name === name);
// When the body was last edited (lastEditedAt, GraphQL), the issue last
// reopened or retitled (timeline), and when agent:approved was last applied
// (timeline); any of the three later than the approval means it covers an
// older scope (the run for that event may have been cancelled by a later
// one or never happened). Errors propagate: never "false" by default.
function editedAfterApproval() {
  const lastEdited = lastEditedAt(n);
  const events = timeline(n);
  const approvals = events
    .filter((e) => e.event === "labeled" && e.label && e.label.name === "agent:approved")
    .map((e) => e.created_at);
  const approvedAt = approvals.length ? approvals[approvals.length - 1] : "";
  const latest = (type) => {
    const at = events.filter((e) => e.event === type).map((e) => e.created_at);
    return at.length ? at[at.length - 1] : "";
  };
  const reopenedAt = latest("reopened");
  const renamedAt = latest("renamed");
  const changedAt = [lastEdited, reopenedAt, renamedAt].filter(Boolean).sort().pop() || "";
  const updatedAt = issue().updated_at;
  return {
    last_edited_at: lastEdited,
    reopened_at: reopenedAt,
    renamed_at: renamedAt,
    approved_at: approvedAt,
    // Equal counts as after: timestamps have seconds, so a change in the
    // approval's second may follow it, and a reset is the safe reading.
    edited_after_approval: Boolean(approvedAt && changedAt && changedAt >= approvedAt),
    updated_at: updatedAt,
    idle_days: Math.floor((Date.now() - Date.parse(updatedAt)) / 86400000),
  };
}
// Search results (100 an API page, 1,000 at most per query), served like
// the other listings: by size from a start index, with next_start. A
// search GitHub cut short (incomplete_results, on a timeout) fails rather
// than passing part of the matches off as the whole.
function search(q, start, project) {
  const from = Number.isInteger(start) && start >= 0 ? start : 0;
  if (from >= 1000) return { start: from, count: 0, next_start: null, truncated: true, items: [] };
  // The API serves at most 1,000 results (10 pages) for a query: a page
  // past that fails, so the listing ends there and says so.
  const r = paged(
    (page) =>
      page > 10
        ? []
        : (() => {
            const r = JSON.parse(
              gh([
                "api",
                "--method",
                "GET",
                `search/issues?per_page=100&page=${page}`,
                "-f",
                `q=${q}`,
              ]),
            );
            if (r.incomplete_results)
              throw new Error(
                "GitHub cut the search short (incomplete_results: it timed out); the listing would be partial, call again",
              );
            return r.items || [];
          })(),
    from,
    project,
  );
  if (r.next_start !== null && r.next_start >= 1000) r.next_start = null;
  if (r.next_start === null && from + r.count >= 1000) r.truncated = true;
  return r;
}
// Whether a body closes issue #n of this repository, as GitHub links it:
// a closing keyword, an optional colon, then "#n", "owner/repo#n" or the
// issue URL (the same forms the review workflow parses). GitHub honours
// the keyword only on a pull request into the default branch, which the
// caller checks.
function closesIssue(body, number) {
  const r = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `\\b(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved):?\\s+((${r})?#|https://github\\.com/${r}/issues/)${number}\\b`,
    "i",
  ).test(body || "");
}
const triageTools = {
  view: {
    description:
      "This run's issue: title, body, labels, state, author, author_type; a long body comes in pages.",
    schema: { type: "object", properties: { ...pageProp }, additionalProperties: false },
    run: ({ page }) => {
      const i = issue();
      if (unvouched(i)) return fail(UNVOUCHED);
      return text(
        {
          number: i.number,
          title: i.title,
          body: i.body,
          state: i.state,
          labels: (i.labels || []).map((l) => l.name),
          author: i.user && i.user.login,
          author_type: i.user && i.user.type,
          assignees: (i.assignees || []).map((a) => a.login),
        },
        page,
      );
    },
  },
  comments: {
    description:
      "This run's issue comments, oldest first, as many as fit a page (follow next_start until null); plans count only when author is github-actions[bot]. A comment by an author without write access, other than a GitHub App, is listed with its body withheld.",
    schema: { type: "object", properties: { ...startProp }, additionalProperties: false },
    run: ({ start }) =>
      text(
        listing(
          `repos/${repo}/issues/${n}/comments`,
          start,
          ownComments(screened(commentFields), "; nothing done"),
        ),
      ),
  },
  comment_body: {
    description: "One comment of this repository whole, in pages, by id (kind issue).",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["issue"] },
        id: { type: "integer" },
        ...pageProp,
      },
      required: ["kind", "id"],
      additionalProperties: false,
    },
    run: ({ kind, id, page }) =>
      kind === "issue"
        ? commentBody(`repos/${repo}/issues/comments`, id, page, true)
        : fail("kind must be issue"),
  },
  search: {
    description:
      "Open issues of this repository matching search terms (for duplicate and related checks): number, title, labels, author, as many as fit a page; follow next_start until null (truncated: true means GitHub's 1,000-result cap was reached). Terms may not carry a repo:, org:, user: or owner: qualifier. An issue opened by an author without write access (a GitHub App aside), or by github-actions[bot] before the operator vouched for it with needs-triage, keeps its place with its title withheld and the reason. A search GitHub cuts short fails instead of returning part of the matches.",
    schema: {
      type: "object",
      properties: { terms: { type: "string" }, ...startProp },
      required: ["terms"],
      additionalProperties: false,
    },
    run: ({ terms, start }) => {
      if (typeof terms !== "string" || terms.trim() === "")
        return fail("terms must be non-empty text");
      // A scope qualifier in the terms (with OR, for one) would reach
      // issues of other repositories, so terms may not carry one, and a
      // result from another repository fails the search.
      if (/(^|[^A-Za-z0-9_])(repo|org|user|owner):/i.test(terms))
        return fail(
          "terms must not carry a repo:, org:, user: or owner: qualifier; search reads this repository's issues only",
        );
      const own = `/repos/${repo}`.toLowerCase();
      return text(
        search(
          `repo:${repo} is:issue is:open ${terms}`,
          start,
          titleScreened(
            (i) => {
              const url = typeof i.repository_url === "string" ? i.repository_url : "";
              if (!url.toLowerCase().endsWith(own))
                throw new Error(
                  `the search returned an issue outside ${repo}; search with plain terms`,
                );
              const item = {
                number: i.number,
                title: i.title,
                labels: (i.labels || []).map((l) => l.name),
                author: i.user && i.user.login,
              };
              // An issue github-actions[bot] opened shows the title its
              // vouch covers, read with it, not the search's copy.
              let title = i.title;
              let body = i.body;
              if (isKitBotIssue(i)) {
                const v = vouchedText(i.number);
                if (v.reason)
                  return { ...item, title: null, withheld: `${v.reason}; the title is not shown` };
                ({ title, body } = v);
              }
              return unvouched({ number: i.number, title, body })
                ? { ...item, title: null, withheld: UNVOUCHED }
                : { ...item, title };
            },
            (i) => (isKitBotIssue(i) ? null : listedReason(i)),
          ),
        ),
      );
    },
  },
  read_issue: {
    description:
      "Another issue of this repository (one search returned): title, body, labels, state, author; a long body comes in pages. An issue opened by an author without write access (a GitHub App aside), or by github-actions[bot] (the reviewer's file_issue) before the operator vouched for it with needs-triage, has its title and body withheld, with the reason.",
    schema: {
      type: "object",
      properties: { number: { type: "integer" }, ...pageProp },
      required: ["number"],
      additionalProperties: false,
    },
    run: ({ number, page }) => {
      if (!Number.isInteger(number) || number <= 0)
        return fail("number must be a positive integer");
      const i = getJson(`repos/${repo}/issues/${number}`);
      if (!ofThisRepo(i)) return fail(MOVED(`#${number}`));
      if (isPr(i)) return fail(`#${number} is a pull request, not an issue`);
      // Anyone who can read the repository can open an issue a search
      // turns up, so it is screened as review mode's issue tool screens one.
      const { reason, title, body } = issueText(i);
      if (!reason && unvouched({ number: i.number, title, body })) return fail(UNVOUCHED);
      const item = {
        number: i.number,
        title,
        body,
        state: i.state,
        labels: (i.labels || []).map((l) => l.name),
        author: i.user && i.user.login,
      };
      return text(
        reason
          ? {
              ...item,
              title: null,
              body: null,
              withheld: `${reason}; the title and body are not shown`,
            }
          : item,
        page,
      );
    },
  },
  open_prs: {
    description:
      "Open pull requests whose title or body mentions this issue's number (#n or its URL), read from every open pull request of the repository, as many as fit a page (follow next_start until null); closes_this_issue says whether the body closes it with a closing keyword and the pull request targets the default branch, as GitHub links it, and counts only a pull request opened by an author with write access or a GitHub App. A pull request opened by an author without write access (a GitHub App aside), a fork's included, keeps its place with its title withheld and the reason, and never closes the issue here.",
    schema: { type: "object", properties: { ...startProp }, additionalProperties: false },
    run: ({ start }) => {
      const defaultBranch = getJson(`repos/${repo}`).default_branch;
      // Every open pull request, page by page, filtered here: the base is
      // in each listing item, so no call per hit.
      // This repository's forms only: a bare #n, owner/repo#n for this
      // repository, or its issue URL; another repository's #n is not one.
      const r = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mention = new RegExp(
        `(?<![A-Za-z0-9_./-])(${r})?#${n}(?![0-9])|github\\.com/${r}/issues/${n}(?![0-9])`,
        "i",
      );
      const hits = [];
      for (let page = 1; ; page++) {
        const raw = getPage(`repos/${repo}/pulls?state=open`, page);
        for (const p of raw) if (mention.test(`${p.title}\n${p.body || ""}`)) hits.push(p);
        if (raw.length < 100) break;
      }
      return text(
        paged(
          (page) => hits.slice((page - 1) * 100, page * 100),
          start,
          titleScreened((p) => ({
            number: p.number,
            title: p.title,
            base: p.base.ref,
            author: p.user && p.user.login,
            // Only an author with write access, or an App, can stand for
            // a claim: anyone can write a closing keyword in a body. The
            // lookup comes last and is cached, as the title's screening
            // makes the same one.
            closes_this_issue:
              p.base.ref === defaultBranch && closesIssue(p.body, n) && listedReason(p) === null,
          })),
        ),
      );
    },
  },
  info: {
    description:
      "When the body was last edited, the issue last reopened and retitled, and when agent:approved was last applied (edited_after_approval: one of the three postdates the approval, so it covers an older scope), and when the issue last changed (idle_days: an in-progress claim is stale from 7).",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run: () => text(editedAfterApproval()),
  },
  add_label: {
    description: `Add one label from the bot's set: ${LABELS_ADD.join(", ")}.`,
    schema: {
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"],
      additionalProperties: false,
    },
    run: ({ label }) => {
      if (!LABELS_ADD.includes(label)) return fail(`the bot may not add '${label}'`);
      ensureOpen();
      gh(["issue", "edit", n, "--repo", repo, "--add-label", label]);
      return text(`added ${label}`);
    },
  },
  remove_label: {
    description:
      "Remove one label: any of the bot's set or needs-triage; agent:approved only on a run the operator started for a fresh triage (edited, reopened, labeled, or a dispatch of an issue carrying needs-triage) or when the issue was edited, reopened or retitled after the approval; in-progress only after a reopen.",
    schema: {
      type: "object",
      properties: { label: { type: "string" } },
      required: ["label"],
      additionalProperties: false,
    },
    run: ({ label }) => {
      if (LABELS_RESET.includes(label)) {
        // A needs-triage label is the operator asking for a fresh plan; the
        // approval of the old one goes with it (as after an edit or a
        // reopen), since a plan newer than the approval cannot be claimed.
        const retriage =
          ["edited", "reopened", "labeled"].includes(event) ||
          (event === "dispatch" && hasLabel(issue(), "needs-triage"));
        if (!retriage && !editedAfterApproval().edited_after_approval)
          return fail(
            `'${label}' may only go on a run the operator started for a fresh triage (edited, reopened, labeled, or a dispatch of an issue carrying needs-triage), or when the issue was edited, reopened or retitled after the approval; not on '${event}' here`,
          );
      } else if (label === "in-progress") {
        if (event !== "reopened")
          return fail(`'in-progress' may only go after a reopen, not on '${event}'`);
      } else if (!LABELS_REMOVE.includes(label)) {
        return fail(`the bot may not remove '${label}'`);
      }
      ensureOpen();
      gh(["issue", "edit", n, "--repo", repo, "--remove-label", label]);
      return text(`removed ${label}`);
    },
  },
  comment: {
    description:
      "Post this run's one comment on the issue. Allowed once per run; it cannot edit or delete. The server appends a hidden marker naming this workflow run, which the workflow's state check looks for (run id and attempt), and puts a zero-width space after each @, so a mention notifies no one.",
    schema: {
      type: "object",
      properties: { body: { type: "string" } },
      required: ["body"],
      additionalProperties: false,
    },
    run: ({ body }) => {
      if (runState.comment) return fail("this run has already posted its one comment");
      if (typeof body !== "string" || body.trim() === "")
        return fail("body must be non-empty text");
      ensureOpen();
      const why = contentProblem([["body", body]]);
      if (why) return fail(why);
      const r = gh(
        [
          "api",
          "-X",
          "POST",
          `repos/${repo}/issues/${n}/comments`,
          "-F",
          "body=@-",
          "--jq",
          ".html_url",
        ],
        `${noMentions(body.trimEnd())}\n\n<!-- issue-triage run ${env.GITHUB_RUN_ID}.${env.GITHUB_RUN_ATTEMPT} -->\n`,
      );
      // Set once the post succeeded, so a rejected request can be retried.
      record({ comment: true });
      return text(`posted ${r}`);
    },
  },
};
const sweepTools = {
  list_eligible: {
    description: "The issue numbers this sweep dispatches, computed by the workflow.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    run: () => text(fs.readFileSync(env.ELIGIBLE_ISSUES, "utf8").split("\n").filter(Boolean)),
  },
  dispatch: {
    description:
      "Queue one issue-triage run for one eligible issue on this branch, once; the workflow starts the queued runs when this run ends.",
    schema: {
      type: "object",
      properties: { number: { type: "integer" } },
      required: ["number"],
      additionalProperties: false,
    },
    run: ({ number }) => {
      if (!Number.isInteger(number) || number <= 0)
        return fail("number must be a positive integer");
      const eligible = fs.readFileSync(env.ELIGIBLE_ISSUES, "utf8").split("\n").filter(Boolean);
      if (!eligible.includes(String(number)))
        return fail(`#${number} is not in this sweep's eligible list`);
      if (dispatched.has(number)) return fail(`#${number} was already dispatched by this sweep`);
      // The list was computed when the sweep started; the eligibility it
      // used (open, and needs-triage, or no state label, or an in-progress
      // claim idle for 7 days) is checked again now, so an issue closed,
      // triaged by its own event run, or claimed since is left alone (and
      // recorded as handled).
      const i = getJson(`repos/${repo}/issues/${number}`);
      const labels = (i.labels || []).map((l) => l.name);
      const idleDays = Math.floor((Date.now() - Date.parse(i.updated_at)) / 86400000);
      const state = labels.filter((l) => STATE_LABELS.includes(l));
      const stillEligible =
        i.state === "open" &&
        (labels.includes("needs-triage") ||
          state.length === 0 ||
          (labels.includes("in-progress") && idleDays >= 7));
      const skip = stillEligible
        ? null
        : i.state !== "open"
          ? `#${number} is ${i.state}`
          : labels.includes("in-progress")
            ? `#${number} was claimed ${idleDays} day(s) ago, after the sweep listed it`
            : `#${number} now carries ${state.join(", ")}, since the sweep listed it`;
      if (skip) {
        dispatched.add(number);
        fs.appendFileSync(env.DISPATCH_LOG, `${number}\n`);
        return text(`not dispatched: ${skip}`);
      }
      // The token here cannot start a workflow run (the job has no
      // actions: write): the workflow's dispatch job starts the queued
      // ones once this run ends. Recorded as handled only after it is
      // queued, so a failed write can be retried.
      fs.appendFileSync(env.DISPATCH_QUEUE, `${number}\n`);
      dispatched.add(number);
      fs.appendFileSync(env.DISPATCH_LOG, `${number}\n`);
      return text(
        `queued issue-triage.yml for #${number} on ${env.GITHUB_REF_NAME}; the workflow starts it when this run ends`,
      );
    },
  },
};

let tools;
if (mode === "review") {
  if (
    !digits(pr) ||
    !repoName(repo) ||
    !/^[0-9a-f]{40}$/.test(env.HEAD_SHA || "") ||
    !env.BASE ||
    !digits(env.GITHUB_RUN_ID) ||
    !digits(env.GITHUB_RUN_ATTEMPT)
  )
    throw new Error(
      "review mode needs PR, GITHUB_REPOSITORY, HEAD_SHA (40 hex), BASE, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT",
    );
  tools = reviewTools;
} else if (mode === "triage") {
  if (
    !digits(n) ||
    !repoName(repo) ||
    !digits(env.GITHUB_RUN_ID) ||
    !digits(env.GITHUB_RUN_ATTEMPT)
  )
    throw new Error(
      "triage mode needs TRIAGE_ISSUE, GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT",
    );
  tools = triageTools;
} else if (mode === "sweep") {
  if (
    !repoName(repo) ||
    !env.ELIGIBLE_ISSUES ||
    !env.DISPATCH_LOG ||
    !env.DISPATCH_QUEUE ||
    !env.GITHUB_REF_NAME
  )
    throw new Error(
      "sweep mode needs GITHUB_REPOSITORY, ELIGIBLE_ISSUES, DISPATCH_LOG, DISPATCH_QUEUE and GITHUB_REF_NAME",
    );
  tools = sweepTools;
} else {
  throw new Error("usage: mcp-server.mjs review | triage | sweep");
}

// ---------- JSON-RPC over stdio ----------
// One message a line. JSON.stringify leaves U+2028 and U+2029 unescaped,
// and a client that reads with Node's readline ends a line at either, so
// write them escaped; the JSON means the same.
function send(msg) {
  process.stdout.write(
    JSON.stringify(msg)
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029") + "\n",
  );
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}
// Requests end at "\n" only. readline would also end a line at U+2028 and
// U+2029, splitting a request whose text holds one into two invalid lines
// that are never answered.
let pendingInput = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  pendingInput += chunk;
  let end;
  while ((end = pendingInput.indexOf("\n")) !== -1) {
    const line = pendingInput.slice(0, end).replace(/\r$/, "");
    pendingInput = pendingInput.slice(end + 1);
    handle(line);
  }
});
function handle(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method === "initialize") {
    reply(id, {
      protocolVersion: (params && params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "agent-kit", version: "1" },
    });
  } else if (method === "notifications/initialized" || method === "ping") {
    if (id !== undefined) reply(id, {});
  } else if (method === "tools/list") {
    reply(id, {
      tools: Object.entries(tools).map(([name, t]) => ({
        name,
        description: t.description,
        inputSchema: t.schema,
      })),
    });
  } else if (method === "tools/call") {
    const name = params && params.name;
    const t = tools[name];
    if (!t) return replyError(id, -32602, `unknown tool ${name}`);
    try {
      reply(id, t.run(params.arguments || {}));
    } catch (e) {
      // gh prints the API's message (a 422's reason, for one) on stderr,
      // where the model can act on it; the exception's own first line
      // only names the command.
      const stderr =
        typeof e.stderr === "string"
          ? e.stderr
              .trim()
              .replace(/\s*\n\s*/g, "; ")
              .slice(-400)
          : "";
      reply(id, fail(`${name} failed: ${stderr || e.message.split("\n")[0]}`));
    }
  } else if (id !== undefined) {
    replyError(id, -32601, `unknown method ${method}`);
  }
}
