import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addToIndex, contentKey, createIndex, decide, isSameThing, nearItems, normalizeName, prefixedName, similarity,
} from '../scripts/lib/dedup.mjs';

const plugin = (id, fields = {}) => ({
  id,
  sourceId: id.split('/')[0],
  name: id.split('/')[1],
  normalizedName: normalizeName(id.split('/')[1]),
  description: '',
  body: '',
  contentKey: contentKey([['SKILL.md', id]]),
  ...fields,
});

test('names are compared without the words that only say "plugin"', () => {
  assert.equal(normalizeName('claude-code-python-pro-skill'), 'python-pro');
  assert.equal(normalizeName('Python_Pro'), 'python-pro');
  assert.equal(normalizeName('skill-creator'), 'creator');
});

test('identical instructions under another name are a duplicate', () => {
  const index = createIndex();
  addToIndex(index, plugin('acme/alpha', { contentKey: 'k1' }));
  assert.deepEqual(decide(index, plugin('other/beta', { contentKey: 'k1' })),
    { action: 'skip', reason: 'duplicate-content', of: 'acme/alpha' });
});

test('same name, different content: both stay and the newcomer is prefixed', () => {
  const index = createIndex();
  addToIndex(index, plugin('acme/review'));
  assert.deepEqual(decide(index, plugin('other/review', { description: 'x', body: 'y' })),
    { action: 'insert', name: 'other--review', conflict: 'acme/review' });
});

test('a prefixed name never grows past the ZCode limit', () => {
  const name = prefixedName('anthropics-claude-plugins-official', 'a'.repeat(128));
  assert.equal(name.length, 128);
  assert.match(name, /^[a-z0-9][a-z0-9._-]*$/);
});

test('an item never collides with itself', () => {
  const index = createIndex();
  const item = plugin('acme/alpha');
  addToIndex(index, item);
  assert.deepEqual(nearItems(index, item), []);
  assert.deepEqual(decide(index, item), { action: 'insert', name: 'alpha' });
});

test('gray zone: the policy decides', () => {
  const index = createIndex();
  const existing = plugin('acme/commit-helper', {
    description: 'write git commit messages from the diff',
    body: 'Given a diff, write a conventional commit message.',
  });
  addToIndex(index, existing);
  const candidate = plugin('other/commit-writer', {
    description: 'write git commit messages from a diff',
    body: 'Given a diff, write a conventional commit message.',
  });
  const near = nearItems(index, candidate);
  assert.deepEqual(near.map((n) => n.item.id), ['acme/commit-helper']);
  assert.equal(decide(index, candidate, () => 'same').action, 'skip');
  assert.equal(decide(index, candidate, () => 'different').name, 'commit-writer');
  // the real policy decides too; only a policy that cannot decide holds the candidate
  assert.equal(decide(index, candidate).reason, 'duplicate-content');
  assert.deepEqual(decide(index, candidate, () => 'undecided'), { action: 'hold', reason: 'undecided', of: 'acme/commit-helper', sim: near[0].sim });
});

test('pairs that share nothing rare are not even compared', () => {
  const index = createIndex();
  addToIndex(index, plugin('acme/pdf-forms', { description: 'fill pdf forms', body: 'Forms in PDF files.' }));
  assert.deepEqual(nearItems(index, plugin('other/kubernetes-rollout', { description: 'roll out deployments', body: 'Deployments and rollouts.' })), []);
});

// The policy: the files are compared, and above 90% of equal content the two are the same thing.
test('a republished skill is the same thing', () => {
  const a = plugin('acme/api-review', {
    description: 'review REST APIs for errors',
    body: 'Check every endpoint for validation, auth and error handling.',
  });
  const b = plugin('other/rest-api-audit', {
    description: 'review REST APIs for mistakes',
    body: 'Check each endpoint for validation, auth and error handling.',
  });
  assert.equal(isSameThing(b, a, similarity(b, a)), 'same');
});

test('two skills that only share boilerplate are different things', () => {
  const a = plugin('acme/react-components', {
    description: 'build react components with hooks',
    body: 'Structure. Props. Hooks. Testing notes.',
  });
  const b = plugin('other/vue-components', {
    description: 'build vue components with composables',
    body: 'Structure. Props. Composables. Testing notes.',
  });
  assert.equal(isSameThing(b, a, similarity(b, a)), 'different');
});

const lines = (count, text) => Array.from({ length: count }, (_, i) => text(i)).join('\n');

test('two plugins that only open with the same file are different things', () => {
  // alike where a body cut at the first 20,000 characters would look, different as a whole
  const shared = lines(240, (i) => `Shared line ${i} of the first file, long enough to count as content.`);
  const own = (topic) => lines(600, (i) => `A line of its own about ${topic}, number ${i}, long enough to count as content.`);
  const a = plugin('acme/backend', { files: [['agents/architect.md', shared], ['skills/queues/SKILL.md', own('queues')]] });
  const b = plugin('other/api', { files: [['agents/architect.md', shared], ['skills/fastapi/SKILL.md', own('fastapi')]] });
  assert.equal(isSameThing(b, a), 'different');
});

test('a plugin republished with a few lines reworded, or under other file names, is the same thing', () => {
  const file = (name) => lines(200, (i) => `Line ${i} of ${name}: ${i === 7 ? 'reworded here' : 'the usual wording of a long instruction line, as a plugin would have it.'}`);
  const a = plugin('acme/review', { files: [['skills/review/SKILL.md', file('review')], ['agents/reviewer.md', file('reviewer')]] });
  const reworded = plugin('other/review', { files: [['skills/review/SKILL.md', file('audit')], ['agents/reviewer.md', file('auditor')]] });
  const renamed = plugin('other/audit', { files: [['skills/audit/SKILL.md', file('review')], ['agents/auditor.md', file('reviewer')]] });
  assert.equal(isSameThing(reworded, a), 'same');
  assert.equal(isSameThing(renamed, a), 'same');
});

test('the same name over nearly the same text is a copy, not a second plugin', () => {
  const index = createIndex();
  const text = (word) => `Read the whole diff before writing anything. Then list every ${word} you find in it, one per line, with the file and the line number, and say how to fix each one.`;
  addToIndex(index, plugin('acme/review', { description: 'review pull requests for mistakes', body: text('mistake') }));
  assert.equal(decide(index, plugin('other/review', { description: 'review pull requests for errors', body: text('error') })).reason, 'duplicate-content');
});

test('a shared name prefix alone does not make two plugins alike', () => {
  const index = createIndex();
  addToIndex(index, plugin('volt/voltagent-infra', {
    description: 'Cloud infrastructure specialists',
    body: 'Kubernetes, Terraform, networking and incident response runbooks.',
  }));
  assert.deepEqual(nearItems(index, plugin('volt/voltagent-data-ai', {
    description: 'Data and AI specialists',
    body: 'Pipelines, warehouse modeling, model evaluation and MLOps.',
  })), []);
});
