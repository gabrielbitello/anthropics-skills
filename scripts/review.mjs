// Reviews the pull requests that wait in the security gate. Reading and judging the code is
// the agent's job (skills/aggregator-security-review); this script does the mechanical parts:
// it says what is waiting, puts in front of the reviewer exactly what would run, and records
// the verdict. Nothing from a pull request is ever executed or checked out: files are read
// straight out of the pull request's commit.
//
//   node scripts/review.mjs list                       what is waiting for a review
//   node scripts/review.mjs material [--pr N]          what to read, under .harvest/reviews/N/ (every one waiting)
//   node scripts/review.mjs show --pr N --path PATH   one more file of the pull request
//   node scripts/review.mjs plan                       who reads what: batches, pull requests of their own, parts
//   node scripts/review.mjs combine                    one file per job of the plan
//   node scripts/review.mjs split                      the verdicts of the batches, one verdict.json each
//   node scripts/review.mjs publish [--pr N]           labels and comment from verdict.json (every one ready)
//   node scripts/review.mjs merge [--pr N]             merge exactly the commits that were reviewed (every approved one), then verify main once
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { jobsOf, combine, plan, split } from './lib/batch.mjs';
import { executableBlocks } from './lib/gate.mjs';
import { LABELS, checkPr, ensureLabels, gh, prView, reviewComment, setLabels, upsertComment } from './lib/pr.mjs';
import { decodeText, readJson, sha256, writeJson } from './lib/util.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const MAX_FILE_CHARS = 80_000;
const HIT_CONTEXT = 8;
// gh cuts a list at --limit without saying so: a list that came back full is refused, not shown as whole.
const LIST_LIMIT = 1000;
// What the plugin tells the agent: its skill, and the agents and commands it ships.
const INSTRUCTION_FILE = /^(SKILL\.md|skills\/[^/]+\/SKILL\.md|(agents|commands)\/.*\.md)$/;
const PIPELINE_CODE = /^(scripts\/.*\.mjs|\.github\/workflows\/.*\.ya?ml)$/;
const BRANCH = /^gate\/([a-z0-9][a-z0-9._-]*)--(.+)$/;
const TARGET_LABEL = { safe: LABELS.approved, unsafe: LABELS.rejected, inconclusive: LABELS.error };
const VERDICTS = Object.keys(TARGET_LABEL);
// The hidden line of the review comment that names the commit the verdict is about.
const COMMIT_NOTE = /<!-- glm-security-review:commit ([0-9a-f]{40}) -->/;

