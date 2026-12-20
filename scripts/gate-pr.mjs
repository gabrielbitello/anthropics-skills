// Turns the plugins that scripts/harvest.mjs staged under .harvest/review into pull
// requests: one per plugin, on gate/<source>--<plugin>, with the files already in their
// final place, so a merge needs nothing else. The review itself is done with the
// aggregator-security-review skill and scripts/review.mjs.
//
//   node scripts/gate-pr.mjs [--max 10] [--dry-run]
//
// --max caps how many pull requests one run may open or update; the rest waits for the next.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LABELS, ensureLabels, gh, prLabels, setLabels } from './lib/pr.mjs';
import { NAME_RE, readJson, writeJson } from './lib/util.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const STAGED = join(root, '.harvest', 'review');
const BOT = ['-c', 'user.name=github-actions[bot]', '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com'];
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const REASON = {
  script: 'Arquivo de script', 'inline-code': 'Código dentro das instruções', mcp: 'Servidor MCP', hook: 'Hook',
  binary: 'Executável binário', 'binary-build': 'Código que cria ou obtém um executável', 'remote-code': 'Baixa e executa código remoto',
  'prompt-injection': 'Possível prompt injection', 'hidden-text': 'Texto invisível',
};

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
const short = (text, max = 120) => (String(text).length > max ? `${String(text).slice(0, max)}…` : String(text));

const where = (reason) => {
  if (reason.kind === 'binary') return `${reason.path} (${reason.format})`;
  if (reason.hits) return `${reason.path} (linhas ${reason.hits.map((h) => h.line).join(', ')}${reason.total > reason.hits.length ? ` e mais ${reason.total - reason.hits.length}` : ''})`;
  if (reason.kind === 'inline-code') return `${reason.path} (${reason.blocks} blocos: ${reason.langs.join(', ')})`;
  return reason.path;
};

export function prBody(entry, { update = false } = {}) {
  const byKind = new Map();
  for (const reason of entry.gate.reasons) byKind.set(reason.kind, [...(byKind.get(reason.kind) ?? []), where(reason)]);
  const list = (things) => (things.length > 6 ? [...things.slice(0, 6), `e mais ${things.length - 6}`] : things);
  const warnings = new Map();
  for (const warning of entry.compatWarnings ?? []) {
    warnings.set(warning.detector, [...(warnings.get(warning.detector) ?? []), `${warning.file}${warning.line ? `:${warning.line}` : ''}: ${warning.detail}`]);
  }
  const triggered = entry.gate.reasons.filter((r) => r.hits).slice(0, 8);
  return [
    md(entry.description),
    '',
    `Este plugin foi colhido automaticamente e ${entry.gate.forced ? 'vem de uma fonte descoberta pelo próprio harvester' : '**contém código que será executado ou texto suspeito**'}, então ele só chega à \`main\` depois da revisão de segurança.`,
    '',
    '### Origem',
    `- Repo: \`${entry.source.repo}\` @ [\`${entry.source.commit.slice(0, 7)}\`](https://github.com/${entry.source.repo}/tree/${entry.source.commit}/${entry.source.path === '.' ? '' : entry.source.path}) — \`${entry.source.path}\``,
    `- Licença: ${entry.source.license}`,
    `- Versão: ${entry.version}${entry.upstreamVersion && entry.upstreamVersion !== entry.version ? ` (upstream ${entry.upstreamVersion})` : ''}${update ? ' — atualização de um plugin já publicado' : ''}`,
    '',
    '### Por que este PR',
    ...(entry.gate.forced && !entry.gate.reasons.length
      ? ['Tudo o que vem de uma fonte descoberta passa por PR, mesmo sem código executável.']
      : [...byKind].map(([kind, places]) => `- **${REASON[kind] ?? kind}** (${places.length}): ${list(places).map((w) => `\`${md(w)}\``).join(', ')}`)),
    ...(triggered.length
      ? ['', '### O que acionou os detectores', ...triggered.map((r) => `- \`${r.path}\`: ${r.hits.map((h) => md(short(h.detail))).join(' · ')}${r.total > r.hits.length ? ` (+${r.total - r.hits.length})` : ''}`)]
      : []),
    '',
    '### Componentes',
    Object.entries(entry.components).map(([kind, count]) => `${kind} ${count}`).join(' · '),
    '',
    '### Adaptações para o ZCode',
    entry.adaptations.length ? entry.adaptations.map((a) => `- \`${a.rule}\` — ${a.file} (${a.count})`) : '- Nenhuma necessária.',
    '',
    '### Avisos de compatibilidade',
    warnings.size
      ? [...warnings].map(([detector, places]) => `- \`${detector}\`: ${list(places).slice(0, 3).map((w) => md(w)).join('; ')}${places.length > 3 ? ` (+${places.length - 3})` : ''}`)
      : '- Nenhum.',
    ...(entry.gate.runtimeFetchers.length
      ? ['', '⚠️ Baixa código em tempo de execução: ' + entry.gate.runtimeFetchers.map((r) => `\`${r.command}\` (${r.server})`).join(', ') + '. A revisão não cobre esse código.']
      : []),
    '',
    '### Fluxo',
    '1. Na skill **aggregator-security-review**, `node scripts/review.mjs material --pr <número>` prepara exatamente o que revisar.',
    '2. O veredito vira um comentário deste PR e um label: `security-approved` ou `security-rejected`.',
    '3. Os arquivos já estão no lugar final: `node scripts/review.mjs merge --pr <número>` faz o merge do que foi revisado, e o workflow **Catalog** regenera o `marketplace.json`.',
    '',
  ].join('\n');
}

