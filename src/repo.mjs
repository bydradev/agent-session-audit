// Repository inputs: agent rules, the final diff, commit times, the event
// window and PR text. Everything here is local: git and gh are invoked with
// execFile (never through a shell).

import { execFile, spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

const SKIPPED_DIRS = new Set(['.git', 'node_modules', '.tmp']);
const RULE_FILENAMES = new Set(['AGENTS.md', 'CLAUDE.md']);

function execFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function runGit(repoPath, args) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoPath,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    });
    return stdout;
  } catch (error) {
    const detail = (error.stderr || error.message || '').trim();
    throw new Error(
      `git ${args.join(' ')} failed in ${repoPath}${detail ? `: ${detail}` : ''}`,
      { cause: error },
    );
  }
}

function splitLines(output) {
  return output
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line !== '');
}

// Keep at most MAX_DIFF_BYTES of a diff. TextDecoder in streaming mode holds
// back an incomplete trailing UTF-8 sequence instead of emitting U+FFFD.
function capDiff(diff) {
  if (Buffer.byteLength(diff, 'utf8') <= MAX_DIFF_BYTES) {
    return { diff, truncated: false };
  }
  const decoder = new TextDecoder('utf-8');
  const kept = decoder.decode(
    Buffer.from(diff, 'utf8').subarray(0, MAX_DIFF_BYTES),
    { stream: true },
  );
  return { diff: kept, truncated: true };
}

function isRuleFile(relativePath) {
  const segments = relativePath.split('/');
  const name = segments[segments.length - 1];
  if (RULE_FILENAMES.has(name)) return true;
  if (name !== 'SKILL.md') return false;
  for (let index = 0; index < segments.length - 2; index += 1) {
    const parent = segments[index];
    if ((parent === '.agents' || parent === '.claude') && segments[index + 1] === 'skills') {
      return true;
    }
  }
  return false;
}

function walkRules(root, relativeDir) {
  const entries = readdirSync(relativeDir ? join(root, relativeDir) : root, {
    withFileTypes: true,
  });
  const found = [];
  for (const entry of entries) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      found.push(...walkRules(root, relativePath));
    } else if (entry.isFile() && isRuleFile(relativePath)) {
      found.push(relativePath);
    }
  }
  return found;
}

/**
 * Collect the repository's agent rule files.
 *
 * Included: AGENTS.md and CLAUDE.md at any depth, and every SKILL.md below a
 * `.agents/skills` or `.claude/skills` directory. `.git`, `node_modules` and
 * `.tmp` directories are skipped. Paths are POSIX-style, relative to
 * `repoPath`, sorted. `bytes` is the total UTF-8 size of the included files.
 *
 * @param {string} repoPath
 * @returns {{ files: { path: string, text: string }[], bytes: number }}
 */
export function collectRules(repoPath) {
  let stats;
  try {
    stats = statSync(repoPath);
  } catch (error) {
    throw new Error(`repository path does not exist: ${repoPath}`, { cause: error });
  }
  if (!stats.isDirectory()) {
    throw new Error(`repository path is not a directory: ${repoPath}`);
  }

  const paths = walkRules(repoPath, '').sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let bytes = 0;
  const files = paths.map((relativePath) => {
    const buffer = readFileSync(join(repoPath, relativePath));
    bytes += buffer.length;
    return { path: relativePath, text: buffer.toString('utf8') };
  });
  return { files, bytes };
}

/**
 * Collect the agent rule files as they were at a commit: the same filter as
 * `collectRules`, listed with `git ls-tree` and read with `git show`. Paths
 * are relative to `repoPath` (a subdirectory lists only its own part of the
 * tree). Symlinks and submodules are left out, as the working-tree walk
 * leaves out anything that is not a regular file.
 *
 * @param {string} repoPath
 * @param {string} rev the head commit
 * @returns {Promise<{ files: { path: string, text: string }[], bytes: number,
 *   source: { kind: "commit", rev: string, short: string } }>}
 */
