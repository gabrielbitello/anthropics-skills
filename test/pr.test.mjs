import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseRepo } from '../scripts/lib/github.mjs';
import { gh, upsertComment } from '../scripts/lib/pr.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const originRepo = () => parseRepo(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());

// A stand-in for gh: it logs GH_REPO, GH_PROMPT_DISABLED and its arguments, and answers
// API reads with an empty list. Returns the calls logged so far.
function fakeGh(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  const log = join(dir, 'calls');
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf \'%s|%s|%s\\n\' "$GH_REPO" "$GH_PROMPT_DISABLED" "$*" >> "$FAKE_GH_LOG"\ncase "$*" in "api repos/"*) [ "$2" = -X ] || echo "[]" ;; esac\n');
  chmodSync(join(dir, 'gh'), 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const had = { PATH: process.env.PATH, FAKE_GH_LOG: process.env.FAKE_GH_LOG };
  Object.assign(process.env, { PATH: `${dir}:${had.PATH}`, FAKE_GH_LOG: log });
  t.after(() => Object.assign(process.env, had));
  return () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
}

test('every gh call is bound to the repository origin points at', (t) => {
  const calls = fakeGh(t);
  assert.equal(gh(['pr', 'view', '7']), '');
  assert.deepEqual(calls(), [`${originRepo()}|1|pr view 7`]);
});

test('the review comment is posted to that same repository', (t) => {
  const calls = fakeGh(t);
  const post = upsertComment(7, 'verdict');
  assert.equal(post, '');
  assert.match(calls().at(-1), new RegExp(`^${originRepo()}\\|1\\|api -X POST repos/${originRepo()}/issues/7/comments --input `));
});
