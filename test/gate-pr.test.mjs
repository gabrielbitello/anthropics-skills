import assert from 'node:assert/strict';
import { test } from 'node:test';
import { branchFor, plan, prBody, prTitle } from '../scripts/gate-pr.mjs';

const entry = {
  id: 'acme-mkt/runner',
  sourceId: 'acme-mkt',
  name: 'runner',
  version: '2.0.1',
  upstreamVersion: '2.0.0',
  description: 'Runs the test suite <script>alert(1)</script>',
  source: { repo: 'acme/mkt', commit: 'a'.repeat(40), path: 'plugins/runner', license: 'MIT' },
  components: { skills: 1, commands: 2, agents: 0, hooks: 1, mcp: 0 },
  gate: {
    decision: 'review',
    reasons: [
      { kind: 'script', path: 'scripts/run.sh' },
      { kind: 'hook', path: 'hooks/hooks.json' },
      { kind: 'inline-code', path: 'skills/runner/SKILL.md', blocks: 3, langs: ['bash', 'python'] },
    ],
    runtimeFetchers: [],
  },
  adaptations: [{ rule: 'commands-namespace', file: 'commands/', count: 2 }],
  compatWarnings: [{ detector: 'claude-code-env', file: 'hooks/x.sh', line: 12, detail: '$CLAUDECODE' }],
};

test('branch and title carry the plugin identity', () => {
  assert.equal(branchFor('acme-mkt', 'runner'), 'gate/acme-mkt--runner');
  assert.equal(prTitle(entry), 'harvest(acme-mkt): runner v2.0.1');
});

test('a PR is planned per staged plugin, within the run budget', () => {
  const items = [{ id: 'a/x', outputHash: 'h1' }, { id: 'a/y', outputHash: 'h2' }, { id: 'b/z', outputHash: 'h3' }];
  const remote = (item) => ({ 'a/x': 'h1', 'a/y': 'old' }[item.id] ?? null);
  assert.deepEqual(plan(items, 2, remote).map((p) => [p.id, p.status]), [['a/x', 'up-to-date'], ['a/y', 'update'], ['b/z', 'open']]);
  assert.deepEqual(plan(items, 1, remote).map((p) => [p.id, p.status]), [['a/x', 'up-to-date'], ['a/y', 'update'], ['b/z', 'deferred']]);
});

test('the PR body explains origin, gate reasons, adaptations and warnings without upstream markup', () => {
  const body = prBody(entry, { update: true });
  assert.match(body, /^Runs the test suite alert\(1\)\n/);
  assert.doesNotMatch(body, /<script>/);
  assert.match(body, new RegExp(`\\[\`aaaaaaa\`\\]\\(https://github\\.com/acme/mkt/tree/${'a'.repeat(40)}/plugins/runner\\)`));
  assert.match(body, /- Licença: MIT/);
  assert.match(body, /- Versão: 2\.0\.1 \(upstream 2\.0\.0\) — atualização de um plugin já publicado/);
  assert.match(body, /\*\*contém código que será executado ou texto suspeito\*\*/);
  assert.match(body, /- \*\*Arquivo de script\*\* \(1\): `scripts\/run\.sh`/);
  assert.match(body, /- \*\*Hook\*\* \(1\): `hooks\/hooks\.json`/);
  assert.match(body, /- \*\*Código dentro das instruções\*\* \(1\): `skills\/runner\/SKILL\.md \(3 blocos: bash, python\)`/);
  assert.match(body, /skills 1 · commands 2 · agents 0 · hooks 1 · mcp 0/);
  assert.match(body, /- `commands-namespace` — commands\/ \(2\)/);
  assert.match(body, /- `claude-code-env`: hooks\/x\.sh:12: \$CLAUDECODE/);
});

test('a discovered prose plugin and a runtime fetcher are called out', () => {
  const prose = { ...entry, gate: { decision: 'direct', forced: 'discovered', reasons: [], runtimeFetchers: [] }, adaptations: [] };
  const body = prBody(prose);
  assert.match(body, /vem de uma fonte descoberta pelo próprio harvester/);
  assert.match(body, /Tudo o que vem de uma fonte descoberta passa por PR, mesmo sem código executável\./);
  assert.match(body, /- Nenhuma necessária\./);

  const fetched = prBody({ ...entry, gate: { ...entry.gate, runtimeFetchers: [{ file: '.mcp.json', server: 'ctx', command: 'npx' }] } });
  assert.match(fetched, /⚠️ Baixa código em tempo de execução: `npx` \(ctx\)\. A revisão não cobre esse código\./);
});