export async function collectRulesAtCommit(repoPath, rev) {
  const sha = (await runGit(repoPath, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).trim();
  const listing = await runGit(repoPath, ['ls-tree', '-r', '-z', sha]);
  const paths = [];
  for (const entry of listing.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const [mode, type] = entry.slice(0, tab).split(' ');
    const relativePath = entry.slice(tab + 1);
    if (type !== 'blob' || mode === '120000') continue;
    if (relativePath.split('/').some((segment) => SKIPPED_DIRS.has(segment))) continue;
    if (isRuleFile(relativePath)) paths.push(relativePath);
  }
  paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let bytes = 0;
  const files = [];
  for (const relativePath of paths) {
    const text = await runGit(repoPath, ['show', `${sha}:./${relativePath}`]);
    bytes += Buffer.byteLength(text, 'utf8');
    files.push({ path: relativePath, text });
  }
  return { files, bytes, source: { kind: 'commit', rev: sha, short: sha.slice(0, 7) } };
}

/**
 * Collect the final diff, the changed file paths and the commit log.
 *
 * With `base` and `head`: three-dot semantics (`git diff base...head`), files
 * from `git diff --name-only base...head`, commits from
 * `git log --format=%h %s base..head` (newest first).
 *
 * Without them: the working tree against HEAD (`git diff HEAD`), files from
 * `git diff --name-only HEAD` plus untracked files, and untracked file names
 * appended to the diff under an `Untracked files:` heading (names only, no
 * content). `commits` is empty in that mode. In a repository with no commits
 * yet (an unborn HEAD) the working tree is compared with the empty tree.
 *
 * The diff is capped at 8 MiB: git itself is the only other limit, and when
 * the output is larger the first 8 MiB are kept with `truncated: true`. The
 * packer refuses such a run anyway, so this only keeps the oversized text
 * from being carried around.
 *
 * @param {{ repoPath: string, base?: string, head?: string }} options
 * @returns {Promise<{ diff: string, files: string[], commits: string[], truncated: boolean }>}
 */
export async function collectDiff({ repoPath, base, head } = {}) {
  if (!repoPath) throw new Error('collectDiff requires repoPath');
  const hasBase = base !== undefined && base !== null && base !== '';
  const hasHead = head !== undefined && head !== null && head !== '';
  if (hasBase !== hasHead) {
    throw new Error('collectDiff requires both base and head, or neither');
  }

  if (hasBase) {
    const range = `${base}...${head}`;
    let diffOut;
    let filesOut;
    let commitsOut;
    try {
      [diffOut, filesOut, commitsOut] = await Promise.all([
        runGit(repoPath, ['diff', range]),
        runGit(repoPath, ['diff', '--name-only', range]),
        runGit(repoPath, ['log', '--format=%h %s', `${base}..${head}`]),
      ]);
    } catch (error) {
      throw new Error(
        `git diff ${range} failed; fetch the pull request's commits before auditing it (${error.message})`,
        { cause: error },
      );
    }
    const { diff, truncated } = capDiff(diffOut);
    return { diff, files: splitLines(filesOut), commits: splitLines(commitsOut), truncated };
  }

  const against = (await hasCommits(repoPath)) ? 'HEAD' : await emptyTree(repoPath);
  const [diffOut, filesOut, untrackedOut] = await Promise.all([
    runGit(repoPath, ['diff', against]),
    runGit(repoPath, ['diff', '--name-only', against]),
    runGit(repoPath, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const untracked = splitLines(untrackedOut);
  const files = [...new Set([...splitLines(filesOut), ...untracked])];
  let combined = diffOut;
  if (untracked.length > 0) {
    if (combined !== '' && !combined.endsWith('\n')) combined += '\n';
    combined += `Untracked files:\n${untracked.map((path) => `  ${path}`).join('\n')}\n`;
  }
  const { diff, truncated } = capDiff(combined);
  return { diff, files, commits: [], truncated };
}

/**
 * Committer timestamps of two revisions as ISO 8601 strings.
 *
 * @param {{ repoPath: string, base: string, head: string }} options
 * @returns {Promise<{ baseTime: string, headTime: string }>}
 */
export async function commitTimes({ repoPath, base, head } = {}) {
  if (!repoPath || !base || !head) {
    throw new Error('commitTimes requires repoPath, base and head');
  }
  const [baseOut, headOut] = await Promise.all([
    runGit(repoPath, ['show', '-s', '--format=%cI', base]),
    runGit(repoPath, ['show', '-s', '--format=%cI', head]),
  ]);
  return { baseTime: baseOut.trim(), headTime: headOut.trim() };
}

/**
 * Keep the events whose timestamp falls inside [baseTime, headTime].
 *
 * An event without a (parseable) timestamp cannot be placed, so it is kept
 * and counted as `undated`. `dropped` is the number of removed events and
 * `droppedBytes` the UTF-8 size of their `text`.
 *
 * @param {Array<{ timestamp?: string, text?: string }>} events
 * @param {{ baseTime?: string, headTime?: string }} window
 * @returns {{ events: object[], dropped: number, droppedBytes: number, undated: number }}
 */
export function filterEventsByWindow(events, { baseTime, headTime } = {}) {
  const base = baseTime === undefined || baseTime === null || baseTime === ''
    ? -Infinity
    : Date.parse(baseTime);
  const head = headTime === undefined || headTime === null || headTime === ''
    ? Infinity
    : Date.parse(headTime);
  if (Number.isNaN(base)) throw new Error(`invalid baseTime: ${baseTime}`);
  if (Number.isNaN(head)) throw new Error(`invalid headTime: ${headTime}`);

  const kept = [];
  let dropped = 0;
  let droppedBytes = 0;
  let undated = 0;

  for (const event of events ?? []) {
    const timestamp = typeof event?.timestamp === 'string' && event.timestamp !== ''
      ? Date.parse(event.timestamp)
      : Number.NaN;
    if (Number.isNaN(timestamp)) {
      kept.push(event);
      undated += 1;
    } else if (timestamp >= base && timestamp <= head) {
      kept.push(event);
    } else {
      dropped += 1;
      droppedBytes += Buffer.byteLength(event.text ?? '', 'utf8');
    }
  }

  return { events: kept, dropped, droppedBytes, undated };
}

function parsePrFile(text) {
  if (text.trim() === '') return { title: '', body: '' };
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        title: parsed.title === undefined || parsed.title === null ? '' : String(parsed.title),
        body: parsed.body === undefined || parsed.body === null ? '' : String(parsed.body),
      };
    }
  } catch {
    // Not JSON: treat it as markdown.
  }
  const [firstLine = '', ...rest] = text.split(/\r?\n/);
  return { title: firstLine.trim(), body: rest.join('\n').trim() };
}

/**
 * PR title and body from flags or a file.
 *
 * The file may be JSON (`{ title, body }`) or plain markdown, where the first
 * line is the title and the rest is the body. Explicit title/body flags win
 * over the file. No input at all yields `{ title: '', body: '' }`.
 *
 * @param {{ title?: string, body?: string, file?: string }} options
 * @returns {{ title: string, body: string }}
 */
export function readPrText({ title, body, file } = {}) {
  let result = { title: '', body: '' };
  if (file) result = parsePrFile(readFileSync(file, 'utf8'));
  if (title !== undefined && title !== null) result.title = String(title);
  if (body !== undefined && body !== null) result.body = String(body);
  return result;
}

/**
 * Resolve the comparison window, optionally from a GitHub PR.
 *
 * With `pr`, runs `gh pr view <n> --json baseRefOid,headRefOid,title,body`
 * in `repoPath` and returns the PR's base and head object ids (falling back
 * to ref names) plus `pr: { number, title, body }`. The commits must be
 * fetched locally for the diff to work; `collectDiff` says so when they are
 * not. A gh failure throws an error naming the command. Without `pr`, the
 * given `base` and `head` are returned unchanged.
 *
 * @param {{ repoPath?: string, base?: string, head?: string, pr?: number|string }} options
 * @returns {Promise<{ base?: string, head?: string, pr?: { number: number, title: string, body: string } }>}
 */
export async function resolveWindow({ repoPath, base, head, pr } = {}) {
  if (pr === undefined || pr === null || pr === '') return { base, head };
  if (!repoPath) throw new Error('resolveWindow requires repoPath when pr is given');

  const args = ['pr', 'view', String(pr), '--json', 'baseRefOid,headRefOid,baseRefName,headRefName,title,body'];
  let stdout;
  try {
    ({ stdout } = await execFileAsync('gh', args, {
      cwd: repoPath,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    }));
  } catch (error) {
    const detail = (error.stderr || error.message || '').trim();
    throw new Error(
      `gh pr view ${pr} --json baseRefOid,headRefOid,title,body failed${detail ? `: ${detail}` : ''}`,
      { cause: error },
    );
  }

  const meta = JSON.parse(stdout);
  // Object ids, not branch names: a local branch may not exist for a fork PR.
  // The commits still have to be fetched; collectDiff says so when they are not.
  return {
    base: meta.baseRefOid || meta.baseRefName,
    head: meta.headRefOid || meta.headRefName,
    pr: {
      number: Number(pr),
      title: meta.title ?? '',
      body: meta.body ?? '',
    },
  };
}

// ---------------------------------------------------------------------------
// Working out the repository, base and head from a session.
//
// The clues are the session's working directory, the session's time span,
// commit hashes and branch names the transcript mentions (git output such as
// `[main 1a2b3c4] fix: …`, `git checkout -b feat/x`). Every clue is checked
// against the local repository with git; nothing is guessed from text alone.

const HASH_PATTERN = /\b[0-9a-f]{7,40}\b/g;
const BRANCH_PATTERN = /\bgit\s+(?:checkout\s+-[bB]|switch\s+(?:-[cC]|--create|--force-create)|worktree\s+add\s+-[bB])\s+([A-Za-z0-9][\w./-]*)/g;
const MAX_CANDIDATES = 5000;
const HOUR_MS = 60 * 60 * 1000;

function runGitInput(repoPath, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: repoPath, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`git ${args.join(' ')} failed in ${repoPath}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Whether HEAD names a commit (false in a repository with no commits yet). */
export async function hasCommits(repoPath) {
  try {
    await runGit(repoPath, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    return true;
  } catch {
    return false;
  }
}

// The empty tree's id in this repository's hash format (SHA-1 or SHA-256).
async function emptyTree(repoPath) {
  return (await runGitInput(repoPath, ['hash-object', '-t', 'tree', '--stdin'], '')).trim();
}

/** Whether `ancestor` is reachable from `descendant`. */
async function isAncestor(repoPath, ancestor, descendant) {
  try {
    await runGit(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

// The newest commit; commits with the same time (git dates have one-second
// resolution) are ordered by ancestry, so a child wins over its parent.
async function newestCommit(repoPath, commits) {
  const sorted = [...commits].sort((a, b) => b.time - a.time);
  if (sorted.length === 0) return null;
  let best = sorted[0];
  for (const commit of sorted.slice(1)) {
    if (commit.time !== best.time) break;
    if (commit.sha !== best.sha && (await isAncestor(repoPath, best.sha, commit.sha))) best = commit;
  }
  return best;
}

/** The top-level directory of the git work tree containing `path`, or null. */
export async function gitToplevel(path) {
  if (!path) return null;
  try {
    if (!statSync(path).isDirectory()) return null;
    return (await runGit(path, ['rev-parse', '--show-toplevel'])).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Commit hashes, created branch names and the time span of a session's events.
 *
 * @param {Array<{ text?: string, command?: string, timestamp?: string }>} events
 * @returns {{ hashes: string[], branches: string[], start: number|null, end: number|null }}
 */
export function sessionClues(events) {
  const hashes = new Set();
  const branches = new Set();
  let start = null;
  let end = null;
  for (const event of events ?? []) {
    const time = typeof event?.timestamp === 'string' ? Date.parse(event.timestamp) : Number.NaN;
    if (!Number.isNaN(time)) {
      start = start === null ? time : Math.min(start, time);
      end = end === null ? time : Math.max(end, time);
    }
    for (const text of [event?.command, event?.text]) {
      if (typeof text !== 'string' || text === '') continue;
      for (const match of text.matchAll(BRANCH_PATTERN)) branches.add(match[1].replace(/[.,;:]+$/, ''));
      if (hashes.size >= MAX_CANDIDATES) continue;
      for (const [hash] of text.matchAll(HASH_PATTERN)) {
        // A commit hash mixes letters and digits; a run of digits is a number.
        if (/[a-f]/.test(hash) && /[0-9]/.test(hash)) hashes.add(hash);
        if (hashes.size >= MAX_CANDIDATES) break;
      }
    }
  }
  return { hashes: [...hashes], branches: [...branches], start, end };
}

function parseLog(output) {
  return splitLines(output).map((line) => {
    const [sha, date, ...subject] = line.split('\t');
    return { sha, time: Date.parse(date), subject: subject.join('\t') };
  });
}

/**
 * Resolve names (hashes, branches) to commits in the repository. Names that
 * are not commits there are left out.
 *
 * @returns {Promise<Map<string, { sha: string, time: number, subject: string }>>}
 */
export async function resolveCommits(repoPath, names) {
  const unique = [...new Set(names)].filter((name) => /^[\w./-]+$/.test(name) && !name.startsWith('-'));
  const found = new Map();
  if (unique.length === 0) return found;
  const checked = splitLines(
    await runGitInput(repoPath, ['cat-file', '--batch-check'], `${unique.map((name) => `${name}^{commit}`).join('\n')}\n`),
  );
  const shaOf = new Map();
  checked.forEach((line, index) => {
    const [sha, type] = line.split(' ');
    if (type === 'commit') shaOf.set(unique[index], sha);
  });
  if (shaOf.size === 0) return found;
  const commits = parseLog(
    await runGitInput(repoPath, ['log', '--no-walk=unsorted', '--stdin', '--format=%H%x09%cI%x09%s'], `${[...new Set(shaOf.values())].join('\n')}\n`),
  );
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  for (const [name, sha] of shaOf) if (bySha.has(sha)) found.set(name, bySha.get(sha));
  return found;
}

/** A commit's full and short hash and subject, or null when `rev` is not a commit. */
export async function describeRevision(repoPath, rev) {
  if (!rev || !/^[\w./~^@{}-]+$/.test(rev) || rev.startsWith('-')) return null;
  try {
    const [line] = splitLines(await runGit(repoPath, ['log', '-1', '--format=%H%x09%h%x09%s', `${rev}^{commit}`, '--']));
    if (!line) return null;
    const [sha, short, ...subject] = line.split('\t');
    return { rev, sha, short, subject: subject.join('\t') };
  } catch {
    return null;
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/**
 * Work out the base and head commits of a session's work in `repoPath`.
 *
 * head: the newest commit made during the session (between its first event
 * and an hour after its last), preferring one the transcript names (a hash or
 * a branch it created) over any local branch commit in that span.
 * base: the newest commit reachable from head that is older than the
 * session's first event, i.e. where the work started.
 * Without a commit older than the session, base falls back to head's parent
 * (earlier commits of the session are then left out of the diff, and the
 * note says so); when head is the repository's first commit there is no base.
 * Without a session commit both are null: the diff is then the working tree
 * against HEAD. `note` explains any of these cases for the person.
 *
 * `clues` (from sessionClues) can be passed instead of `events`.
 *
 * @returns {Promise<{ repo: string|null, base: object|null, head: object|null,
 *   baseReason: string, headReason: string, note: string }>}
 */
export async function inferRevisions({ repoPath, events, clues: given, slackMs = HOUR_MS }) {
  const repo = await gitToplevel(repoPath);
  if (!repo) return { repo: null, base: null, head: null, baseReason: '', headReason: '', note: '' };
  // A repository with no commits yet has nothing to diff against: treat it as
  // no repository, so the person is asked (and `unborn` says why).
  if (!(await hasCommits(repo))) {
    return { repo: null, unborn: repo, base: null, head: null, baseReason: '', headReason: '', note: '' };
  }
  const clues = given ?? sessionClues(events);
  const named = await resolveCommits(repo, [...clues.hashes, ...clues.branches]);
  const hasSpan = clues.start !== null;
  const inSpan = (commit) =>
    !hasSpan || (commit.time >= clues.start && commit.time <= clues.end + slackMs);
  let head = await newestCommit(repo, [...named.values()].filter(inSpan));
  let headReason = head ? 'the newest commit made during the session that the transcript names' : '';
  if (!head && hasSpan) {
    const local = parseLog(
      await runGit(repo, ['log', '--branches', `--since=${iso(clues.start)}`, `--until=${iso(clues.end + slackMs)}`, '--format=%H%x09%cI%x09%s']),
    );
    head = await newestCommit(repo, local);
    if (head) headReason = 'the newest local commit made during the session';
  }
  if (!head) {
    return {
      repo,
      base: null,
      head: null,
      baseReason: '',
      headReason: 'no commit from the session was found',
      note: 'No commit from the session was found, so the diff will be the working tree against HEAD.',
    };
  }

  let baseSha = '';
  let baseReason = '';
  let note = '';
  if (hasSpan) {
    baseSha = (await runGit(repo, ['rev-list', '-n', '1', `--before=${iso(clues.start)}`, head.sha])).trim();
    if (baseSha) baseReason = 'the last commit before the session started';
  }
  if (!baseSha) {
    const parent = await describeRevision(repo, `${head.sha}~1`);
    if (parent) {
      baseSha = parent.sha;
      baseReason = "the head commit's parent";
      note = hasSpan
        ? "No commit older than the session was found, so the base is the head commit's parent: any earlier commits made during the session are left out of the diff."
        : "The session has no timestamps, so the base is the head commit's parent: any earlier commits of the session are left out of the diff.";
    }
  }
  const [base, headInfo] = await Promise.all([
    baseSha ? describeRevision(repo, baseSha) : null,
    describeRevision(repo, head.sha),
  ]);
  if (!base) {
    note =
      "The head is the repository's first commit, so there is no base commit: the diff will be the working tree against HEAD, not the session's commits. Give a base to change that.";
  }
  return {
    repo,
    base,
    head: headInfo,
    baseReason: base ? baseReason : "none: the head is the repository's first commit",
    headReason,
    note,
  };
}
