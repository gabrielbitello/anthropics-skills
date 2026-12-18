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
  assert.deepEqual(decide(index, candidate), { action: 'hold', reason: 'undecided', of: 'acme/commit-helper', sim: near[0].sim });
});

test('pairs that share nothing rare are not even compared', () => {
  const index = createIndex();
  addToIndex(index, plugin('acme/pdf-forms', { description: 'fill pdf forms', body: 'Forms in PDF files.' }));
  assert.deepEqual(nearItems(index, plugin('other/kubernetes-rollout', { description: 'roll out deployments', body: 'Deployments and rollouts.' })), []);
});

// The policy itself. Remove `todo` when implementing isSameThing.
test('a republished skill is the same thing', { todo: true }, () => {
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

test('two skills that only share boilerplate are different things', { todo: true }, () => {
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
