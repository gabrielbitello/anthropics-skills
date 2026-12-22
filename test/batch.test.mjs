import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { combine, jobsOf, plan, split } from '../scripts/lib/batch.mjs';

const NONE = { skills: 0, commands: 0, agents: 0, hooks: 0, mcp: 0 };
const MARK = ' \u23ce';

const scratch = (t) => {
  const reviews = mkdtempSync(join(tmpdir(), 'reviews-'));
  t.after(() => rmSync(reviews, { recursive: true, force: true }));
  return reviews;
};

// A prepared material under reviews/<pr>/: the manifest, and one file per item as review.mjs writes them.
function materialAt(reviews, pr, { id = 'acme-mkt/a', sizes = [1000], reasons = [{ kind: 'inline-code', path: 'skills/a/SKILL.md', blocks: 1 }], components = { ...NONE, skills: 1 }, fetchers = [], lang = 'code blocks from markdown (1)', line = 'code' } = {}) {
  const dir = join(reviews, String(pr));
  mkdirSync(dir, { recursive: true });
  const items = sizes.map((size, i) => {
    const file = `${String(i + 1).padStart(2, '0')}-item.txt`;
    writeFileSync(join(dir, file), `### FILE: plugins/${id}/item${i} (${lang})\n\n${line.repeat(Math.ceil(size / line.length)).slice(0, size)}\n`);
    return { file, path: `plugins/${id}/item${i}`, lang, chars: size };
  });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ pr, sha: 'a'.repeat(40), items, plugins: [{ id, version: '1.0.0', description: 'what it does', source: { repo: 'acme/mkt', commit: 'a'.repeat(40), license: 'MIT' }, discovered: false, components, gate: { decision: 'review', reasons, runtimeFetchers: fetchers }, compatWarnings: [] }] }));
}
const itemsOf = (reviews, pr) => JSON.parse(readFileSync(join(reviews, String(pr), 'manifest.json'), 'utf8')).items;
const waiting = (...numbers) => numbers.map((number) => ({ number, state: 'to review', title: `harvest: ${number}` }));

test('small prose goes ten together; a script, a hook, a server, a binary or a long material is read alone', (t) => {
  const reviews = scratch(t);
  for (const pr of [1, 2, 3]) materialAt(reviews, pr, { id: `acme-mkt/p${pr}` });
  materialAt(reviews, 4, { id: 'acme-mkt/hook', components: { ...NONE, hooks: 1 }, reasons: [{ kind: 'hook', path: 'hooks/hooks.json' }] });
  materialAt(reviews, 5, { id: 'acme-mkt/server', components: { ...NONE, mcp: 1 }, reasons: [{ kind: 'mcp', path: '.mcp.json' }] });
  materialAt(reviews, 6, { id: 'acme-mkt/elf', reasons: [{ kind: 'binary', path: 'bin/tool' }], lang: 'binary file (ELF)' });
  materialAt(reviews, 7, { id: 'acme-mkt/injected', reasons: [{ kind: 'prompt-injection', path: 'README.md' }] });
  materialAt(reviews, 8, { id: 'acme-mkt/runner', fetchers: [{ server: 'x', command: 'npx', file: '.mcp.json' }] });
  materialAt(reviews, 9, { id: 'acme-mkt/big', sizes: [80_000, 80_000] });
  materialAt(reviews, 10, { id: 'acme-mkt/prose', sizes: [2000], reasons: [] }); // a discovered source, code or not
  const p = plan([...waiting(1, 2, 3, 4, 5, 6, 7, 8, 9, 10), { number: 12, state: 'ready to publish', title: 'done' }], { reviews });
  assert.deepEqual(p.batches, [[1, 2, 3, 10]]);
  assert.deepEqual(p.own.map((o) => [o.pr, o.parts]), [[4, undefined], [5, undefined], [6, undefined], [7, undefined], [8, undefined], [9, 2]]);
  assert.deepEqual(p.other, []);
  assert.deepEqual(JSON.parse(readFileSync(join(reviews, '9', 'parts.json'), 'utf8')), [['01-item.txt'], ['02-item.txt']]);
  assert.deepEqual(jobsOf(p).map((job) => [job.kind, job.file, job.output]), [
    ['batch', 'batch-1_2_3_10.txt', 'batch-1_2_3_10.verdicts.json'],
    ['own', '4/combined-all.txt', '4/verdict.json'],
    ['own', '5/combined-all.txt', '5/verdict.json'],
    ['own', '6/combined-all.txt', '6/verdict.json'],
    ['own', '7/combined-all.txt', '7/verdict.json'],
    ['own', '8/combined-all.txt', '8/verdict.json'],
    ['part', '9/combined-part-1.txt', '9/findings-1.json'],
    ['part', '9/combined-part-2.txt', '9/findings-2.json'],
  ]);
  // A pull request whose material is not there yet is no job.
  assert.deepEqual(plan(waiting(13), { reviews }), { batches: [], own: [], other: [{ pr: 13, state: 'no material yet' }] });
  // Ten is the most a batch holds: twelve small ones make two batches.
  const twelve = Array.from({ length: 12 }, (_, i) => 100 + i);
  for (const pr of twelve) materialAt(reviews, pr, { id: `acme-mkt/r${pr}` });
  assert.deepEqual(plan(waiting(...twelve), { reviews }).batches.map((b) => b.length), [10, 2]);
});

