// Ranks candidates before anything is read by hand, so that only what is worth it gets opened.
//   node scripts/triage.mjs repos owner/a owner/b ...     GitHub repositories: what each is about
//   node scripts/triage.mjs source owner/repo ...         the plugins a source would bring, for an include list
//   node scripts/triage.mjs registries [npm mcp skills-sh clawhub gitlab] [--query text]
//                                                         indexes that are not GitHub
//   node scripts/triage.mjs staged [dir]                  what waits for a review, and how much reading it is
// --min N keeps what scores N or more (2 for registries, 0 otherwise); --top N cuts the list (40);
// --list prints the keys that pass, one per line, for an include list.
// Nothing here opens a repository or runs anything from it: names, descriptions and sizes.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { download, github, mapLimit, parseRepo, repoSlug, resolveToken, setToken } from './lib/github.mjs';
import { MARKETPLACE_PATHS, inferShape } from './lib/harvest.mjs';
import { PROBES, triage } from './lib/triage.mjs';
import { isTextPath, parseFrontmatter, readJson, walk } from './lib/util.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const [mode, ...rest] = process.argv.slice(2);
const args = { names: [] };
for (let i = 0; i < rest.length; i++) {
  if (['--min', '--top', '--query'].includes(rest[i])) args[rest[i].slice(2)] = rest[++i];
  else if (rest[i] === '--list') args.list = true;
  else args.names.push(rest[i]);
}

const cut = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
const date = (iso) => String(iso ?? '').slice(0, 10);
// A registry gets two minutes: one that throttles by holding a connection open cannot hold the run.
let deadline = 0;
const late = () => Date.now() > deadline;

// score | rank | niches (a common subject with a minus) | candidate | facts
function table(rows, min, top) {
  const passing = rows.filter((r) => r.score >= min);
  const kept = passing.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, top);
  for (const r of kept) {
    const signals = [...r.themes, ...r.common.map((c) => `-${c}`)].join(',');
    console.log(`${String(r.score).padStart(3)} | ${r.rank.padEnd(4)} | ${cut(signals, 40).padEnd(40)} | ${cut(r.key, 46).padEnd(46)} | ${r.note}`);
  }
  console.log(`\n${kept.length} of ${rows.length} shown; ${passing.length} score ${min} or more.`);
}

// The head of a repository's default branch, read the way the harvester reads it.
async function head(repo) {
  const meta = await github(`/repos/${repo}`);
  const commit = (await github(`/repos/${repo}/commits/${encodeURIComponent(meta.default_branch)}`)).sha;
  const entries = (await github(`/repos/${repo}/git/trees/${commit}?recursive=1`)).tree ?? [];
  return { meta, commit, paths: new Map(entries.filter((e) => e.type === 'blob').map((e) => [e.path, e])) };
}

const skillNames = (paths) => [...new Set([...paths.keys()].flatMap((p) => p.match(/^(?:.*\/)?([^/]+)\/SKILL\.md$/)?.slice(1) ?? []))];

// The plugins a marketplace keeps in the repository itself: the only ones an include list can name.
async function ownPlugins(repo, commit, paths) {
  const manifestPath = MARKETPLACE_PATHS.find((p) => paths.has(p));
  if (!manifestPath) return [];
  const manifest = JSON.parse(String(await download(repo, commit, manifestPath))) ?? {};
  const entries = Array.isArray(manifest.plugins) ? manifest.plugins : Object.entries(manifest.plugins ?? {}).map(([name, e]) => ({ name, ...e }));
  return entries.filter((entry) => {
    const src = entry?.source;
    return typeof src === 'string' ? !src.includes(':') : ['github', 'git'].includes(src?.source) && (src.repo ?? parseRepo(src.url)) === repo;
  });
}

// What a repository is about — the score is for what it says it is, not for how much it holds:
// a marketplace of two hundred skills touches every niche and is none of them. How many of its
// skills and plugins are of a niche on their own is counted next to it, which is what an include
// list is made of; so is what it would cost to judge: how many files, how many kilobytes.
async function repoRow(repo, known) {
  try {
    const { meta, commit, paths } = await head(repo);
    const skills = skillNames(paths);
    const plugins = await ownPlugins(repo, commit, paths);
    const items = plugins.length ? plugins.map((e) => `${e.name}: ${e.description ?? ''}`) : skills;
    const niche = items.filter((item) => triage(item).score >= 2).length;
    const blobs = [...paths.values()];
    const kb = Math.round(blobs.reduce((n, e) => n + (e.size ?? 0), 0) / 1024);
    const shape = inferShape(paths);
    return {
      ...triage([meta.description, (meta.topics ?? []).join(' ')].join(' ').trim() || items.join(' · ')),
      key: repo,
      note: `${known.has(repo) ? 'SOURCE · ' : ''}★${meta.stargazers_count} · ${meta.license?.spdx_id ?? 'no license'} · ${date(meta.pushed_at)} · ${shape?.kind ?? 'no plugin shape'}`
        + ` · ${niche} niche of ${items.length}${skills.length ? ` · ${skills.length} skills` : ''}${plugins.length ? ` · ${plugins.length} plugins` : ''} · ${blobs.length} files, ${kb} kB`
        + `${meta.archived ? ' · archived' : ''}`,
    };
  } catch (err) {
    return { score: 0, rank: 'flat', themes: [], common: [], key: repo, note: `unreadable: ${cut(err.message, 90)}` };
  }
}

