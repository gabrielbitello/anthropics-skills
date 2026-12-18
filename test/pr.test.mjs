import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseRepo } from '../scripts/lib/github.mjs';
import { gh, upsertComment } from '../scripts/lib/pr.mjs';
import { fakeGh } from './helpers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const originRepo = () => parseRepo(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());

// The fake gh starts each log line with the GH_REPO it was given and whether prompts were off.
test('every gh call is bound to the repository origin points at', (t) => {
  const { calls } = fakeGh(t);
  gh(['pr', 'view', '7']);
  assert.deepEqual(calls(), [`promptless ${originRepo()} | pr view 7`]);
});

test('the review comment is posted to that same repository', (t) => {
  const { calls, lastInput } = fakeGh(t);
  upsertComment(7, 'verdict');
  const repo = originRepo();
  assert.equal(calls()[0], `promptless ${repo} | api repos/${repo}/issues/7/comments?per_page=100 --jq [.[] | {id, body}]`);
  assert.equal(calls()[1], `promptless ${repo} | api -X POST repos/${repo}/issues/7/comments --input ${calls()[1].split(' --input ')[1]}`);
  assert.deepEqual(lastInput(), { body: '<!-- glm-security-review -->\nverdict' });
});