// git output as text (trimmed) or as bytes.
const git = (cwd, args, encoding = 'utf8') => {
  const out = execFileSync('git', ['-C', cwd, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  return encoding === 'utf8' ? out.trim() : out;
};
const reviewsDirOf = (cwd) => join(cwd, '.harvest', 'reviews');
const padded = (n) => `${String(n).padStart(4, ' ')}| `;
const numbered = (text) => text.replace(/\n$/, '').split('\n').map((line, i) => `${padded(i + 1)}${line}`).join('\n');
// A long item is written in pages that fit, each cut at a line boundary: nothing is left out.
function pages(text, max = MAX_FILE_CHARS) {
  const out = [];
  let page = [];
  let size = 0;
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (page.length && size + line.length + 1 > max) {
      out.push(page.join('\n'));
      page = [];
      size = 0;
    }
    page.push(line);
    size += line.length + 1;
  }
  out.push(page.join('\n'));
  return out;
}

// Model output is untrusted markdown: no HTML, no @mentions, bounded length.
const clean = (text, max = 1000) => String(text ?? '').replace(/<[^>]*>/g, '').replace(/@/g, '`@`').slice(0, max);

// The lines around each hit, so the reviewer sees the phrase in its context.
function excerpts(text, lines) {
  const all = text.split('\n');
  const wanted = new Set();
  for (const n of lines) for (let i = Math.max(1, n - HIT_CONTEXT); i <= Math.min(all.length, n + HIT_CONTEXT); i++) wanted.add(i);
  return [...wanted].sort((a, b) => a - b).map((n) => `${padded(n)}${all[n - 1]}`).join('\n');
}

// What a gated plugin puts in front of the reviewer. `read` gives the bytes of a file of the
// pull request, or null when it is not there.
export function pluginItems(entry, read, changed = []) {
  const at = `plugins/${entry.sourceId}/${entry.name}`;
  const items = [];
  for (const reason of entry.gate?.reasons ?? []) {
    const path = `${at}/${reason.path}`;
    const bytes = read(path);
    if (!bytes) continue;
    if (reason.kind === 'binary') {
      const head = [...bytes.subarray(0, 64)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
      items.push({ path, lang: `binary file (${reason.format})`, text: `${bytes.length} bytes, sha256 ${sha256(bytes)}\nfirst 64 bytes: ${head}\nA compiled file cannot be read: unless its source is in this pull request, nothing here says what it does.` });
      continue;
    }
    const text = typeof bytes === 'string' ? bytes : decodeText(bytes);
    if (text === null) continue;
    if (reason.kind === 'inline-code') {
      const blocks = executableBlocks(text, { bashMarkers: reason.path.startsWith('commands/') });
      items.push({ path, lang: `code blocks from markdown (${blocks.length})`, text: blocks.map((b) => `--- line ${b.line} (${b.lang}) ---\n${b.code}`).join('\n\n') });
    } else if (reason.hits) {
      items.push({ path, lang: `lines around the detector hits (${reason.hits.map((h) => h.id).join(', ')})`, text: excerpts(text, reason.hits.map((h) => h.line)) });
    } else {
      items.push({ path, lang: reason.kind, text: numbered(text) });
    }
  }
  // What the plugin tells the agent and no gate reason pointed at: everything from a discovered
  // source waits for a review, code or not, and the gate may have seen only part of a skill.
  const covered = new Set(items.map((item) => item.path));
  for (const path of changed.filter((p) => p.startsWith(`${at}/`) && INSTRUCTION_FILE.test(p.slice(at.length + 1)) && !covered.has(p)).sort()) {
    const bytes = read(path);
    const text = bytes ? decodeText(bytes) : null;
    if (text !== null) items.push({ path, lang: 'instructions', text: numbered(text) });
  }
  return items;
}

// Whether a server launched through a package runner names the version it runs: "pinned",
// "unpinned", or null for a runner this does not know. What it runs on is the first thing to read
// about a server, since the code it downloads is not in the material.
export function pinState(command, args = []) {
  const rest = args.map(String);
  // pkg@1.2.3, pkg==1.2.3, and a git source at a commit
  const version = /@v?\d+\.\d+|==\d+\.\d+|@[0-9a-f]{7,40}$/;
  if (['npx', 'bunx', 'pnpm', 'yarn'].includes(command)) {
    const at = rest.findIndex((arg) => arg === '-p' || arg === '--package');
    // pnpm and yarn name the package after their "dlx"
    const pkg = at >= 0 ? rest[at + 1] : rest[0] === 'dlx' ? rest[1] : rest.find((arg) => !arg.startsWith('-'));
    return pkg && version.test(pkg) ? 'pinned' : 'unpinned';
  }
  if (command === 'uvx' || command === 'pipx') return rest.some((arg) => version.test(arg)) ? 'pinned' : 'unpinned';
  if (command === 'deno') {
    const sources = rest.filter((arg) => /^(npm|jsr|https?):/.test(arg));
    return sources.length && sources.every((arg) => version.test(arg)) ? 'pinned' : 'unpinned';
  }
  if (command === 'docker') {
    const takes = new Set(['-v', '--volume', '-e', '--env', '--mount', '--name', '--network', '-p', '--publish', '-u', '--user', '-w', '--workdir', '--entrypoint', '--platform', '--cap-add', '--gpus']);
    let image = null;
    for (let i = rest.indexOf('run') + 1; i < rest.length; i++) {
      if (takes.has(rest[i])) i++;
      else if (!rest[i].startsWith('-')) {
        image = rest[i];
        break;
      }
    }
    return image && (/@sha256:[0-9a-f]{16,}$/.test(image) || /:(?!latest$)[\w][\w.-]*$/.test(image)) ? 'pinned' : 'unpinned';
  }
  return null;
}

// Each server the gate found, with the arguments it is given and whether they name a version.
function launched(entry, read) {
  return (entry.gate.runtimeFetchers ?? []).map((found) => {
    const bytes = read(`plugins/${entry.sourceId}/${entry.name}/${found.file}`);
    let args;
    try {
      args = bytes ? JSON.parse(typeof bytes === 'string' ? bytes : decodeText(bytes))?.mcpServers?.[found.server]?.args : undefined;
    } catch {
      args = undefined;
    }
    return Array.isArray(args) ? { ...found, args: args.map(String), pinned: pinState(found.command, args) } : found;
  });
}

// What a pull request would make run: the code behind each gated catalog entry, plus the
// harvester's own scripts and workflows when they change. Prose-only entries are not targets.
export function collect({ changed, read }) {
  const items = [];
  const plugins = [];
  for (const path of changed) {
    const catalog = path.match(/^catalog\/([^/]+)\/([^/]+)\.json$/);
    if (catalog) {
      const bytes = read(path);
      if (!bytes) continue;
      const entry = JSON.parse(String(bytes));
      if (entry.gate?.decision !== 'review' && !entry.gate?.forced) continue;
      const found = pluginItems(entry, read, changed);
      if (found.length) {
        plugins.push({ ...entry, gate: { ...entry.gate, runtimeFetchers: launched(entry, read) } });
        items.push(...found);
      }
    } else if (PIPELINE_CODE.test(path)) {
      const bytes = read(path);
      const text = bytes ? decodeText(bytes) : null;
      if (text !== null) items.push({ path, lang: 'harvester code', text: numbered(text) });
    }
  }
  return { items, plugins };
}

// What the reviewer needs to know about a plugin, beyond the code itself.
function summaryOf(entry) {
  return {
    id: entry.id, version: entry.version, description: entry.description,
    source: entry.source, discovered: Boolean(entry.discovered), components: entry.components,
    gate: entry.gate, compatWarnings: entry.compatWarnings ?? [],
  };
}

function fetchHead(pr, cwd) {
  git(cwd, ['fetch', '--quiet', 'origin', `refs/pull/${pr}/head`]);
  return git(cwd, ['rev-parse', 'FETCH_HEAD']);
}

// One file of a commit, or null when it is not there. Never checked out.
function blobAt(cwd, sha, path) {
  try {
    return git(cwd, ['show', `${sha}:${path}`], 'buffer');
  } catch {
    return null;
  }
}

export function material(pr, { cwd = ROOT, reviewsDir = reviewsDirOf(cwd) } = {}) {
  git(cwd, ['fetch', '--quiet', 'origin', 'main']);
  const sha = fetchHead(pr, cwd);
  const changed = git(cwd, ['diff', '--name-only', `origin/main...${sha}`]).split('\n').filter(Boolean);
  const { items, plugins } = collect({ changed, read: (path) => blobAt(cwd, sha, path) });
  const dir = join(reviewsDir, pr);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const files = [];
  for (const item of items) {
    pages(item.text).forEach((page, n, all) => {
      const file = `${String(files.length + 1).padStart(2, '0')}-${item.path.replace(/[^\w.-]+/g, '_')}.txt`;
      const lang = all.length > 1 ? `${item.lang} (page ${n + 1} of ${all.length})` : item.lang;
      writeFileSync(join(dir, file), `### FILE: ${item.path} (${lang})\n\n${page}\n`);
      files.push({ file, path: item.path, lang, chars: page.length });
    });
  }
  const manifest = { pr: Number(pr), sha, generatedAt: new Date().toISOString(), items: files, plugins: plugins.map(summaryOf) };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// true when the path holds a readable JSON file.
function existsJson(path) {
  try {
    readJson(path);
    return true;
  } catch {
    return false;
  }
}

// One more file of the pull request, for when the reviewer needs the context around an item.
export function show(pr, path, { cwd = ROOT, reviewsDir = reviewsDirOf(cwd) } = {}) {
  const manifestPath = join(reviewsDir, pr, 'manifest.json');
  const sha = existsJson(manifestPath) ? readJson(manifestPath).sha : fetchHead(pr, cwd);
  const bytes = blobAt(cwd, sha, path);
  if (!bytes) throw new Error(`${path} is not in the pull request`);
  const text = decodeText(bytes);
  if (text === null) {
    const head = [...bytes.subarray(0, 256)].map((b) => b.toString(16).padStart(2, '0')).join(' ');
    return `${path}: ${bytes.length} bytes, binary\nfirst 256 bytes: ${head}`;
  }
  return numbered(text);
}

// The commit the approval on record was given for, or null: a label added by hand names none.
export function approvedCommit(pr) {
  return reviewComment(pr)?.body.match(COMMIT_NOTE)?.[1] ?? null;
}

// A label survives a push; the approval only counts while the commit it names is the head.
const stateOf = (labels, prepared, approved = null, head = null) => {
  if (labels.includes(LABELS.approved)) return approved && approved === head ? 'approved' : 'approval is stale: review again';
  for (const [label, state] of [[LABELS.rejected, 'rejected'], [LABELS.error, 'inconclusive']]) {
    if (labels.includes(label)) return state;
  }
  return prepared?.verdict ? 'ready to publish' : prepared?.material ? 'material prepared' : 'to review';
};

// The open pull requests that carry the harvest label, with what each one is waiting for.
export function list({ cwd = ROOT, reviewsDir = reviewsDirOf(cwd) } = {}) {
  ensureLabels();
  git(cwd, ['fetch', '--quiet', 'origin', 'main']);
  const prs = JSON.parse(gh(['pr', 'list', '--state', 'open', '--label', LABELS.harvest, '--json', 'number,title,headRefName,headRefOid,labels,url', '--limit', String(LIST_LIMIT)]));
  if (prs.length >= LIST_LIMIT) throw new Error(`${LIST_LIMIT} open pull requests or more: the list is cut; raise LIST_LIMIT`);
  const rows = prs.map((pr) => {
    const labels = pr.labels.map((label) => label.name);
    const branch = BRANCH.exec(pr.headRefName);
    let entry = null;
    if (branch) {
      try {
        const bytes = blobAt(cwd, fetchHead(pr.number, cwd), `catalog/${branch[1]}/${branch[2]}.json`);
        if (bytes) entry = JSON.parse(String(bytes));
      } catch {
        entry = null;
      }
    }
    const dir = join(reviewsDir, String(pr.number));
    const manifest = existsJson(join(dir, 'manifest.json')) ? readJson(join(dir, 'manifest.json')) : null;
    const current = manifest?.sha === pr.headRefOid;
    const prepared = { material: current, verdict: current && existsJson(join(dir, 'verdict.json')) };
    const approved = labels.includes(LABELS.approved) ? approvedCommit(pr.number) : null;
    return {
      number: pr.number, title: pr.title, url: pr.url, state: stateOf(labels, prepared, approved, pr.headRefOid),
      plugin: entry ? { id: entry.id, version: entry.version } : null,
      reasons: countBy(entry?.gate?.reasons ?? [], (r) => r.kind),
      runtimeFetchers: entry?.gate?.runtimeFetchers?.length ?? 0,
      compatWarnings: entry?.compatWarningsTotal ?? entry?.compatWarnings?.length ?? 0,
      ...(entry?.gate?.forced ? { forced: entry.gate.forced } : {}),
    };
  });
  mkdirSync(reviewsDir, { recursive: true });
  writeFileSync(join(reviewsDir, 'pending.json'), JSON.stringify(rows, null, 2) + '\n');
  return rows;
}

function countBy(items, keyOf) {
  const count = {};
  for (const item of items) count[keyOf(item)] = (count[keyOf(item)] ?? 0) + 1;
  return count;
}

export function parseVerdict(content) {
  let parsed;
  try {
    parsed = JSON.parse(String(content).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  } catch {
    throw new Error('verdict.json is not JSON');
  }
  if (!VERDICTS.includes(parsed?.verdict)) throw new Error(`verdict must be one of: ${VERDICTS.join(', ')}`);
  if (!String(parsed.summary ?? '').trim()) throw new Error('verdict.json needs a summary: the pull request will show it');
  const findings = (Array.isArray(parsed.findings) ? parsed.findings : []).map((f) => ({
    severity: ['high', 'medium', 'low'].includes(f?.severity) ? f.severity : 'medium',
    file: clean(f?.file, 200),
    title: clean(f?.title, 200),
    detail: clean(f?.detail, 1000),
  }));
  // A high finding never travels with "safe", nor with "inconclusive".
  return { verdict: findings.some((f) => f.severity === 'high') ? 'unsafe' : parsed.verdict, summary: clean(parsed.summary, 2000), findings };
}

// The label the outcome earns, and the ones it makes stale.
export function outcomeLabels(kind) {
  const keepPending = kind === 'inconclusive';
  return {
    add: [TARGET_LABEL[kind]],
    remove: [LABELS.pending, LABELS.approved, LABELS.rejected, LABELS.error].filter((l) => l !== TARGET_LABEL[kind] && !(keepPending && l === LABELS.pending)),
  };
}

export function renderComment(outcome) {
  const { kind, findings = [], summary, stats = {}, runtime = [], plugins = [] } = outcome;
  const header = {
    safe: '**Veredito: ✅ seguro.** O label `security-approved` foi aplicado; o PR pode receber o merge.',
    unsafe: '**Veredito: ⛔ inseguro.** O label `security-rejected` foi aplicado; não faça o merge sem revisar os achados abaixo.',
    inconclusive: '**Veredito: ⚠️ inconclusivo.** A revisão não conseguiu concluir, e o PR continua aguardando revisão. Veja o resumo abaixo antes de decidir.',
  }[kind];
  const level = { high: 'alto', medium: 'médio', low: 'baixo' };
  return [
    '## Revisão de segurança',
    '',
    header,
    '',
    summary ? clean(summary, 2000) : '',
    plugins.length ? `Plugins: ${plugins.map((p) => `\`${p.id} v${p.version}\``).join(', ')}` : 'Alvo: o próprio código do harvester (scripts e workflows).',
    '',
    '### Achados',
    ...(findings.length
      ? findings.flatMap((f) => [`- **${level[f.severity]}** — \`${f.file || 'n/a'}\` — ${f.title}`, ...(f.detail ? [`  ${f.detail}`] : [])])
      : ['- Nenhum.']),
    '',
    '### O que foi revisado',
    `- ${stats.items ?? 0} ${stats.items === 1 ? 'trecho' : 'trechos'}, ${Number(stats.chars ?? 0).toLocaleString('en-US')} caracteres, commit \`${String(stats.commit ?? '').slice(0, 7)}\`, em ${stats.reviewedAt ?? 'n/a'}.`,
    ...runtime.map((r) => `- ⚠️ \`${r.server}\` é lançado por \`${clean([r.command, ...(r.args ?? [])].join(' '), 200)}\`: o plugin baixa código em tempo de execução e a revisão não vê esse código.${{ unpinned: ' Sem versão fixada: roda o que o pacote publicar na hora em que for instalado.', pinned: ' Com versão fixada.' }[r.pinned] ?? ''}`),
    '',
    `<!-- glm-security-review:commit ${stats.commit ?? ''} -->`,
  ].join('\n');
}

