import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GENERIC, INTEREST, PROBES, triage } from '../scripts/lib/triage.mjs';

const themes = (text) => triage(text).themes;

test('a term is read whole, without case, across a space or a hyphen, with any ending after a stem', () => {
  assert.deepEqual(themes('Skills for eBPF tracing and Prompt-Injection defence'), ['agent', 'kernel']);
  assert.deepEqual(themes('Model-checking, decompilers and a disassembler: work for a proof assistant'), ['formal', 'reverse']);
});

test('a word with a second meaning is not a niche', () => {
  assert.deepEqual(themes('Trust the rust ecosystem, adjust, coaster, dockerfile'), []);
  assert.deepEqual(themes('A vault for your payload in the kernel sandbox scheme, a scheme for metadata'), []);
});

test('a niche ranks above what the marketplace is full of', () => {
  const niche = triage('Property-based testing over CRDTs, with a query planner and a storage engine');
  const common = triage('AI-powered pull request review with TDD, unit tests and commit messages');
  assert.deepEqual([niche.score, niche.rank, niche.themes], [6, 'high', ['database', 'distributed', 'testing']]);
  assert.deepEqual([common.score, common.rank], [-3, 'off']);
  assert.deepEqual(common.common, ['commit', 'pull request', 'tdd', 'unit test']);
});

test('a common subject does not undo a niche: an eBPF tracer observes, monitors and debugs', () => {
  const tracer = triage('eBPF observability: tracing, monitoring and logging for Linux kernel debugging');
  assert.deepEqual([tracer.score, tracer.themes], [2, ['kernel']]);
  assert.ok(tracer.common.length >= 3);
});

test('a short exact name is not punished; nothing to read is', () => {
  assert.deepEqual(triage('ebpf'), { score: 2, rank: 'look', themes: ['kernel'], common: [] });
  assert.equal(triage('').score, -2);
  assert.equal(triage('A helper').score, -2);
});

test('every theme has a probe of its own, and each probe finds its theme', () => {
  assert.equal(new Set(PROBES).size, PROBES.length);
  for (const probe of PROBES) assert.deepEqual(themes(probe).length, 1, probe);
});

test('a match is traced back to its term, separators and endings included', () => {
  assert.equal(INTEREST.groupOf('PROMPT  INJECTION'), 'agent');
  assert.equal(INTEREST.groupOf('decompiling'), 'reverse');
  assert.equal(INTEREST.groupOf('Ghidra'), 'reverse');
  assert.equal(GENERIC.groupOf('pull-requests'), 'common');
  assert.equal(INTEREST.groupOf('nothing of the sort'), null);
});
