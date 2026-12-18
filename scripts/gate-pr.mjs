// Turns the plugins that scripts/harvest.mjs staged under .harvest/review into pull
// requests: one per plugin, on gate/<source>--<plugin>, with the files already in their
// final place, so a merge needs nothing else.
//
//   node scripts/gate-pr.mjs [--max 10] [--scan] [--dry-run]
//
// --max caps how many PRs one run may open or update; the rest waits for the next run.
// --scan runs the security review right after each PR, since GitHub does not trigger
// workflows for pull requests opened with the workflow token.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateMarketplace } from './generate-marketplace.mjs';
import { LABELS, ensureLabels, gh, mergeIfApproved, prLabels, setLabels } from './lib/pr.mjs';
import { NAME_RE, readJson, writeJson } from './lib/util.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const STAGED = join(root, '.harvest', 'review');
const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const REASON = { script: 'Arquivo de script', 'inline-code': 'Código dentro das instruções', mcp: 'Servidor MCP', hook: 'Hook' };

const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const branchFor = (sourceId, name) => `gate/${sourceId}--${name}`;
export const prTitle = (entry) => `harvest(${entry.sourceId}): ${entry.name} v${entry.version}`;

// Decides what each staged plugin needs. `remoteHashOf` gives the outputHash recorded
// on the PR branch, or null when there is none yet.
export function plan(items, max, remoteHashOf) {
  let touched = 0;
  return items.map((item) => {
    if (touched >= max) return { ...item, status: 'deferred' };
    const remote = remoteHashOf(item);
    if (remote === item.outputHash) return { ...item, status: 'up-to-date' };
    touched++;
    return { ...item, status: remote === null ? 'open' : 'update' };
  });
}

// Upstream text is untrusted markdown: no HTML, no @mentions, no table or code escapes.
const md = (text) => String(text ?? '').replace(/<[^>]*>/g, '').replace(/[`|@]/g, (c) => (c === '|' ? '\\|' : c === '`' ? "'" : '`@`')).slice(0, 300);

export function prBody(entry, { update = false } = {}) {
  const byKind = new Map();
  for (const reason of entry.gate.reasons) {
    const where = reason.kind === 'inline-code' ? `${reason.path} (${reason.blocks} blocos: ${reason.langs.join(', ')})` : reason.path;
    byKind.set(reason.kind, [...(byKind.get(reason.kind) ?? []), where]);
  }
  const list = (things) => (things.length > 6 ? [...things.slice(0, 6), `e mais ${things.length - 6}`] : things);
  const warnings = new Map();
  for (const warning of entry.compatWarnings ?? []) {
    warnings.set(warning.detector, [...(warnings.get(warning.detector) ?? []), `${warning.file}${warning.line ? `:${warning.line}` : ''}: ${warning.detail}`]);
  }
  return [
    md(entry.description),
    '',
    `Este plugin foi colhido automaticamente e ${entry.gate.forced ? 'vem de uma fonte descoberta pelo próprio harvester' : '**contém código que será executado**'}, então ele só chega à \`main\` depois da varredura de segurança.`,
    '',
    '### Origem',
    `- Repo: \`${entry.source.repo}\` @ [\`${entry.source.commit.slice(0, 7)}\`](https://github.com/${entry.source.repo}/tree/${entry.source.commit}/${entry.source.path === '.' ? '' : entry.source.path}) — \`${entry.source.path}\``,
    `- Licença: ${entry.source.license}`,
    `- Versão: ${entry.version}${entry.upstreamVersion && entry.upstreamVersion !== entry.version ? ` (upstream ${entry.upstreamVersion})` : ''}${update ? ' — atualização de um plugin já publicado' : ''}`,
    '',
    '### Por que este PR',
    ...(entry.gate.forced && !entry.gate.reasons.length
      ? ['Tudo o que vem de uma fonte descoberta passa por PR, mesmo sem código executável.']
      : [...byKind].map(([kind, where]) => `- **${REASON[kind] ?? kind}** (${where.length}): ${list(where).map((w) => `\`${md(w)}\``).join(', ')}`)),
    '',
    '### Componentes',
    Object.entries(entry.components).map(([kind, count]) => `${kind} ${count}`).join(' · '),
    '',
    '### Adaptações para o ZCode',
    entry.adaptations.length ? entry.adaptations.map((a) => `- \`${a.rule}\` — ${a.file} (${a.count})`) : '- Nenhuma necessária.',
    '',
    '### Avisos de compatibilidade',
    warnings.size
      ? [...warnings].map(([detector, where]) => `- \`${detector}\`: ${list(where).slice(0, 3).map((w) => md(w)).join('; ')}${where.length > 3 ? ` (+${where.length - 3})` : ''}`)
      : '- Nenhum.',
    ...(entry.gate.runtimeFetchers.length
      ? ['', '⚠️ Baixa código em tempo de execução: ' + entry.gate.runtimeFetchers.map((r) => `\`${r.command}\` (${r.server})`).join(', ') + '. A varredura não cobre esse código.']
      : []),
    '',
    '### Fluxo',
    '1. O workflow **Security review** envia ao GLM os trechos listados acima e registra o veredito em um comentário deste PR.',
    "2. `security-approved` → pronto para o merge. `security-rejected` → não fazer o merge sem revisar os achados.",
    '3. Os arquivos já estão no lugar final: o merge não precisa de mais nada. O `marketplace.json` é regenerado em seguida pelo workflow **Catalog**.',
    '',
  ].join('\n');
}

function openPr(branch) {
  const number = gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[0].number']);
  return number ? String(number) : null;
}

// The entry recorded on the PR branch, so a run can tell an up-to-date PR from a stale one.
function remoteState(branch, catalogRel) {
  if (!git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])) return { branch: false };
  git(['fetch', '--quiet', 'origin', `refs/heads/${branch}`]);
  const sha = git(['rev-parse', 'FETCH_HEAD']);
  try {
    return { branch: true, sha, outputHash: JSON.parse(git(['show', `FETCH_HEAD:${catalogRel}`])).outputHash };
  } catch {
    return { branch: true, sha };
  }
}