// Reads verdict.json (written by the reviewer), and only if the pull request is still at the
// commit the material came from, records the verdict as labels and as the PR comment.
export function publish(pr, { cwd = ROOT, reviewsDir = reviewsDirOf(cwd), reviewedAt = new Date().toISOString().slice(0, 16).replace('T', ' ') } = {}) {
  const dir = join(reviewsDir, pr);
  const manifest = readJson(join(dir, 'manifest.json'));
  const { verdict, summary, findings } = parseVerdict(readFileSync(join(dir, 'verdict.json'), 'utf8'));
  const head = prView(pr, ['headRefOid']).headRefOid;
  if (head !== manifest.sha) throw new Error(`the pull request moved to ${head.slice(0, 7)} after the material was prepared from ${manifest.sha.slice(0, 7)}: run "material" again and review what changed`);
  const outcome = {
    kind: verdict, summary, findings,
    stats: { items: manifest.items.length, chars: manifest.items.reduce((n, i) => n + i.chars, 0), commit: manifest.sha, reviewedAt },
    runtime: manifest.plugins.flatMap((p) => p.gate?.runtimeFetchers ?? []),
    plugins: manifest.plugins,
  };
  setLabels(pr, outcomeLabels(outcome.kind));
  upsertComment(pr, renderComment(outcome));
  return outcome;
}

