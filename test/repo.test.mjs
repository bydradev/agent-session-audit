import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { main } from '../src/cli.mjs';

import {
  collectDiff,
  collectRules,
  collectRulesAtCommit,
  commitTimes,
  filterEventsByWindow,
  readPrText,
  resolveWindow,
} from '../src/repo.mjs';

const MAX_DIFF_BYTES = 8 * 1024 * 1024;

function git(cwd, args, env) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: env ? { ...process.env, ...env } : process.env,
  }).trim();
}

function writeFile(repo, relativePath, text) {
  const absolute = join(repo, relativePath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
}

function commit(repo, message, date) {
  git(repo, ['add', '-A']);
  const env = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : undefined;
  git(repo, ['commit', '-q', '-m', message], env);
  return git(repo, ['rev-parse', '--short', 'HEAD']);
}

// Runs the body in a throwaway git repository, removed in finally.
async function withRepo(body) {
  const repo = mkdtempSync(join(tmpdir(), 'asa-repo-'));
  try {
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Test User']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    return await body(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('collectRules finds root and nested rules and skills, skipping ignored dirs', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'AGENTS.md', '# root agents\n');
    writeFile(repo, 'CLAUDE.md', '# claude\n');
    writeFile(repo, 'packages/app/AGENTS.md', '# nested agents\n');
    writeFile(repo, '.agents/skills/delegation/SKILL.md', '# skill\n');
    writeFile(repo, '.claude/skills/review/SKILL.md', '# claude skill\n');
    writeFile(repo, '.agents/skills/delegation/notes.md', 'not a skill\n');
    writeFile(repo, 'node_modules/pkg/AGENTS.md', 'ignored\n');
    writeFile(repo, '.tmp/AGENTS.md', 'ignored\n');
    writeFile(repo, '.git/AGENTS.md', 'ignored\n');
    writeFile(repo, 'README.md', 'not a rule\n');

    const { files, bytes } = collectRules(repo);

    assert.deepEqual(files.map((file) => file.path), [
      '.agents/skills/delegation/SKILL.md',
      '.claude/skills/review/SKILL.md',
      'AGENTS.md',
      'CLAUDE.md',
      'packages/app/AGENTS.md',
    ]);
    assert.equal(files.find((file) => file.path === 'packages/app/AGENTS.md').text, '# nested agents\n');
    const expectedBytes = [
      '# skill\n',
      '# claude skill\n',
      '# root agents\n',
      '# claude\n',
      '# nested agents\n',
    ].reduce((total, text) => total + Buffer.byteLength(text), 0);
    assert.equal(bytes, expectedBytes);
  });
});

test('collectRules throws for a missing repository path', async () => {
  await withRepo(async (repo) => {
    assert.throws(() => collectRules(join(repo, 'missing')), /repository path does not exist/);
  });
});

test('collectDiff uses three-dot semantics, name-only files and the commit log', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'a.txt', 'one\n');
    const first = commit(repo, 'initial');
    writeFile(repo, 'a.txt', 'two\n');
    const base = commit(repo, 'base change');
    git(repo, ['checkout', '-q', '-b', 'feature', first]);
    writeFile(repo, 'b.txt', 'bee\n');
    const head = commit(repo, 'feature change');

    const result = await collectDiff({ repoPath: repo, base, head });

    // Three dots: the merge base is `first`, so the base branch's edit of
    // a.txt is not shown as a revert.
    assert.deepEqual(result.files, ['b.txt']);
    assert.match(result.diff, /b\.txt/);
    assert.doesNotMatch(result.diff, /^-two$/m);
    assert.doesNotMatch(result.diff, /^\+one$/m);
    assert.deepEqual(result.commits, [`${head} feature change`]);
    assert.equal(result.truncated, false);

    // Two-dot name-only would also list the base branch's edit.
    const twoDotFiles = git(repo, ['diff', '--name-only', base, head]).split('\n').filter(Boolean);
    assert.ok(twoDotFiles.includes('a.txt'));
  });
});

test('collectDiff lists tracked changes and untracked files in the working tree', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'tracked.txt', 'one\n');
    commit(repo, 'initial');
    writeFile(repo, 'tracked.txt', 'two\n');
    writeFile(repo, 'staged.txt', 'staged\n');
    git(repo, ['add', 'staged.txt']);
    writeFile(repo, 'untracked.txt', 'new\n');

    const result = await collectDiff({ repoPath: repo });

    assert.deepEqual(result.files.sort(), ['staged.txt', 'tracked.txt', 'untracked.txt']);
    assert.match(result.diff, /-one/);
    assert.match(result.diff, /\+two/);
    assert.match(result.diff, /staged\.txt/);
    assert.match(result.diff, /Untracked files:\n {2}untracked\.txt/);
    assert.deepEqual(result.commits, []);
    assert.equal(result.truncated, false);
  });
});