// The skills a repository holds, named the way an include list names them (by directory) and read
// from the frontmatter of each SKILL.md: a name alone says too little to choose sixty of a hundred.
async function skillItems(repo, commit, paths) {
  const dirs = [...paths.keys()].filter((p) => p.endsWith('/SKILL.md')).map((p) => p.slice(0, -'/SKILL.md'.length)).sort();
  return mapLimit(dirs, 12, async (dir) => {
    const front = parseFrontmatter(String(await download(repo, commit, `${dir}/SKILL.md`)));
    return { name: dir, text: `${front.name ?? dir.split('/').pop()}: ${front.description ?? ''}`, detail: cut(front.description, 100) };
  });
}

// The plugins one source would bring, best first. What its include list or its cap takes today
// is marked, so that raising the cap is a choice made on names rather than on the order of a manifest.
async function sourceRows(repo, sources) {
  const { commit, paths } = await head(repo);
  const source = sources.find((s) => s.repo === repo || repoSlug(s.repo) === repo);
  const cap = source?.maxPlugins ?? 20;
  const taken = (name, i) => (source?.include ? source.include.includes(name) : i < cap) ? 'in  ' : 'OUT';
  const plugins = await ownPlugins(repo, commit, paths);
  const items = plugins.length
    ? plugins.map((entry) => ({ name: entry.name, text: `${entry.name}: ${entry.description ?? ''}`, detail: cut(entry.description, 100) }))
    : await skillItems(repo, commit, paths);
  return items.map((item, i) => ({ ...triage(item.text), key: item.name, note: `${taken(item.name, i)} · ${item.detail}` }));
}

// An index is read like a repository: as data, and only as JSON.
async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'anthropics-skills-triage' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res.json();
}

// The pages of a listing that continues with a cursor, until it ends, repeats itself, or reaches a hundred.
async function pages(url) {
  const out = [];
  let cursor = '';
  let first = '';
  for (let page = 0; page < 100 && !late(); page++) {
    const res = await fetchJson(`${url}${url.includes('?') ? '&' : '?'}limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    const items = res.items ?? res.servers ?? [];
    if (!items.length || JSON.stringify(items[0]) === first) break;
    first = JSON.stringify(items[0]);
    out.push(res);
    cursor = res.metadata?.nextCursor ?? res.nextCursor;
    if (!cursor) break;
  }
  return out;
}

const NPM = 'https://registry.npmjs.org/-/v1/search';
const REGISTRIES = {
  npm: {
    async rows(queries) {
      const out = new Map();
      for (const q of ['keywords:claude-plugin', 'keywords:agent-skills', 'keywords:claude-code', 'keywords:mcp-server', ...queries]) {
        if (late()) break;
        const res = await fetchJson(`${NPM}?text=${encodeURIComponent(q)}&size=250`);
        for (const { package: p, downloads } of res.objects ?? []) {
          out.set(p.name, {
            key: p.name, text: `${p.name} ${p.description ?? ''}`,
            note: `npm · ${(downloads?.monthly ?? 0).toLocaleString('en-US')} a month · ${parseRepo(p.links?.repository) ?? p.links?.repository ?? 'no repository'}`,
          });
        }
      }
      return [...out.values()];
    },
  },
  mcp: {
    async rows() {
      return (await pages('https://registry.modelcontextprotocol.io/v0/servers')).flatMap((res) => (res.servers ?? []).map(({ server }) => {
        const repo = parseRepo(server.repository?.url);
        return {
          key: server.name, text: `${server.title ?? ''} ${server.description ?? ''}`,
          note: `mcp · ${repo ?? server.repository?.url ?? 'no repository'}${server.repository?.url && !repo ? ' (not GitHub)' : ''}`,
        };
      }));
    },
  },
  // Searches by keyword and answers with skills: grouped by the repository they come from.
  'skills-sh': {
    async rows(queries) {
      const byRepo = new Map();
      for (const q of [...PROBES, ...queries]) {
        if (late()) break;
        const res = await fetchJson(`https://skills.sh/api/search?q=${encodeURIComponent(q)}`);
        for (const s of res.skills ?? []) {
          const repo = parseRepo(s.source);
          if (!repo) continue;
          const row = byRepo.get(repo) ?? { key: repo, text: '', installs: 0, found: [] };
          row.text += ` ${s.skillId ?? ''} ${s.name ?? ''}`;
          row.installs += s.installs ?? 0;
          row.found.push(q);
          byRepo.set(repo, row);
        }
      }
      return [...byRepo.values()].map((row) => ({
        ...row, note: `skills.sh · ${row.installs.toLocaleString('en-US')} installs · found by ${[...new Set(row.found)].slice(0, 5).join(' ')}${row.found.length > 5 ? ' …' : ''}`,
      }));
    },
  },
  clawhub: {
    async rows() {
      return (await pages('https://clawhub.ai/api/v1/skills')).flatMap((res) => (res.items ?? []).map((s) => ({
        key: `${s.ownerHandle}/${s.slug}`, text: `${s.displayName ?? ''} ${s.summary ?? ''} ${(s.topics ?? []).join(' ')}`,
        note: `clawhub · ★${s.stats?.stars ?? 0} · ${s.stats?.installs ?? 0} installs · ${s.latestVersion?.license ?? 'no license'} · hosted there`,
      })));
    },
  },
  gitlab: {
    async rows(queries) {
      const out = new Map();
      for (const q of [...PROBES, ...queries]) {
        if (late()) break;
        const res = await fetchJson(`https://gitlab.com/api/v4/projects?search=${encodeURIComponent(q)}&per_page=100&order_by=last_activity_at`);
        for (const p of res) {
          out.set(p.path_with_namespace, {
            key: p.path_with_namespace, text: `${p.name} ${p.description ?? ''} ${(p.topics ?? []).join(' ')}`,
            note: `gitlab · ★${p.star_count ?? 0} · ${date(p.last_activity_at)} · ${p.web_url}`,
          });
        }
      }
      return [...out.values()];
    },
  },
};