// Merges only what was approved: the label is there, the approval on record names the current
// head, there is no conflict, and every check is green. The approval is read from the pull
// request itself, so it holds whatever happened to the files under .harvest/.
export function merge(pr) {
  const view = prView(pr, ['state', 'title', 'headRefOid', 'labels', 'mergeable', 'statusCheckRollup']);
  const labels = view.labels.map((label) => label.name);
  if (!labels.includes(LABELS.approved)) throw new Error('the pull request does not carry security-approved');
  if (view.state !== 'OPEN') throw new Error(`the pull request is ${view.state}`);
  const approved = approvedCommit(pr);
  if (approved !== view.headRefOid) throw new Error(`the pull request is at ${view.headRefOid.slice(0, 7)}; the approval on record is for ${approved ? approved.slice(0, 7) : 'no commit'}: review it again`);
  if (view.mergeable === 'CONFLICTING') throw new Error('the pull request conflicts with main');
  const checks = (view.statusCheckRollup ?? []).filter((c) => (c.conclusion ?? c.state) !== 'SKIPPED');
  const notGreen = checks.filter((c) => (c.conclusion ?? c.state) !== 'SUCCESS');
  if (notGreen.length) throw new Error(`checks are not green: ${notGreen.map((c) => `${c.name ?? c.context} ${c.status ?? ''} ${c.conclusion ?? c.state}`).join(', ')}`);
  gh(['pr', 'merge', checkPr(pr), '--squash', '--delete-branch', '--subject', `${view.title}${SKIP}`, '--match-head-commit', approved]);
  return prView(pr, ['mergeCommit']).mergeCommit?.oid ?? null;
}