function scanPullRequest(pr) {
  try {
    execFileSync(process.execPath, [join(root, 'scripts', 'security-review.mjs'), '--pr', pr, '--dir', root, '--base', 'origin/main'], {
      cwd: root, stdio: 'inherit', env: { ...process.env, HARVEST_SKIP_CHECKS: 'true' },
    });
  } catch (err) {
    return { state: 'OPEN', error: String(err.stderr ?? err.message).slice(0, 200) };
  }
  const state = gh(['pr', 'view', pr, '--json', 'state', '--jq', '.state']);
  return { state, merged: state === 'MERGED' };
}

async function handle(item, { scan, dryRun, autoMerge, remoteStateOf }) {
  const entry = readJson(join(STAGED, item.sourceId, `${item.name}.json`));
  if (!NAME_RE.test(item.name) || !SOURCE_ID.test(item.sourceId) || entry.name !== item.name) throw new Error('unexpected id, refusing to continue');
  const branch = branchFor(item.sourceId, item.name);
  let pr = openPr(branch);

  if (item.status === 'up-to-date') {
    if (!pr) return { id: item.id, status: 'up-to-date' };
    const labels = prLabels(pr);
    // An approval earned while auto-merge was still off is honoured on a later run.
    if (labels.includes(LABELS.approved)) {
      return { id: item.id, status: 'up-to-date', pr: Number(pr), scan: { merged: mergeIfApproved(pr, { autoMerge, skipChecks: true }) === 'merged' } };
    }
    // A scan that failed before (no key, quota) gets another chance on a later run.
    if (scan && labels.includes(LABELS.error)) {
      git(['checkout', '-q', '--detach', 'FETCH_HEAD']);
      return { id: item.id, status: 'up-to-date', pr: Number(pr), scan: scanPullRequest(pr) };
    }
    return { id: item.id, status: 'up-to-date', pr: Number(pr) };
  }
  if (dryRun) return { id: item.id, status: item.status, branch, pr: pr ? Number(pr) : null };

  const pluginRel = `plugins/${item.sourceId}/${item.name}`;
  const catalogRel = `catalog/${item.sourceId}/${item.name}.json`;
  // Start from a clean main even if an earlier pull request failed halfway.
  git(['reset', '-q', '--hard', 'HEAD']);
  git(['checkout', '-q', '-B', branch, 'origin/main']);
  git(['clean', '-fdq', '--', 'plugins', 'catalog']);
  if (existsSync(join(root, pluginRel))) git(['rm', '-r', '-q', '--', pluginRel]);
  cpSync(join(STAGED, item.sourceId, item.name), join(root, pluginRel), { recursive: true });
  writeJson(join(root, catalogRel), entry);
  git(['add', '--', pluginRel, catalogRel]);
  git([...BOT, 'commit', '-q', '-m', `${prTitle(entry)}${item.prior ? ' (update)' : ''}`]);
  git(['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${remoteStateOf(item).sha ?? ''}`, 'origin', branch]);

  const bodyFile = join(root, '.harvest', 'pr-body.md');
  writeFileSync(bodyFile, prBody(entry, { update: item.prior }));
  if (pr) {
    gh(['pr', 'edit', pr, '--title', prTitle(entry), '--body-file', bodyFile]);
    setLabels(pr, { add: [LABELS.pending], remove: [LABELS.approved] });
  } else {
    pr = gh(['pr', 'create', '--base', 'main', '--head', branch, '--title', prTitle(entry), '--body-file', bodyFile, '--label', LABELS.harvest, '--label', LABELS.pending]).split('/').pop();
  }
  const result = { id: item.id, status: item.status, pr: Number(pr), branch };
  if (scan) result.scan = scanPullRequest(pr);
  return result;
}

// A merge done with the workflow token triggers no workflow, so the catalog is rebuilt here.
function regenerateCatalog() {
  git(['fetch', '--quiet', 'origin', 'main']);
  git(['checkout', '-q', '-B', 'main', 'origin/main']);
  generateMarketplace(root);
  if (!git(['status', '--porcelain', '--', '.claude-plugin/marketplace.json'])) return;
  git([...BOT, 'commit', '-q', '-m', 'chore: regenerate marketplace catalog', '--', '.claude-plugin/marketplace.json']);
  git(['pull', '--rebase', '--quiet', 'origin', 'main']);
  git(['push', '--quiet', 'origin', 'main']);
}

async function main() {
  const args = process.argv.slice(2);
  const max = Number(args.includes('--max') ? args[args.indexOf('--max') + 1] : 10);
  const scan = args.includes('--scan');
  const dryRun = args.includes('--dry-run');
  const report = readJson(join(root, '.harvest', 'report.json'));
  if (!dryRun) ensureLabels();
  git(['fetch', '--quiet', 'origin', 'main']);

  const states = new Map();
  const remoteStateOf = (item) => {
    if (!states.has(item.id)) states.set(item.id, remoteState(branchFor(item.sourceId, item.name), `catalog/${item.sourceId}/${item.name}.json`));
    return states.get(item.id);
  };
  const results = [];
  const deferred = [];
  for (const item of plan(report.review, max, (candidate) => remoteStateOf(candidate).outputHash ?? null)) {
    if (item.status === 'deferred') {
      deferred.push(item.id);
      continue;
    }
    try {
      const result = await handle(item, { scan, dryRun, autoMerge: process.env.HARVEST_AUTO_MERGE === 'true', remoteStateOf });
      results.push(result);
      // A merge moves main: the next branch must start from where main is now.
      if (result.scan?.merged) git(['fetch', '--quiet', 'origin', 'main']);
    } catch (err) {
      results.push({ id: item.id, status: 'failed', detail: String(err.stderr ?? err.message).slice(0, 300) });
    }
  }
  if (!dryRun) {
    if (results.some((r) => r.scan?.merged)) regenerateCatalog();
    git(['checkout', '-q', '--detach', 'origin/main']);
  }
  writeFileSync(join(root, '.harvest', 'gate-results.json'), JSON.stringify({ results, deferred }, null, 2) + '\n');
  for (const r of results) console.log(`${r.status.padEnd(11)} ${r.id}${r.pr ? ` → #${r.pr}` : ''}${r.detail ? ` — ${r.detail}` : ''}${r.scan?.merged ? ' (merged)' : ''}${r.scan?.error ? ` — ${r.scan.error}` : ''}`);
  if (deferred.length) console.log(`deferred    ${deferred.length} plugins wait for a later run (--max ${max})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.stderr ?? err.message);
    process.exit(1);
  });
}
