import assert from 'node:assert/strict';
import { test } from 'node:test';
import { categorize, skillCategory } from '../scripts/lib/category.mjs';

test('upstream categories map onto the seven ZCode labels', () => {
  assert.equal(categorize({ category: 'development' }), 'developer-tools');
  assert.equal(categorize({ category: 'Database' }), 'developer-tools');
  assert.equal(categorize({ category: 'templates' }), 'template');
  assert.equal(categorize({ category: 'design' }), 'utilities');
  assert.equal(categorize({ category: 'payments' }), 'finance');
  assert.equal(categorize({ category: 'productivity' }), 'productivity');
});

test('without an upstream category the name and description decide', () => {
  assert.equal(categorize({ name: 'pdf-forms', description: 'Fill PDF forms' }), 'productivity');
  assert.equal(categorize({ name: 'k8s-rollout', description: 'Roll out Kubernetes deployments' }), 'developer-tools');
  assert.equal(categorize({ name: 'invoice-parser', description: 'Parse invoices' }), 'finance');
  assert.equal(categorize({ name: 'contract-review', description: 'Review contracts for risk' }), 'legal');
  assert.equal(categorize({ name: 'slack-gif-creator', description: 'Animated GIFs for Slack' }), 'other');
});

test("this repo's own skills keep their hand-picked categories", () => {
  assert.equal(skillCategory('docx', ''), 'productivity');
  assert.equal(skillCategory('mcp-builder', ''), 'developer-tools');
  assert.equal(skillCategory('doc-coauthoring', 'Co-author documentation and proposals'), 'productivity');
});