// GitHub refuses a merge while it is still recomputing a pull request after another merge moved
// main: that refusal deserves a pause and another try. Any other is the tool's own, and is reported.
const TRANSIENT = /Base branch was modified/;

// The squash commit ends with the skip marker, so a merge starts no workflow on main. A burst of
// merges would start two per pull request, and only the run for the last push lands anyway.
const SKIP = ' [skip ci]';
const WORKFLOWS = ['ci.yml', 'catalog.yml'];
const REPO = 'repos/{owner}/{repo}';

// Runs both workflows of main once, and waits for them: the one verification a merge leaves behind.
export async function verifyMain({ pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), timeout = 15 * 60_000 } = {}) {
  for (const workflow of WORKFLOWS) gh(['workflow', 'run', workflow, '--ref', 'main']);
  const started = Date.now();
  for (;;) {
    const sha = gh(['api', `${REPO}/branches/main`, '--jq', '.commit.sha']);
    // Without the commit, the query below would match every run, and old ones would pass for new.
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('the commit main is at did not come back from GitHub');
    const runs = JSON.parse(gh(['api', `${REPO}/actions/runs?head_sha=${sha}&event=workflow_dispatch`, '--jq', '[.workflow_runs[] | {path, status, conclusion}]']));
    const done = (workflow) => runs.find((run) => run.path === `.github/workflows/${workflow}` && run.status === 'completed');
    if (WORKFLOWS.every(done)) {
      const failed = WORKFLOWS.filter((workflow) => done(workflow).conclusion !== 'success');
      if (failed.length) throw new Error(`main at ${sha.slice(0, 7)}: ${failed.map((workflow) => `${workflow} ${done(workflow).conclusion}`).join(', ')}`);
      return `main at ${sha.slice(0, 7)} verified: ${WORKFLOWS.map((workflow) => `${workflow} ${done(workflow).conclusion}`).join(', ')}`;
    }
    if (Date.now() - started >= timeout) throw new Error(`main at ${sha.slice(0, 7)}: ${WORKFLOWS.filter((workflow) => !done(workflow)).join(', ')} did not finish in ${Math.round(timeout / 60_000)} minutes`);
    await pause(10_000);
  }
}

