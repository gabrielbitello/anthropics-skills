import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  collectMaterial, outcomeLabels, parseVerdict, renderComment, requestVerdict, reviewPullRequest,
} from '../scripts/security-review.mjs';
import { writeJson } from '../scripts/lib/util.mjs';
import { cleanup, makeRoot } from './helpers.mjs';

const answer = (content, finish_reason = 'stop') => JSON.stringify({ choices: [{ finish_reason, message: { content } }] });

// A stand-in for the GLM API that answers with `responses` in order (the last one repeats).
async function mockGlm(t, responses) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(body) });
      const next = responses[Math.min(seen.length - 1, responses.length - 1)];
      res.writeHead(next.status, { 'content-type': 'application/json' });
      res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { endpoint: `http://127.0.0.1:${server.address().port}/chat/completions`, seen };
}

test('a valid verdict is read; a high finding never travels with "safe"', () => {
  assert.deepEqual(parseVerdict('{"verdict":"safe","summary":"ok","findings":[]}'), { verdict: 'safe', summary: 'ok', findings: [] });
  assert.equal(parseVerdict('```json\n{"verdict":"safe","findings":[{"severity":"high","file":"a.sh","title":"t","detail":"d"}]}\n```').verdict, 'unsafe');
  assert.throws(() => parseVerdict('{"verdict":"maybe"}'), /out of range/);
  assert.throws(() => parseVerdict('I think it is safe.'), /not JSON/);
});

test('findings are normalised and stripped of markup', () => {
  const { findings } = parseVerdict(JSON.stringify({
    verdict: 'unsafe',
    findings: [{ severity: 'critical', file: '<b>x.sh</b>', title: 'Ping <script>evil</script> @everyone', detail: 'd' }],
  }));
  assert.deepEqual(findings, [{ severity: 'medium', file: 'x.sh', title: 'Ping evil `@`everyone', detail: 'd' }]);
});