// What waits for a review: why the gate held it, what it is about, and how much text a reviewer
// would read to judge it — three characters to the token, with the line numbers.
function stagedRows(dir) {
  const rows = [];
  for (const sourceId of readdirSync(dir).sort()) {
    for (const file of readdirSync(join(dir, sourceId)).filter((f) => f.endsWith('.json')).sort()) {
      const entry = readJson(join(dir, sourceId, file));
      const plugin = join(dir, sourceId, file.slice(0, -'.json'.length));
      const chars = walk(plugin).filter(isTextPath).reduce((n, f) => n + readFileSync(join(plugin, f), 'utf8').length, 0);
      const kinds = [...new Set((entry.gate?.reasons ?? []).map((r) => r.kind))];
      rows.push({
        ...triage(`${entry.name}: ${entry.description ?? ''}`), key: `${sourceId}/${entry.name}`,
        note: `${kinds.join(',') || 'direct'} · about ${Math.max(1, Math.round(chars / 3000))}k tokens to read`,
      });
    }
  }
  return rows;
}

const MODES = {
  async repos() {
    setToken(resolveToken());
    const known = new Set(readJson(join(root, 'sources.json')).sources.map((s) => s.repo));
    return mapLimit(args.names, 8, (repo) => repoRow(repo, known));
  },
  async source() {
    setToken(resolveToken());
    const sources = readJson(join(root, 'sources.json')).sources;
    const out = [];
    for (const repo of args.names) out.push(...await sourceRows(repo, sources));
    return out;
  },
  async registries() {
    const queries = args.query ? [args.query] : [];
    const out = [];
    for (const name of args.names.length ? args.names : Object.keys(REGISTRIES)) {
      if (!REGISTRIES[name]) { console.log(`${name}: unknown registry`); continue; }
      deadline = Date.now() + 120_000;
      const started = Date.now();
      try {
        const rows = await REGISTRIES[name].rows(queries);
        out.push(...rows.map((row) => ({ ...triage(row.text), ...row })));
        console.error(`${name}: ${rows.length} rows in ${Math.round((Date.now() - started) / 1000)}s`);
      } catch (err) {
        console.error(`${name}: unavailable (${cut(err.message, 80)})`);
      }
    }
    return out;
  },
  async staged() {
    const dir = args.names[0] ?? [join(root, '.harvest', 'dry-run', 'review'), join(root, '.harvest', 'review')].find(existsSync);
    if (!dir || !existsSync(dir)) throw new Error('nothing is staged: run scripts/harvest.mjs first');
    return stagedRows(dir);
  },
};

try {
  if (!MODES[mode]) throw new Error('usage: triage repos owner/a ... | source owner/repo ... | registries [name ...] [--query text] | staged [dir] [--min N] [--top N]');
  const rows = await MODES[mode]();
  const min = Number(args.min ?? (mode === 'registries' ? 2 : 0));
  // --list: the keys that pass, one per line and whole — what an include list is made of.
  if (args.list) {
    const top = Number(args.top ?? Infinity);
    rows.filter((r) => r.score >= min).sort((a, b) => b.score - a.score || a.key.localeCompare(b.key)).slice(0, top).forEach((r) => console.log(r.key));
  } else {
    table(rows, min, Number(args.top ?? 40));
  }
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