// Once something was merged, main has moved. The skip marker is GitHub's promise, not this tool's:
// say when it was not kept. main is verified either way.
async function settle(first) {
  if (!first) return;
  const verified = await verifyMain();
  const ran = JSON.parse(gh(['api', `${REPO}/actions/runs?head_sha=${first}&event=push&per_page=1`, '--jq', '.total_count']));
  if (ran > 0) console.log(`GitHub ran the workflows for the merge commits all the same: main is verified, but each merge cost a run`);
  console.log(verified);
}

// Every approved pull request, a few at a time. Each still goes through merge(), with every refusal it makes.
async function mergeAll(numbers) {
  let next = 0;
  let first = null;
  const failed = new Map();
  const worker = async () => {
    for (let number; (number = numbers[next++]) !== undefined;) {
      for (let attempt = 1; ; attempt++) {
        try {
          first ??= merge(String(number));
          break;
        } catch (err) {
          if (!TRANSIENT.test(err.message) || attempt === 8) {
            failed.set(number, err.message);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
        }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  console.log(`merged ${numbers.length - failed.size} of ${numbers.length}`);
  for (const [number, message] of failed) console.log(`#${number}: ${message}`);
  await settle(first);
}

async function main() {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  const [command] = args;
  if (command === 'list') {
    const rows = list();
    for (const r of rows) {
      const reasons = Object.entries(r.reasons).map(([kind, n]) => `${kind} ${n}`).join(' · ');
      console.log(`#${r.number}  ${r.state.padEnd(17)} ${r.plugin ? `${r.plugin.id} v${r.plugin.version}` : r.title}${reasons ? `\n          ${reasons}${r.runtimeFetchers ? ` · baixa código em tempo de execução: ${r.runtimeFetchers}` : ''}` : ''}\n          ${r.url}`);
    }
    console.log(rows.length ? `\n${rows.length} pull requests. Details in .harvest/reviews/pending.json` : 'no open pull request carries the harvest label');
    return;
  }
  const reviewsDir = reviewsDirOf(ROOT);
  const pr = value('--pr') ? checkPr(value('--pr')) : null;
  if (command === 'material') {
    for (const number of pr ? [pr] : list().filter((r) => r.state === 'to review').map((r) => String(r.number))) {
      const manifest = material(number);
      for (const item of manifest.items) console.log(`${item.file}  ${item.path}  (${item.lang}, ${item.chars} caracteres)`);
      console.log(`\ncommit ${manifest.sha.slice(0, 7)}, ${manifest.items.length} arquivos em .harvest/reviews/${number}/`);
    }
  } else if (command === 'plan') {
    const { batches, own, other } = plan(list(), { reviewsDir });
    const jobs = jobsOf({ batches, own });
    writeJson(join(reviewsDir, 'plan.json'), { batches, own, other, jobs });
    console.log(`${batches.length} lotes com ${batches.flat().length} materiais pequenos; ${own.length} para ler sozinhos, ${own.filter((o) => o.parts).length} deles em ${jobs.filter((job) => job.kind === 'part').length} partes`);
    for (const job of jobs) console.log(`${job.kind.padEnd(5)} ${job.file}  ->  ${job.output}`);
    if (other.length) console.log(`fora da espera: ${other.map((o) => `#${o.pr} ${o.state}`).join(', ')}`);
  } else if (command === 'combine') {
    for (const job of readJson(join(reviewsDir, 'plan.json')).jobs) console.log(combine(reviewsDir, job));
  } else if (command === 'split') {
    const { done, refused } = split(reviewsDir);
    console.log(`verdict.json escrito para ${done.length} pull requests: ${done.sort((a, b) => a - b).map((n) => `#${n}`).join(', ')}`);
    for (const line of refused) console.log(`deixado como está: ${line}`);
  } else if (command === 'show') {
    const path = value('--path');
    if (!pr) throw new Error('--pr is required');
    if (!path) throw new Error('--path is required');
    console.log(show(pr, path));
  } else if (command === 'publish') {
    for (const number of pr ? [pr] : list().filter((r) => r.state === 'ready to publish').map((r) => String(r.number))) {
      const outcome = publish(number);
      if (pr) console.log(renderComment(outcome));
      console.log(`#${number} verdict: ${outcome.kind}`);
    }
  } else if (command === 'merge') {
    if (pr) {
      const first = merge(pr);
      console.log(`#${pr} merged`);
      await settle(first);
    } else await mergeAll(list().filter((r) => r.state === 'approved').map((r) => r.number));
  } else {
    throw new Error('commands: list, material [--pr N], show --pr N --path PATH, plan, combine, split, publish [--pr N], merge [--pr N]');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