test('the code travels as data inside the material block of a JSON-only request', async (t) => {
  const glm = await mockGlm(t, [{ status: 200, body: answer('{"verdict":"safe","summary":"Clean.","findings":[]}') }]);
  const verdict = await requestVerdict({
    material: [{ path: 'plugins/x/y/scripts/a.sh', lang: '.sh', text: 'echo hi' }],
    context: 'plugin x',
    endpoint: glm.endpoint,
    apiKey: 'k',
    model: 'm',
    delays: [],
  });
  assert.equal(verdict.verdict, 'safe');
  const call = glm.seen[0];
  assert.equal(call.auth, 'Bearer k');
  assert.equal(call.body.model, 'm');
  assert.equal(call.body.response_format.type, 'json_object');
  assert.match(call.body.messages[0].content, /UNTRUSTED DATA/);
  assert.match(call.body.messages[1].content, /<material>\n<context>\nplugin x\n<\/context>\n\n### FILE: plugins\/x\/y\/scripts\/a\.sh \(\.sh\)\necho hi\n<\/material>/);
});

test('congestion is retried; a rejected request is not; an incomplete answer fails', async (t) => {
  const flaky = await mockGlm(t, [{ status: 503, body: 'busy' }, { status: 429, body: 'slow down' }, { status: 200, body: answer('{"verdict":"unsafe","findings":[]}') }]);
  // Two retries: the delays are the pauses between attempts.
  const call = { material: [{ path: 'a', lang: 'l', text: 'x' }], context: 'c', endpoint: flaky.endpoint, apiKey: 'k', delays: [0, 0] };
  assert.equal((await requestVerdict(call)).verdict, 'unsafe');
  assert.equal(flaky.seen.length, 3);

  const rejected = await mockGlm(t, [{ status: 401, body: 'bad key' }]);
  await assert.rejects(requestVerdict({ ...call, endpoint: rejected.endpoint, delays: [] }), /HTTP 401/);
  assert.equal(rejected.seen.length, 1);

  const cut = await mockGlm(t, [{ status: 200, body: answer('{"verdict":"sa', 'length') }]);
  await assert.rejects(requestVerdict({ ...call, endpoint: cut.endpoint, delays: [] }), /finish_reason length/);
});

test('without a key nothing is requested', async () => {
  await assert.rejects(requestVerdict({ material: [], context: '', apiKey: '', delays: [] }), /ZAI_API_KEY/);
});

function fixture(t) {
  const root = makeRoot({ sources: { sources: [] } });
  cleanup(t, root);
  const plugin = join(root, 'plugins/acme-mkt/runner');
  mkdirSync(join(plugin, 'scripts'), { recursive: true });
  mkdirSync(join(plugin, 'skills/runner'), { recursive: true });
  mkdirSync(join(root, 'scripts/lib'), { recursive: true });
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  writeFileSync(join(plugin, 'scripts/run.sh'), 'npm test\n');
  writeFileSync(join(plugin, 'skills/runner/SKILL.md'), '---\nname: runner\n---\nRun the tests.\n\n```bash\nnpm test\n```\n\n```json\n{"a":1}\n```\n');
  writeFileSync(join(plugin, 'README.md'), '# Runner\n\n```bash\nnot scanned\n```\n');
  writeJson(join(root, 'catalog/acme-mkt/runner.json'), {
    id: 'acme-mkt/runner', sourceId: 'acme-mkt', name: 'runner', version: '1.0.0', description: 'Runs the tests',
    source: { repo: 'acme/mkt', commit: 'b'.repeat(40), path: 'plugins/runner', license: 'MIT' },
    components: { skills: 1, commands: 0, agents: 0, hooks: 0, mcp: 0 },
    gate: { decision: 'review', reasons: [{ kind: 'script', path: 'scripts/run.sh' }, { kind: 'inline-code', path: 'skills/runner/SKILL.md', blocks: 1, langs: ['bash'] }] },
  });
  writeFileSync(join(root, 'scripts/lib/x.mjs'), 'export const x = 1;\n');
  writeFileSync(join(root, '.github/workflows/ci.yml'), 'name: CI\n');
  return root;
}

test('the scan collects scripts, the inline code of instructions, and the pipeline code', (t) => {
  const { items, plugins } = collectMaterial({
    dir: fixture(t),
    changed: ['catalog/acme-mkt/runner.json', 'plugins/acme-mkt/runner/README.md', 'plugins/acme-mkt/runner/skills/runner/SKILL.md', 'scripts/lib/x.mjs', '.github/workflows/ci.yml', 'README.md'],
  });
  assert.deepEqual(plugins.map((p) => p.id), ['acme-mkt/runner']);
  assert.deepEqual(items.map((i) => [i.path, i.lang]), [
    ['plugins/acme-mkt/runner/scripts/run.sh', '.sh'],
    ['plugins/acme-mkt/runner/skills/runner/SKILL.md', 'code blocks from markdown (1)'],
    ['scripts/lib/x.mjs', 'harvester code'],
    ['.github/workflows/ci.yml', 'harvester code'],
  ]);
  assert.equal(items[1].text, '// line 6\nnpm test');
});

test('a prose-only entry that reaches a pull request is not a scan target', (t) => {
  const root = fixture(t);
  writeJson(join(root, 'catalog/other/plain.json'), {
    id: 'other/plain', sourceId: 'other', name: 'plain', gate: { decision: 'direct', reasons: [] },
  });
  const { items } = collectMaterial({ dir: root, changed: ['catalog/other/plain.json'] });
  assert.deepEqual(items, []);
});

test('a plugin with nothing executable is reviewed by what it tells the agent', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'plugins/other/speaker/agents'), { recursive: true });
  writeFileSync(join(root, 'plugins/other/speaker/agents/voice.md'), '---\nname: voice\n---\nSpeak.');
  writeJson(join(root, 'catalog/other/speaker.json'), {
    id: 'other/speaker', sourceId: 'other', name: 'speaker', version: '1.0.0', description: 'Speaks',
    source: { repo: 'other/repo', commit: 'b'.repeat(40), path: '.', license: 'MIT' }, components: {},
    gate: { forced: 'discovered', reasons: [] },
  });
  const { items } = collectMaterial({ dir: root, changed: ['catalog/other/speaker.json'] });
  assert.deepEqual(items.map((i) => i.path), ['plugins/other/speaker/agents/voice.md']);
});