test('collectDiff caps an oversized diff at 8 MiB and flags it', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'big.txt', 'start\n');
    commit(repo, 'initial');
    writeFile(repo, 'big.txt', 'x'.repeat(9 * 1024 * 1024));

    const result = await collectDiff({ repoPath: repo });

    assert.equal(result.truncated, true);
    assert.equal(Buffer.byteLength(result.diff), MAX_DIFF_BYTES);
  });
});

test('commitTimes returns ISO committer timestamps', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'a.txt', 'one\n');
    const base = commit(repo, 'first', '2026-01-01T00:00:00+0000');
    writeFile(repo, 'a.txt', 'two\n');
    const head = commit(repo, 'second', '2026-02-03T04:05:06+0000');

    const times = await commitTimes({ repoPath: repo, base, head });
    // git may spell a zero offset as Z or +00:00; compare instants.
    assert.equal(Date.parse(times.baseTime), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(Date.parse(times.headTime), Date.parse('2026-02-03T04:05:06Z'));
    assert.match(times.baseTime, /^2026-01-01T00:00:00(?:Z|[+-]00:00)$/);
  });
});

test('filterEventsByWindow keeps inside and boundary events, drops outside, counts undated', () => {
  const events = [
    { id: 'E1', timestamp: '2026-01-01T00:00:00Z', text: 'early' },
    { id: 'E2', timestamp: '2026-01-02T00:00:00Z', text: 'base boundary' },
    { id: 'E3', timestamp: '2026-01-03T12:00:00+02:00', text: 'inside' },
    { id: 'E4', timestamp: '2026-01-04T00:00:00Z', text: 'head boundary' },
    { id: 'E5', timestamp: '2026-01-05T00:00:00Z', text: 'late' },
    { id: 'E6', text: 'undated' },
    { id: 'E7', timestamp: '', text: 'empty timestamp' },
  ];

  const result = filterEventsByWindow(events, {
    baseTime: '2026-01-02T00:00:00Z',
    headTime: '2026-01-04T00:00:00Z',
  });

  assert.deepEqual(result.events.map((event) => event.id), ['E2', 'E3', 'E4', 'E6', 'E7']);
  assert.equal(result.dropped, 2);
  assert.equal(
    result.droppedBytes,
    Buffer.byteLength('early') + Buffer.byteLength('late'),
  );
  assert.equal(result.undated, 2);
});

test('readPrText reads flags, markdown files and JSON files', async () => {
  await withRepo(async (repo) => {
    assert.deepEqual(readPrText({}), { title: '', body: '' });
    assert.deepEqual(readPrText({ title: 'Fix it', body: 'Details' }), {
      title: 'Fix it',
      body: 'Details',
    });

    writeFile(repo, 'pr.md', 'Fix the widget\n\nLonger explanation.\nSecond line.\n');
    assert.deepEqual(readPrText({ file: join(repo, 'pr.md') }), {
      title: 'Fix the widget',
      body: 'Longer explanation.\nSecond line.',
    });

    writeFile(repo, 'pr.json', JSON.stringify({ title: 'JSON title', body: 'JSON body' }));
    assert.deepEqual(readPrText({ file: join(repo, 'pr.json') }), {
      title: 'JSON title',
      body: 'JSON body',
    });
    assert.deepEqual(readPrText({ file: join(repo, 'pr.json'), title: 'Flag wins' }), {
      title: 'Flag wins',
      body: 'JSON body',
    });

    writeFile(repo, 'empty.md', '');
    assert.deepEqual(readPrText({ file: join(repo, 'empty.md') }), { title: '', body: '' });
  });
});

test('resolveWindow returns the given window when no PR is given', async () => {
  assert.deepEqual(await resolveWindow({ base: 'main', head: 'feature' }), {
    base: 'main',
    head: 'feature',
  });
});

// Installs a fake `gh` on PATH for the duration of the body.
async function withFakeGh(body) {
  const binDir = mkdtempSync(join(tmpdir(), 'asa-gh-'));
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = `${binDir}:${previousPath ?? ''}`;
    return await body(binDir);
  } finally {
    process.env.PATH = previousPath;
    rmSync(binDir, { recursive: true, force: true });
  }
}

