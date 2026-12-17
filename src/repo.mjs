// Repository inputs: agent rules, the final diff, commit times, the event
// window and PR text. Everything here is local: git and gh are invoked with
// execFile (never through a shell).

import { execFile } from 'node:child_process';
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
 * Collect the final diff, the changed file paths and the commit log.
 *
 * With `base` and `head`: three-dot semantics (`git diff base...head`), files
 * from `git diff --name-only base...head`, commits from
 * `git log --format=%h %s base..head` (newest first).
 *
 * Without them: the working tree against HEAD (`git diff HEAD`), files from
 * `git diff --name-only HEAD` plus untracked files, and untracked file names
 * appended to the diff under an `Untracked files:` heading (names only, no
 * content). `commits` is empty in that mode.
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

  const [diffOut, filesOut, untrackedOut] = await Promise.all([
    runGit(repoPath, ['diff', 'HEAD']),
    runGit(repoPath, ['diff', '--name-only', 'HEAD']),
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