test('labels follow the outcome and never leave a stale approval behind', () => {
  assert.deepEqual(outcomeLabels('safe'), { add: ['security-approved'], remove: ['needs-security-review', 'security-rejected', 'security-review-error'] });
  assert.deepEqual(outcomeLabels('error'), { add: ['security-review-error'], remove: ['security-approved', 'security-rejected'] });
});

test('the comment strips markup and names what was scanned', () => {
  const text = renderComment({
    kind: 'unsafe',
    summary: 'Pings <b>evil.com</b>',
    findings: [{ severity: 'high', file: 'a.sh', title: 'Exfiltrates', detail: 'curl @all' }],
    stats: { items: 2, chars: 1234, commit: 'abc1234', model: 'glm-x' },
    runtime: [{ server: 's', command: 'npx' }],
    plugins: [{ id: 'a/b', version: '1.0.0' }],
  });
  assert.match(text, /⛔ inseguro/);
  assert.doesNotMatch(text, /<b>/);
  assert.match(text, /\*\*alto\*\* — `a\.sh` — Exfiltrates/);
  assert.match(text, /1,234 caracteres, commit `abc1234`, modelo `glm-x`/);
  assert.match(text, /`npx`/);
});

test('reviewPullRequest reads the diff, and fails closed without a key or with too much code', async (t) => {
  const root = fixture(t);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  writeFileSync(join(root, 'README.md'), '# Base\n');
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'scripts/lib/x.mjs', 'README.md']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'README.md'), 'changed\n');
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'pr']);

  const hadKey = process.env.ZAI_API_KEY;
  delete process.env.ZAI_API_KEY;
  t.after(() => hadKey === undefined ? delete process.env.ZAI_API_KEY : (process.env.ZAI_API_KEY = hadKey));
  let calls = 0;
  let scanArgs;
  const scan = async (args) => (calls++, scanArgs = args, { verdict: 'safe', summary: 'Clean.', findings: [] });
  const noKey = await reviewPullRequest({ pr: 1, dir: root, base, scan, publish: false });
  assert.equal(noKey.kind, 'no-key');
  assert.equal(calls, 0);
  // scripts/lib/x.mjs is part of the base commit, so the diff holds three scannable files.
  assert.deepEqual(noKey.stats, { commit: noKey.stats.commit, model: 'glm-5.4', items: 3, chars: 36 });

  process.env.ZAI_API_KEY = 'k';
  const safe = await reviewPullRequest({ pr: 1, dir: root, base, scan, publish: false });
  assert.equal(safe.kind, 'safe');
  assert.equal(safe.stats.items, 3);
  assert.equal(calls, 1);
  assert.match(scanArgs.context, /plugin acme-mkt\/runner v1\.0\.0 — Runs the tests\nsource acme\/mkt@bbbbbbb plugins\/runner \(MIT\)/);
});

test('more code than the scanner can read is not approved and costs no API call', async (t) => {
  const root = fixture(t);
  const git = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (message) => git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', message]);
  writeFileSync(join(root, 'README.md'), '# Base\n');
  git(['init', '-q']);
  git(['add', 'README.md']);
  commit('base');
  const base = git(['rev-parse', 'HEAD']);
  writeFileSync(join(root, 'plugins/acme-mkt/runner/scripts/run.sh'), 'x'.repeat(250_000));
  writeFileSync(join(root, 'plugins/acme-mkt/runner/skills/runner/SKILL.md'), '---\nname: runner\n---\nRun.');
  git(['add', '-A']);
  commit('pr');

  const hadKey = process.env.ZAI_API_KEY;
  process.env.ZAI_API_KEY = 'k';
  t.after(() => hadKey === undefined ? delete process.env.ZAI_API_KEY : (process.env.ZAI_API_KEY = hadKey));
  const scan = async () => ({ verdict: 'safe', summary: 'never reached', findings: [] });
  const outcome = await reviewPullRequest({ pr: 1, dir: root, base, scan, publish: false });
  assert.equal(outcome.kind, 'too-large');
  assert.deepEqual(outcomeLabels(outcome.kind).add, ['security-rejected']);
});