function writeFakeGh(binDir, script) {
  const gh = join(binDir, 'gh');
  writeFileSync(gh, `#!/bin/sh\n${script}\n`);
  chmodSync(gh, 0o755);
  return gh;
}

test('resolveWindow reads base, head, title and body from gh', async () => {
  await withFakeGh(async (binDir) => {
    const argsFile = join(binDir, 'args.txt');
    writeFakeGh(
      binDir,
      `printf '%s\\n' "$@" > '${argsFile}'\n` +
        `printf '%s\\n' '{"baseRefOid":"a1b2c3d","headRefOid":"e4f5a6b","baseRefName":"main","headRefName":"feature","title":"Widget","body":"Details"}'`,
    );

    const result = await resolveWindow({ repoPath: binDir, pr: 42 });

    assert.deepEqual(result, {
      base: 'a1b2c3d',
      head: 'e4f5a6b',
      pr: { number: 42, title: 'Widget', body: 'Details' },
    });
    assert.deepEqual(
      readFileSync(argsFile, 'utf8').trim().split('\n'),
      ['pr', 'view', '42', '--json', 'baseRefOid,headRefOid,baseRefName,headRefName,title,body'],
    );
  });
});

test('resolveWindow throws naming the gh command when gh fails', async () => {
  await withFakeGh(async (binDir) => {
    writeFakeGh(binDir, 'echo "no pull requests found" >&2\nexit 1');
    await assert.rejects(
      resolveWindow({ repoPath: binDir, pr: 7 }),
      /gh pr view 7 --json baseRefOid,headRefOid,title,body failed: no pull requests found/,
    );
  });
});

test('collectRulesAtCommit reads the rules as they were at head, not as edited since', async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'AGENTS.md', '# rules at head\n');
    writeFile(repo, '.agents/skills/review/SKILL.md', '# skill at head\n');
    writeFile(repo, 'node_modules/pkg/AGENTS.md', '# ignored\n');
    writeFile(repo, 'docs/notes.md', 'not a rule\n');
    const head = commit(repo, 'head');
    // Changed, added and removed after head: none of it counts.
    writeFile(repo, 'AGENTS.md', '# rules edited later\n');
    writeFile(repo, 'packages/app/CLAUDE.md', '# added later\n');
    rmSync(join(repo, '.agents'), { recursive: true });
    commit(repo, 'later');

    const atHead = await collectRulesAtCommit(repo, head);
    assert.deepEqual(atHead.files, [
      { path: '.agents/skills/review/SKILL.md', text: '# skill at head\n' },
      { path: 'AGENTS.md', text: '# rules at head\n' },
    ]);
    assert.equal(atHead.bytes, Buffer.byteLength('# skill at head\n# rules at head\n'));
    assert.equal(atHead.source.kind, 'commit');
    assert.match(atHead.source.rev, /^[0-9a-f]{40}$/);
    assert.equal(atHead.source.short, atHead.source.rev.slice(0, 7));
    assert.ok(atHead.source.rev.startsWith(head));

    // A subdirectory reads its own part of the tree, paths relative to it.
    writeFile(repo, 'packages/app/AGENTS.md', '# app rules\n');
    const appHead = commit(repo, 'app');
    const sub = await collectRulesAtCommit(join(repo, 'packages/app'), appHead);
    assert.deepEqual(sub.files.map((file) => file.path), ['AGENTS.md', 'CLAUDE.md']);
  });
});

test('the audit reads rules at --head and says so; without a head, the working tree', { timeout: 30_000 }, async () => {
  await withRepo(async (repo) => {
    writeFile(repo, 'AGENTS.md', '# rule at head: run the tests\n');
    writeFile(repo, 'src/a.js', 'one\n');
    const base = commit(repo, 'base');
    writeFile(repo, 'src/a.js', 'two\n');
    const head = commit(repo, 'head');
    writeFile(repo, 'AGENTS.md', '# rule edited after the session\n');

    const session = new URL('./fixtures/omp/normal.jsonl', import.meta.url).pathname;
    const out = [];
    const write = (chunk) => out.push(chunk);
    const dry = (extra) => main([session, '--repo', repo, '--dry-run', ...extra], {
      stdout: { write }, stderr: { write }, env: {},
    });
    assert.equal(await dry(['--base', base, '--head', head]), 0);
    assert.match(out.join(''), new RegExp(`Rules: [\\d,]+ bytes from 1 file, read from the head commit ${head.slice(0, 7)}`));
    out.length = 0;
    assert.equal(await dry([]), 0);
    assert.match(out.join(''), /Rules: [\d,]+ bytes from 1 file, read from the working tree/);
  });
});