function openPr(branch) {
  const number = gh(['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[0].number']);
  return number ? String(number) : null;
}

// The entry recorded on the PR branch, so a run can tell an up-to-date PR from a stale one.
// With the branch gone (merged or closed), main's own catalog entry tells: the same
// outputHash there means the plugin already landed and no pull request is needed.
function remoteState(branch, catalogRel) {
  const hashAt = (ref) => {
    try {
      return JSON.parse(git(['show', `${ref}:${catalogRel}`])).outputHash;
    } catch {
      return undefined;
    }
  };
  if (!git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])) {
    const landed = hashAt('origin/main');
    return landed === undefined ? { branch: false } : { branch: false, outputHash: landed };
  }
  git(['fetch', '--quiet', 'origin', `refs/heads/${branch}`]);
  const sha = git(['rev-parse', 'FETCH_HEAD']);
  try {
    return { branch: true, sha, outputHash: hashAt('FETCH_HEAD') };
  } catch {
    return { branch: true, sha };
  }
}

function handle(item, { dryRun, remoteStateOf }) {
  const entry = readJson(join(STAGED, item.sourceId, `${item.name}.json`));
  if (!NAME_RE.test(item.name) || !SOURCE_ID.test(item.sourceId) || entry.name !== item.name) throw new Error('unexpected id, refusing to continue');
  const branch = branchFor(item.sourceId, item.name);
  let pr = openPr(branch);
  if (item.status === 'up-to-date') return { id: item.id, status: 'up-to-date', ...(pr ? { pr: Number(pr) } : {}) };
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
    // New content: an approval earned before no longer counts.
    setLabels(pr, { add: [LABELS.pending], remove: [LABELS.approved, LABELS.rejected, LABELS.error] });
  } else {
    pr = gh(['pr', 'create', '--base', 'main', '--head', branch, '--title', prTitle(entry), '--body-file', bodyFile, '--label', LABELS.harvest, '--label', LABELS.pending]).split('/').pop();
  }
  return { id: item.id, status: item.status, pr: Number(pr), branch };
}

async function main() {
  const args = process.argv.slice(2);
  const max = Number(args.includes('--max') ? args[args.indexOf('--max') + 1] : 10);
  const dryRun = args.includes('--dry-run');
  const report = readJson(join(root, '.harvest', 'report.json'));
  const startedOn = git(['branch', '--show-current']) || git(['rev-parse', 'HEAD']);
  if (!dryRun) {
    ensureLabels();
    // The run switches branches and resets the tree: nothing uncommitted may be in the way.
    if (git(['status', '--porcelain'])) throw new Error('the working tree is not clean: commit or stash before opening pull requests');
  }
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
      results.push(handle(item, { dryRun, remoteStateOf }));
    } catch (err) {
      results.push({ id: item.id, status: 'failed', detail: String(err.stderr ?? err.message).slice(0, 300) });
    }
  }
  if (!dryRun) git(['checkout', '-q', startedOn]);
  writeFileSync(join(root, '.harvest', 'gate-results.json'), JSON.stringify({ results, deferred }, null, 2) + '\n');
  for (const r of results) console.log(`${r.status.padEnd(11)} ${r.id}${r.pr ? ` → #${r.pr}` : ''}${r.detail ? ` — ${r.detail}` : ''}`);
  if (deferred.length) console.log(`deferred    ${deferred.length} plugins wait for a later run (--max ${max})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.stderr ?? err.message);
    process.exit(1);
  });
}