test('the file of a job holds every item whole, and no line too long for a reader', (t) => {
  const reviews = scratch(t);
  materialAt(reviews, 1, { id: 'acme-mkt/a', sizes: [3000, 5000] });
  materialAt(reviews, 2, { id: 'acme-mkt/b', sizes: [5000], line: 'x'.repeat(5000) });
  assert.equal(combine(reviews, { kind: 'batch', prs: [1, 2], file: 'batch-1_2.txt' }), 'batch-1_2.txt');
  const text = readFileSync(join(reviews, 'batch-1_2.txt'), 'utf8');
  assert.match(text, /Pull request #1  ·  commit a{40}/);
  assert.match(text, /Gate reasons: inline-code in skills\/a\/SKILL\.md \(1 block\)/);
  assert.ok(text.split('\n').every((line) => Buffer.byteLength(line) <= 1504), 'a reader would cut a line');
  assert.match(text, / ⏎\n/);
  const whole = text.split(`${MARK}\n`).join('');
  for (const pr of [1, 2]) for (const item of itemsOf(reviews, pr)) assert.ok(whole.includes(readFileSync(join(reviews, String(pr), item.file), 'utf8').trimEnd()), `${item.path} is not whole`);

  // A part holds only its own items.
  writeFileSync(join(reviews, '1', 'parts.json'), JSON.stringify([['01-item.txt'], ['02-item.txt']]));
  combine(reviews, { kind: 'part', pr: 1, part: 1, of: 2, file: '1/combined-part-1.txt' });
  const part = readFileSync(join(reviews, '1', 'combined-part-1.txt'), 'utf8');
  assert.match(part, /item0 \(/);
  assert.doesNotMatch(part, /item1 \(/);
});

test('the verdicts of a batch become one verdict.json per pull request; a file that cannot be read is left alone', (t) => {
  const reviews = scratch(t);
  materialAt(reviews, 1);
  materialAt(reviews, 2);
  const finding = { severity: 'medium', file: 'x', title: 't', detail: 'd' };
  writeFileSync(join(reviews, 'batch-1_2.verdicts.json'), JSON.stringify([{ pr: 2, verdict: 'safe', summary: 'fine', findings: [] }, { pr: 1, verdict: 'unsafe', summary: 'not fine', findings: [finding] }]));
  writeFileSync(join(reviews, 'batch-8_8.verdicts.json'), '[{"pr": 8},');
  writeFileSync(join(reviews, 'batch-9_9.verdicts.json'), '[{"pr": 9}]');
  const { done, refused } = split(reviews);
  assert.deepEqual(done, [2, 1]);
  assert.deepEqual(JSON.parse(readFileSync(join(reviews, '1', 'verdict.json'), 'utf8')), { verdict: 'unsafe', summary: 'not fine', findings: [finding] });
  assert.deepEqual(refused, ['batch-8_8.verdicts.json is not JSON', 'batch-9_9.verdicts.json is not a list of {pr, verdict, summary, findings}']);
  assert.deepEqual(readdirSync(reviews).filter((f) => f.startsWith('batch-')).sort(), ['batch-1_2.verdicts.done', 'batch-8_8.verdicts.json', 'batch-9_9.verdicts.json']);
});
