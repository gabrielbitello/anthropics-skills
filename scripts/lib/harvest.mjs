// Harvests plugins from the repos listed in sources.json into this aggregator.
//
//   node scripts/harvest.mjs             prose-only plugins are written to plugins/ and catalog/;
//                                       plugins that carry executable code are staged under
//                                       .harvest/review and turned into PRs by scripts/gate-pr.mjs
//   node scripts/harvest.mjs --dry-run   same plan, written under .harvest/dry-run only
//
// Nothing from an upstream repository is ever executed: plugins are listed, downloaded
// and copied as bytes.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { categorize } from './category.mjs';
import { applyDictionary, compileDictionary, globToRegExp, namespaceCommands, structuralWarnings } from './compat.mjs';
import { addToIndex, contentKey, createIndex, decide, normalizeName } from './dedup.mjs';
import { classifyGate, compilePatterns, normalizePath, runtimeFetchers } from './gate.mjs';
import { download, github, mapLimit, parseRepo, repoSlug, setToken } from './github.mjs';
import {
  MAX_FILE_BYTES, baseName, decodeText, isSafeRelPath, isTextPath, parseFrontmatter, readJson, sha256, slugify,
  truncate, writeFiles, writeJson,
} from './util.mjs';

// Bump when the harvester changes what it writes, so every plugin is rebuilt once.
export const PIPELINE_VERSION = 3;
export const STAGING_DIR = '.harvest';
const DEFAULT_MAX_PLUGINS = 20;
const UNSUPPORTED_MANIFEST_KEYS = ['channels', 'lspServers', 'outputStyles', 'settings'];
const MANIFEST_PATHS = ['.zcode-plugin/plugin.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];
export const MARKETPLACE_PATHS = ['.claude-plugin/marketplace.json', 'marketplace.json'];
const LICENSES = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'CC0-1.0']);
const LICENSE_FILE = /^(LICENSE|LICENCE|COPYING)(\.[A-Za-z0-9]+)?$/i;
const NOISE = /(^|\/)(node_modules|__pycache__|\.git|\.github|\.venv|venv|\.idea|\.vscode)(\/|$)|(^|\/)\.git[^/]*$|\.py[cod]$|(^|\/)\.DS_Store$/;
// Test suites and eval fixtures play no part when a plugin runs.
const NOT_SHIPPED = /^(tests?|__tests__|evals?|fixtures|examples?)\//;
// Images and video outside the component directories only decorate READMEs.
const MEDIA = /\.(png|jpe?g|gif|webp|svg|ico|mp4|webm|mov|pdf)$/i;
const COMPONENT_DIR = /^(skills|commands|agents|hooks)\//;
// A plugin that is the whole repository keeps only what a plugin needs.
const ROOT_PLUGIN_KEEP = /^(skills|commands|agents|hooks|\.zcode-plugin|\.claude-plugin|\.codex-plugin)\/|^(\.mcp\.json|LICENSE[\w.-]*|LICENCE[\w.-]*|COPYING[\w.-]*|README\.md|SKILL\.md)$/;
const MAX_PLUGIN_FILES = 300;
const MAX_PLUGIN_BYTES = 3 * 1024 * 1024;
const BODY_CHARS = 20_000;
const WARNINGS_SHOWN = 20;
const LEADS_SHOWN = 30;

const githubRemote = {
  async resolveCommit(repo, ref) {
    if (/^[0-9a-f]{40}$/.test(ref ?? '')) return ref;
    const branch = ref ?? (await github(`/repos/${repo}`)).default_branch;
    return (await github(`/repos/${repo}/commits/${encodeURIComponent(branch)}`)).sha;
  },
  async getTree(repo, commit) {
    const res = await github(`/repos/${repo}/git/trees/${commit}?recursive=1`);
    if (res.truncated) throw new Error(`tree of ${repo}@${commit.slice(0, 7)} is too large to list`);
    return res.tree;
  },
  async searchRepositories(query, sort = 'stars') {
    return (await github(`/search/repositories?q=${encodeURIComponent(query)}&sort=${sort}&order=desc&per_page=100`)).items ?? [];
  },
  // Repositories that hold a file of a given shape, most recently indexed first: what finds
  // the ones nobody tagged with a topic. Only the first page; discovery admits a few per run.
  async searchCode(query) {
    const res = await github(`/search/code?q=${encodeURIComponent(query)}&sort=indexed&order=desc&per_page=100`);
    return [...new Set((res.items ?? []).map((item) => item.repository?.full_name).filter(Boolean))];
  },
  async stars(repo) {
    return (await github(`/repos/${repo}`)).stargazers_count ?? 0;
  },
  download,
};

// Caches commits, trees and license texts for the duration of one run.
function cachedRemote(remote) {
  const commits = new Map();
  const trees = new Map();
  return {
    commit(repo, ref) {
      const key = `${repo}@${ref ?? ''}`;
      if (!commits.has(key)) commits.set(key, remote.resolveCommit(repo, ref));
      return commits.get(key);
    },
    tree(repo, commit) {
      const key = `${repo}@${commit}`;
      if (!trees.has(key)) trees.set(key, remote.getTree(repo, commit).then((list) => new Map(list.map((e) => [e.path, e]))));
      return trees.get(key);
    },
    download: (repo, commit, path) => remote.download(repo, commit, path),
    searchRepositories: (query, sort) => remote.searchRepositories(query, sort),
    searchCode: (query) => remote.searchCode(query),
    stars: (repo) => remote.stars(repo),
    async text(repo, commit, path) {
      return decodeText(await remote.download(repo, commit, path));
    },
  };
}

export function detectLicense(text) {
  if (!text) return null;
  const head = text.slice(0, 4000);
  if (/Redistribution and use in source and binary forms/.test(head)) {
    return /Neither the name of/.test(head) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  }
  for (const [id, re] of [
    ['Apache-2.0', /Apache License[\s\S]{0,80}?Version\s+2\.0|Licensed under the Apache License/],
    ['MIT', /Permission is hereby granted, free of charge/],
    ['ISC', /Permission to use, copy, modify, and\/or distribute this software for any/],
    ['0BSD', /BSD Zero Clause License|Zero-clause BSD/],
    ['Unlicense', /The Unlicense/],
    ['CC0-1.0', /CC0 1\.0 Universal/],
    // Outside the allowlist. It is named all the same, so that a source can accept it on its own.
    ['CC-BY-SA-4.0', /Attribution[- ]ShareAlike 4\.0/],
  ]) {
    if (re.test(head)) return id;
  }
  return 'other';
}

function parseJson(buffer) {
  try {
    const value = JSON.parse(String(buffer));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

// The dictionary and the gate patterns decide what a plugin becomes and where it goes:
// a change in either rebuilds and re-judges every plugin once.
function generatorId(root) {
  const data = ['compat/dictionary.json', 'gate/patterns.json'].map((p) => readFileSync(join(root, p)));
  return `${sha256(Buffer.concat(data)).slice(0, 12)}:${PIPELINE_VERSION}`;
}

function normalizeVersion(value) {
  const m = String(value ?? '').match(/^v?(\d+)\.(\d+)(?:\.(\d+))?$/);
  return m ? `${m[1]}.${m[2]}.${m[3] ?? 0}` : null;
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

// First release follows the upstream version when it has one; later releases bump the patch.
function nextVersion(prior, upstreamVersion) {
  const upstream = normalizeVersion(upstreamVersion);
  if (!prior) return upstream ?? '0.1.0';
  if (upstream && upstream !== normalizeVersion(prior.upstreamVersion) && compareVersions(upstream, prior.version) > 0) return upstream;
  const [major, minor, patch] = prior.version.split('.').map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function hashOutput(output) {
  return sha256([...output].map(([path, content]) => `${path}:${sha256(content)}`).sort().join('\n'));
}

function bodyOf(md) {
  return md.map(([, content]) => String(content)).join('\n').slice(0, BODY_CHARS);
}

function componentsOf(files) {
  const count = { skills: 0, commands: 0, agents: 0, hooks: 0, mcp: 0 };
  for (const path of files.keys()) {
    if (baseName(path) === 'SKILL.md') count.skills++;
    else if (/^commands\/.*\.md$/i.test(path)) count.commands++;
    else if (/^agents\/.*\.md$/i.test(path)) count.agents++;
    else if (baseName(path) === 'hooks.json') count.hooks++;
    else if (baseName(path) === '.mcp.json') count.mcp++;
  }
  return count;
}

async function readPlugin(ctx, repo, commit, tree, dir) {
  const prefix = dir ? `${dir}/` : '';
  // A plugin can carry its own logo: an `icon` in its manifest either is a URL, recorded as
  // it is, or names a media file that ships with the plugin (the media rule would drop it).
  let icon = null;
  const manifestPath = MANIFEST_PATHS.map((p) => `${prefix}${p}`).find((p) => tree.has(p));
  if (manifestPath) {
    try {
      const declared = String(parseJson(await ctx.remote.download(repo, commit, manifestPath))?.icon ?? '').trim();
      if (/^https:\/\/\S+$/i.test(declared) && declared.length <= 300) icon = declared;
      else if (declared && isSafeRelPath(normalizePath(declared)) && MEDIA.test(normalizePath(declared))) icon = normalizePath(declared);
    } catch { /* a manifest that cannot be read has no icon */ }
  }
  const iconRel = icon && !icon.startsWith('https://') ? icon : null;
  const keep = (path) => !NOISE.test(path) && !NOT_SHIPPED.test(path) && !(MEDIA.test(path) && !COMPONENT_DIR.test(path) && path !== iconRel)
    && (dir ? true : ROOT_PLUGIN_KEEP.test(path));
  const picked = [...tree.values()].filter((e) => e.type === 'blob' && e.mode !== '120000'
    && e.path.startsWith(prefix) && keep(e.path.slice(prefix.length)) && isSafeRelPath(e.path.slice(prefix.length)));
  const kept = picked.filter((e) => (e.size ?? 0) <= MAX_FILE_BYTES);
  const bytes = kept.reduce((n, e) => n + (e.size ?? 0), 0);
  if (kept.length > MAX_PLUGIN_FILES || bytes > MAX_PLUGIN_BYTES) {
    return { error: 'too-large', detail: `${kept.length} files, ${bytes} bytes` };
  }
  const buffers = await mapLimit(kept, 12, (e) => ctx.remote.download(repo, commit, e.path));
  const files = new Map();
  kept.forEach((e, i) => files.set(e.path.slice(prefix.length), buffers[i]));
  return {
    files,
    rawHash: sha256(kept.map((e) => `${e.path.slice(prefix.length)}:${e.sha}`).join('\n')),
    omitted: picked.length - kept.length,
    icon,
  };
}

async function rootLicenseText(ctx, repo, commit, tree) {
  const candidates = [...tree.keys()].filter((p) => LICENSE_FILE.test(p)).sort();
  if (!candidates.length) return null;
  return ctx.remote.text(repo, commit, candidates[0]);
}

// One agent definition from a wiki source: the plugin is the file, laid out where
// ZCode loads agents from. Files without an agent frontmatter are not agents.
async function readAgent(ctx, repo, commit, tree, file) {
  const text = decodeText(await ctx.remote.download(repo, commit, file));
  const frontmatter = parseFrontmatter(text ?? '');
  if (!text || !frontmatter.name) return { error: 'not-an-agent', detail: file };
  const slug = slugify(frontmatter.name);
  if (!slug) return { error: 'invalid-name', detail: frontmatter.name };
  return {
    files: new Map([[`agents/${slug}.md`, Buffer.from(text)]]),
    rawHash: sha256(`${file}:${tree.get(file)?.sha ?? ''}`),
    omitted: 0,
  };
}

function select(source, candidates, keyOf) {
  const excluded = (source.exclude ?? []).map(globToRegExp);
  let pool = candidates.filter((c) => !excluded.some((re) => re.test(keyOf(c))));
  if (source.include) {
    const chosen = source.include.map((key) => pool.find((c) => keyOf(c) === key)).filter(Boolean);
    return { chosen, missing: source.include.filter((key) => !pool.some((c) => keyOf(c) === key)), over: [] };
  }
  const cap = source.maxPlugins ?? DEFAULT_MAX_PLUGINS;
  return { chosen: pool.slice(0, cap), missing: [], over: pool.slice(cap) };
}

async function listCandidates(ctx, source, repo, commit, tree) {
  if (source.kind === 'plugin') {
    return [{ dir: normalizePath(source.path ?? ''), entry: null }];
  }
  // A bare MCP server has no plugin to list: the repository itself becomes one, from what the
  // source entry says to launch. That is the user's decision, never the harvester's own.
  if (source.kind === 'mcp') {
    if (typeof source.mcp?.command !== 'string' || !Array.isArray(source.mcp.args)) throw new Error('an mcp source needs mcp.command and mcp.args');
    return [{ dir: '', entry: { name: source.name ?? slugify(repo.split('/')[1]), description: source.description, version: source.version }, wholeRepo: true, mcp: source.mcp }];
  }
  if (source.kind === 'skills') {
    const out = [];
    for (const base of source.paths ?? []) {
      const prefix = `${normalizePath(base)}/`;
      const names = new Set();
      for (const path of tree.keys()) {
        const m = path.startsWith(prefix) ? path.slice(prefix.length).match(/^([^/]+)\/SKILL\.md$/) : null;
        if (m) names.add(m[1]);
      }
      for (const name of [...names].sort()) out.push({ dir: `${prefix.slice(0, -1)}/${name}`, entry: null, bare: true });
    }
    return out;
  }
  if (source.kind === 'agents') {
    // A wiki of subagents is a source of agents, not a marketplace: each agent
    // definition file becomes one plugin, so installs are chosen one by one.
    const out = [];
    for (const path of tree.keys()) {
      if (!/\.md$/i.test(path) || NOISE.test(path) || NOT_SHIPPED.test(path)
        || /(^|\/)README\.md$/i.test(path) || LICENSE_FILE.test(path.split('/').pop())) continue;
      out.push({ file: path, name: path.split('/').pop().replace(/\.md$/i, ''), entry: null });
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }
  const manifestPath = MARKETPLACE_PATHS.find((p) => tree.has(p));
  if (!manifestPath) throw new Error('no marketplace.json at the repository root');
  const manifest = parseJson(await ctx.remote.download(repo, commit, manifestPath)) ?? {};
  const entries = Array.isArray(manifest.plugins) ? manifest.plugins : Object.entries(manifest.plugins ?? {}).map(([name, e]) => ({ name, ...e }));
  const out = [];
  for (const entry of entries) {
    const src = entry?.source;
    if (typeof src === 'string' && !src.includes(':')) {
      const dir = normalizePath(src);
      if (!dir || tree.has(dir) || [...tree.keys()].some((p) => p.startsWith(`${dir}/`))) {
        out.push({ dir, entry, wholeRepo: !dir });
      } else {
        ctx.report.skipped.push({ source: repo, id: entry.name, reason: 'missing-dir', detail: String(src).slice(0, 80) });
      }
      continue;
    }
    const kind = src && typeof src === 'object' ? src.source : String(src);
    // A marketplace may point at the repository itself, in which case the repo is the plugin.
    if (['github', 'git'].includes(kind) && (src.repo ?? parseRepo(src.url)) === repo) {
      out.push({ dir: normalizePath(src.path ?? ''), entry, wholeRepo: !src.path });
      continue;
    }
    recordUnsupported(ctx, repo, kind, entry.name);
    if (['git-subdir', 'github', 'git'].includes(kind)) ctx.leads.push({ repo: src.repo ?? parseRepo(src.url), path: src.path, ref: src.sha ?? src.ref, name: entry.name, kind: 'plugin', via: repo });
    // A plugin fetched from a git URL is a repository of its own; what it is gets read
    // from its tree when it is admitted.
    if (kind === 'url' && parseRepo(src.url)) ctx.leads.push({ repo: parseRepo(src.url), ref: src.sha ?? src.ref, name: entry.name, kind: 'repo', via: repo });
  }
  return out;
}

function recordUnsupported(ctx, repo, kind, name) {
  let bucket = ctx.report.unsupported.find((u) => u.source === repo && u.kind === kind);
  if (!bucket) {
    bucket = { source: repo, kind, count: 0, examples: [] };
    ctx.report.unsupported.push(bucket);
  }
  bucket.count++;
  if (bucket.examples.length < 5) bucket.examples.push(name);
}

// Seeds the dedup index with what is already in the marketplace: this repo's own
// skills and every plugin that has already landed.
function seedIndex(ctx) {
  const items = [];
  const skillsDir = join(ctx.root, 'skills');
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir)) {
      const skill = join(skillsDir, name, 'SKILL.md');
      if (!existsSync(skill)) continue;
      const text = readFileSync(skill, 'utf8');
      const fm = parseFrontmatter(text);
      items.push({ id: `skills/${name}`, sourceId: 'skills', name: fm.name || name, description: fm.description ?? '', body: text, contentKey: contentKey([['SKILL.md', text]]), files: [['SKILL.md', text]] });
    }
  }
  for (const [id, entry] of ctx.existing) {
    const dir = join(ctx.root, 'plugins', entry.sourceId, entry.name);
    if (!existsSync(dir)) continue;
    const md = walkMd(dir).map((path) => [path, readFileSync(join(dir, path), 'utf8')]);
    items.push({ id, sourceId: entry.sourceId, name: entry.name, description: entry.description ?? '', body: bodyOf(md), contentKey: contentKey(md), files: md });
  }
  for (const item of items) addToIndex(ctx.index, { ...item, normalizedName: normalizeName(item.id.slice(item.id.indexOf('/') + 1)) });
}

function walkMd(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink() || entry.name === '.git') continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkMd(join(dir, entry.name), rel));
    else if (/\.(md|mdx)$/i.test(entry.name)) out.push(rel);
  }
  return out;
}

function loadExisting(root) {
  const existing = new Map();
  const catalogDir = join(root, 'catalog');
  if (!existsSync(catalogDir)) return existing;
  for (const sourceId of readdirSync(catalogDir).sort()) {
    const dir = join(catalogDir, sourceId);
    if (!statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue;
      const entry = readJson(join(dir, file));
      existing.set(entry.id, entry);
    }
  }
  return existing;
}

function relocateSkill(files, skillName) {
  const out = new Map();
  for (const [path, content] of files) out.set(`skills/${skillName}/${path}`, content);
  return out;
}

// Where a plugin keeps its commands: declared in the manifest, or the default directory.
// A manifest that maps command names to sources already fixes the names; nothing to move.
function commandRoots(manifest, files) {
  const declared = manifest?.commands;
  if (declared === undefined) return [...files.keys()].some((p) => p.startsWith('commands/')) ? ['commands'] : [];
  if (typeof declared === 'string') return [normalizePath(declared)];
  return Array.isArray(declared) ? declared.map(normalizePath) : [];
}

async function processCandidate(ctx, source, repo, commit, tree, c) {
  const sourceId = repoSlug(repo);
  const skip = (reason, detail) => ({ kind: 'skip', id: `${sourceId}/${c.entry?.name ?? c.name ?? c.dir}`, reason, detail });
  let read;
  try {
    read = c.file ? await readAgent(ctx, repo, commit, tree, c.file) : await readPlugin(ctx, repo, commit, tree, c.dir);
  } catch (err) {
    return skip('read-error', err.message);
  }
  if (read.error) return skip(read.error, read.detail);

  let files = read.files;
  const frontFile = c.bare ? 'SKILL.md' : c.file ? [...files.keys()][0] : null;
  const frontmatter = parseFrontmatter(frontFile ? String(files.get(frontFile) ?? '') : '');
  if (c.bare) files = relocateSkill(files, /^[a-z0-9][a-z0-9._-]{0,127}$/.test(frontmatter.name ?? '') ? frontmatter.name : c.dir.split('/').pop());

  const manifestPath = MANIFEST_PATHS.find((p) => files.has(p));
  let manifest = manifestPath ? parseJson(files.get(manifestPath)) : null;
  const unsupported = manifest ? UNSUPPORTED_MANIFEST_KEYS.filter((k) => k in manifest) : [];
  if (unsupported.length) return skip('unsupported-manifest-keys', unsupported.join(', '));

  const slug = slugify(c.entry?.name ?? manifest?.name ?? frontmatter.name ?? source.name ?? (c.dir ?? c.file ?? '').split('/').pop());
  if (!slug) return skip('invalid-name');
  const id = `${sourceId}/${slug}`;
  const prior = ctx.existing.get(id);
  if (prior && prior.rawHash === read.rawHash && prior.generator === ctx.generator) return { kind: 'unchanged' };

  const licenseFile = [...files.keys()].find((p) => !p.includes('/') && LICENSE_FILE.test(p));
  const licenseText = licenseFile ? decodeText(files.get(licenseFile)) : await rootLicenseText(ctx, repo, commit, tree);
  const license = detectLicense(licenseText);
  // A license outside the allowlist passes for the one source that names it: the user's call, kept next to the repository.
  if (!LICENSES.has(license) && source.license !== license) return skip(license ? 'license-not-allowed' : 'license-missing', license ?? 'no license file');

  const md = [...files].filter(([p]) => /\.(md|mdx)$/i.test(p));
  const description = truncate(c.entry?.description ?? manifest?.description ?? frontmatter.description ?? '');
  // The plugin's own logo: the manifest's icon first, an icon URL on the marketplace entry second.
  const entryIcon = /^https:\/\/\S+$/i.test(String(c.entry?.icon ?? '').trim()) && String(c.entry?.icon ?? '').trim().length <= 300
    ? String(c.entry.icon).trim() : null;
  const icon = read.icon ?? entryIcon;
  const decision = decide(ctx.index, {
    id, sourceId, name: slug, normalizedName: normalizeName(slug), description, body: bodyOf(md), contentKey: contentKey(md),
    files: md.map(([path, content]) => [path, String(content)]),
  });
  if (decision.action !== 'insert') return { kind: decision.action, reason: decision.reason, id, of: decision.of, sim: decision.sim };

  // Once a plugin is published under a name it keeps it, so installs do not break.
  const name = prior ? prior.name : decision.name;
  const upstreamVersion = c.entry?.version ?? manifest?.version ?? null;
  const owner = repo.split('/')[0];
  const homePath = c.dir ?? c.file ?? '';
  const homepage = `https://github.com/${repo}/tree/${commit}${homePath ? `/${homePath}` : ''}`;

  const output = new Map(files);
  if (manifestPath) {
    if (manifest.name !== name) {
      manifest.name = name;
      output.set(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    }
  } else {
    output.set('.zcode-plugin/plugin.json', JSON.stringify({
      name,
      version: prior?.version ?? normalizeVersion(upstreamVersion) ?? '0.1.0',
      description,
      author: { name: owner, url: `https://github.com/${owner}` },
      license,
      homepage,
      ...(output.has('SKILL.md') ? { skills: '.' } : {}),
    }, null, 2) + '\n');
  }
  if (!licenseFile) output.set('LICENSE', licenseText);

  const textFiles = new Map();
  for (const [path, content] of output) {
    if (!isTextPath(path) || LICENSE_FILE.test(baseName(path))) continue;
    const text = decodeText(content);
    if (text !== null) textFiles.set(path, text);
  }
  const { applied, unmapped } = applyDictionary(textFiles, ctx.compiled);
  for (const [path, text] of textFiles) output.set(path, text);
  if (manifestPath) {
    const moved = namespaceCommands(output, name, commandRoots(manifest, output));
    if (moved) applied.push({ rule: 'commands-namespace', file: 'commands/', count: moved });
  }
  const warnings = [...unmapped, ...structuralWarnings(output)];

  // What a bare MCP server runs, as its source entry says, with `{commit}` wherever the entry
  // pins it to the one being harvested: what was reviewed is what runs.
  if (c.mcp) {
    const pin = (value) => (typeof value === 'string' ? value.replaceAll('{commit}', commit) : value);
    output.set('.mcp.json', JSON.stringify({
      mcpServers: { [name]: { command: pin(c.mcp.command), args: c.mcp.args.map(pin), ...(c.mcp.env ? { env: Object.fromEntries(Object.entries(c.mcp.env).map(([k, v]) => [k, pin(v)])) } : {}) } },
    }, null, 2) + '\n');
  }

  const gate = classifyGate(output, ctx.patterns);
  const forced = source.discovered && gate.decision === 'direct';
  const upstreamChanged = !prior || prior.rawHash !== read.rawHash;
  // A plugin that already went through a review only comes back when its upstream code
  // changes. One that never did goes now, even if the only new thing is a stricter rule.
  const reviewed = prior?.gate?.decision === 'review' || Boolean(prior?.gate?.forced);
  const outputHash = hashOutput(output);
  // A reviewed plugin stays direct while nothing changes at its upstream commit AND what we
  // ship is the same set of files: a change in the shipped set — like a logo the manifest
  // declares and the harvester starts carrying — is a new pull request, even without
  // upstream movement.
  const lane = gate.decision === 'direct' && !forced ? 'direct'
    : reviewed && !upstreamChanged && prior.outputHash === outputHash ? 'direct' : 'review';
  if (lane === 'direct' && prior && prior.outputHash === outputHash) return { kind: 'unchanged' };

  const version = prior ? nextVersion(prior, upstreamVersion) : normalizeVersion(upstreamVersion) ?? '0.1.0';
  const entry = {
    id,
    sourceId,
    name,
    version,
    upstreamVersion,
    category: categorize({ category: c.entry?.category, name, description }),
    description,
    source: { repo, commit, path: c.dir ?? c.file ?? '.', license },
    discovered: Boolean(source.discovered),
    homepage,
    author: { name: owner, url: `https://github.com/${owner}` },
    ...(icon ? { icon } : {}),
    components: componentsOf(output),
    gate: { decision: gate.decision, ...(forced ? { forced: 'discovered' } : {}), reasons: gate.reasons, runtimeFetchers: runtimeFetchers(output) },
    rawHash: read.rawHash,
    omittedFiles: read.omitted,
    outputHash,
    generator: ctx.generator,
    adaptations: applied,
    compatWarnings: warnings.slice(0, WARNINGS_SHOWN).map(({ detector, file, line, detail }) => ({ detector, file, ...(line ? { line } : {}), detail })),
    compatWarningsTotal: warnings.length,
    harvestedAt: ctx.now(),
  };
  return { kind: lane, id, name, sourceId, prior: Boolean(prior), output, entry };
}

// Prose-only plugins go to plugins/ and catalog/ (under .harvest/dry-run in a dry run);
// gated ones wait under .harvest/review for scripts/gate-pr.mjs. A plugin that used to land
// directly and is now gated leaves the tree until it has been reviewed.
function writeItem(ctx, item) {
  if (item.kind === 'review') {
    if (item.prior && !ctx.dryRun) {
      rmSync(join(ctx.root, 'plugins', item.sourceId, item.name), { recursive: true, force: true });
      rmSync(join(ctx.root, 'catalog', item.sourceId, `${item.name}.json`), { force: true });
    }
    writeFiles(join(ctx.reviewDir, item.sourceId, item.name), item.output);
    writeJson(join(ctx.reviewDir, item.sourceId, `${item.name}.json`), item.entry);
    return;
  }
  const pluginDir = join(ctx.out, 'plugins', item.sourceId, item.name);
  rmSync(pluginDir, { recursive: true, force: true });
  writeFiles(pluginDir, item.output);
  writeJson(join(ctx.out, 'catalog', item.sourceId, `${item.name}.json`), item.entry);
}

const describe = (item) => ({
  id: item.id, name: item.name, category: item.entry.category, version: item.entry.version,
  gate: item.entry.gate.decision, forced: Boolean(item.entry.gate.forced), reasons: item.entry.gate.reasons.length,
  update: item.prior, outputHash: item.entry.outputHash,
});

async function harvestSource(ctx, source) {
  const repo = parseRepo(source.repo);
  if (!repo) throw new Error(`invalid repo: ${source.repo}`);
  const commit = await ctx.remote.commit(repo, source.ref);
  const tree = await ctx.remote.tree(repo, commit);
  const candidates = await listCandidates(ctx, source, repo, commit, tree);
  const keyOf = (c) => c.entry?.name ?? c.name ?? c.dir;
  const { chosen, missing, over } = select(source, candidates, keyOf);
  const sourceId = repoSlug(repo);
  for (const name of missing) ctx.report.skipped.push({ source: repo, id: name, reason: 'not-found' });
  if (over.length) ctx.report.overCap.push({ source: repo, skipped: over.map(keyOf) });
  for (const c of chosen) {
    const item = await processCandidate(ctx, source, repo, commit, tree, c);
    if (item.kind === 'unchanged') {
      ctx.report.unchanged++;
    } else if (item.kind === 'skip' || item.kind === 'hold') {
      const { kind, ...record } = item;
      ctx.report[kind === 'skip' ? 'skipped' : 'held'].push({ source: repo, ...record, ...(record.detail ? { detail: String(record.detail).slice(0, 200) } : {}) });
    } else {
      writeItem(ctx, item);
      ctx.report[item.kind].push({ ...describe(item), source: repo, sourceId });
      const md = [...item.output].filter(([p]) => /\.(md|mdx)$/i.test(p)).map(([path, content]) => [path, String(content)]);
      addToIndex(ctx.index, {
        id: item.id, sourceId, name: item.name, normalizedName: normalizeName(item.id.slice(item.id.indexOf('/') + 1)),
        description: item.entry.description, body: bodyOf(md), contentKey: contentKey(md), files: md,
      });
    }
  }
}

// Self-expansion: new sources come from the marketplaces we already trust and from
// GitHub topic search. Whatever arrives this way is untrusted, so everything it
// produces goes through a PR.
async function discover(ctx, trusted) {
  const settings = ctx.sources.discovery;
  if (!settings?.enabled || ctx.only || !ctx.discover) return [];
  const known = new Set(ctx.sources.sources.map((s) => s.repo));
  const blocked = new Set(Object.keys(ctx.sources.blocked ?? {}));
  const budget = Math.min(settings.maxNewPerRun ?? 2, (settings.maxSources ?? 40) - known.size);
  // Nothing left to admit: nothing to search for either.
  if (budget <= 0) return [];
  const fromTopics = [];
  const seenTopics = new Set();
  try {
    for (const topic of settings.topics ?? []) {
      // stars = the famous; updated = the active that never trended. Both ends matter.
      for (const sort of ['stars', 'updated']) {
        for (const r of await ctx.remote.searchRepositories(`topic:${topic} fork:false archived:false`, sort)) {
          if (seenTopics.has(r.full_name)) continue;
          seenTopics.add(r.full_name);
          fromTopics.push({ repo: r.full_name, kind: 'marketplace', via: `topic:${topic}` });
        }
      }
    }
  } catch (err) {
    ctx.report.leads.push({ repo: 'topic search', why: err.message });
  }
  // The same without a topic: repositories that hold a file of a given shape. Nobody had to
  // list them, so this is where the ones nobody knows come from.
  const fromCode = [];
  const seenCode = new Set();
  try {
    for (const query of settings.codeSearch ?? []) {
      for (const repo of await ctx.remote.searchCode(query)) {
        if (seenCode.has(repo)) continue;
        seenCode.add(repo);
        fromCode.push({ repo, kind: 'repo', via: `code: ${query}` });
      }
    }
  } catch (err) {
    ctx.report.leads.push({ repo: 'code search', why: err.message });
  }
  // What a trusted marketplace points at goes most starred first: among plugins it vouched
  // for, that is the one people chose. One that cannot be read keeps the order it came in.
  const fromMarketplaces = [...ctx.leads];
  if (budget > 0) {
    const stars = new Map();
    await mapLimit([...new Set(fromMarketplaces.map((lead) => lead.repo))], 8, async (repo) => {
      try {
        stars.set(repo, await ctx.remote.stars(repo));
      } catch { /* not ranked */ }
    });
    fromMarketplaces.sort((a, b) => (stars.get(b.repo) ?? 0) - (stars.get(a.repo) ?? 0));
  }
  // The kinds of lead take turns, so none starves the others — and one a trusted marketplace
  // vouched for goes twice: the turns run marketplace, topic, marketplace, code.
  const vouched = [fromMarketplaces.filter((_, i) => i % 2 === 0), fromMarketplaces.filter((_, i) => i % 2 === 1)];
  const interleave = (feeders) => {
    const out = [];
    for (let i = 0; i < Math.max(0, ...feeders.map((feeder) => feeder.length)); i++) {
      for (const feeder of feeders) if (feeder[i]) out.push(feeder[i]);
    }
    return out;
  };
  const all = interleave([vouched[0], fromTopics, vouched[1], fromCode]);

  // A producer the marketplace already carries adds nothing new, and neither does a second
  // repository of a new one. Each producer absent from the marketplace keeps one repository,
  // and those take the turns first — taken before the turns are dealt, so the share of
  // each kind holds as the marketplace grows. The rest follow.
  const ownerOf = (repo) => repo.split('/')[0].toLowerCase();
  const producers = new Set([...known].map(ownerOf));
  const usable = (lead) => {
    const repo = parseRepo(lead.repo);
    return repo && !known.has(repo) && !blocked.has(repo) ? repo : null;
  };
  const firstOfEach = (feeder) => feeder.filter((lead) => {
    const repo = usable(lead);
    if (!repo || producers.has(ownerOf(repo))) return false;
    producers.add(ownerOf(repo));
    return true;
  });
  // The marketplace claims a producer before a search does: its lead carries a path and a pin.
  const [first, second] = vouched.map(firstOfEach);
  const [newTopics, newCode] = [fromTopics, fromCode].map(firstOfEach);
  const fresh = new Set([...first, ...newTopics, ...second, ...newCode]);
  const queue = [...interleave([first, newTopics, second, newCode]), ...all.filter((lead) => !fresh.has(lead) && usable(lead))]
    .map((lead) => ({ lead, repo: parseRepo(lead.repo) }));

  const admitted = [];
  const refuse = (repo, why) => {
    if (ctx.report.leads.length < LEADS_SHOWN) ctx.report.leads.push({ repo, why });
  };
  const produced = () => ctx.report.direct.length + ctx.report.review.length + ctx.report.held.length + ctx.report.unchanged;
  for (const { lead, repo } of queue.flat()) {
    if (admitted.length >= budget) break;
    if (admitted.some((a) => a.repo === repo)) continue;
    const verdict = await admissionOf(ctx, lead, repo);
    if (verdict.why) {
      refuse(repo, verdict.why);
      continue;
    }
    const shape = verdict.shape;
    const source = {
      repo,
      kind: shape.kind,
      ...(shape.path ? { path: shape.path } : {}),
      ...(shape.paths ? { paths: shape.paths } : {}),
      // A single-plugin repository has no manifest and no directory to take a name
      // from: the marketplace entry names plugin leads, the repository names the rest.
      ...(shape.kind === 'plugin' && !shape.path && !lead.name ? { name: slugify(repo.split('/')[1]) } : {}),
      ...(lead.name ? { name: lead.name } : {}),
      ...(lead.ref ? { ref: lead.ref } : {}),
      via: lead.via,
      maxPlugins: settings.maxPluginsPerSource ?? 5,
      discovered: true,
      addedAt: ctx.now().slice(0, 10),
    };
    // What a source brings is only known once it is harvested. One that brings nothing —
    // every plugin too large, a duplicate, of an unsupported kind — gives its place back.
    const before = produced();
    const saved = structuredClone(ctx.index);
    try {
      await harvestSource(ctx, source);
    } catch (err) {
      ctx.index = saved;
      refuse(repo, String(err.message).slice(0, 200));
      continue;
    }
    if (produced() === before) {
      const why = [
        ...ctx.report.skipped.filter((s) => s.source === repo).map((s) => s.reason),
        ...ctx.report.unsupported.filter((u) => u.source === repo).map((u) => `${u.count} × ${u.kind}`),
      ];
      refuse(repo, why.length ? `brings nothing: ${why.join(', ')}` : 'brings nothing');
      continue;
    }
    // So does one that only republishes what the marketplace already carries: half or more
    // of its plugins come under a name and a description another source has. Whether two
    // plugins are the same thing is decided elsewhere; this only says the producer is not new.
    const sourceId = repoSlug(repo);
    const items = [...ctx.index.items.values()];
    const repeats = items.filter((item) => item.sourceId === sourceId && items.some((other) => other.id !== item.id
      && other.sourceId !== sourceId && other.normalizedName === item.normalizedName && other.description === item.description)).length;
    const brought = ['direct', 'review', 'held'].flatMap((key) => ctx.report[key]).filter((i) => i.source === repo).length;
    if (repeats > 0 && repeats * 2 >= brought) {
      rmSync(join(ctx.reviewDir, sourceId), { recursive: true, force: true });
      for (const key of ['direct', 'review', 'held', 'skipped', 'overCap', 'unsupported']) {
        ctx.report[key] = ctx.report[key].filter((i) => i.source !== repo);
      }
      ctx.index = saved;
      refuse(repo, `brings nothing new: ${repeats} of ${brought} plugins repeat a name and a description already in the marketplace`);
      continue;
    }
    admitted.push(source);
    known.add(repo);
  }
  if (admitted.length) {
    ctx.report.discoveredSources.push(...admitted.map(({ repo, kind, via }) => ({ repo, kind, via })));
    if (!ctx.dryRun) {
      ctx.sources.sources.push(...admitted);
      writeJson(join(ctx.root, 'sources.json'), ctx.sources);
    }
  }
  return admitted;
}

// What a repository is, read from its tree alone: a marketplace, one plugin (an MCP
// server keeps its .mcp.json at the root), a skills repository, or a wiki of agent
// definitions. Null when it is none of these — that is the refusal reason.
export function inferShape(tree) {
  if (MARKETPLACE_PATHS.some((p) => tree.has(p))) return { kind: 'marketplace' };
  // No path: the whole repository is the plugin, pruned by ROOT_PLUGIN_KEEP.
  if (MANIFEST_PATHS.some((p) => tree.has(p)) || tree.has('.mcp.json')) return { kind: 'plugin' };
  const underSkills = new Set();
  const topSkills = new Set();
  let looseMd = 0;
  for (const path of tree.keys()) {
    const m = path.match(/^(?:(skills\/)?([^/]+))\/SKILL\.md$/);
    if (m) (m[1] ? underSkills : topSkills).add(m[2]);
    else if (/\.md$/i.test(path) && !/(^|\/)(README|LICENSE|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|SUPPORT)\b/i.test(path)) looseMd++;
  }
  if (underSkills.size >= 3) return { kind: 'skills', paths: ['skills'] };
  if (topSkills.size >= 3) return { kind: 'skills', paths: [...topSkills].sort() };
  if (looseMd >= 15) return { kind: 'agents' };
  return null;
}

// Why a lead is not admitted yet (truthy `why`), or the source shape it joins as.
async function admissionOf(ctx, lead, repo) {
  try {
    const commit = await ctx.remote.commit(repo, lead.ref);
    const tree = await ctx.remote.tree(repo, commit);
    let shape;
    if (lead.kind === 'plugin') {
      // A trusted marketplace pointed at a path in this repository.
      if (![...tree.keys()].some((p) => p.startsWith(`${normalizePath(lead.path ?? '')}/`))) return { why: 'path not found' };
      shape = { kind: 'plugin', ...(lead.path ? { path: normalizePath(lead.path) } : {}) };
    } else {
      shape = inferShape(tree);
      if (!shape) return { why: 'no marketplace, plugin, skills or agents shape at the root' };
    }
    const license = detectLicense(await rootLicenseText(ctx, repo, commit, tree));
    if (!LICENSES.has(license)) return { why: `license ${license ?? 'missing'}` };
    return { shape };
  } catch (err) {
    return { why: err.message };
  }
}

export async function harvest({
  root, dryRun = false, only = null, discoverSources = true, token = '', remote = githubRemote, now = () => new Date().toISOString(),
}) {
  setToken(token);
  const sources = readJson(join(root, 'sources.json'));
  const selected = sources.sources.filter((s) => !only || s.repo === only || repoSlug(s.repo) === only);
  const staging = join(root, STAGING_DIR);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  const ctx = {
    root, dryRun, only, discover: discoverSources, remote: cachedRemote(remote), sources, leads: [],
    compiled: compileDictionary(readJson(join(root, 'compat', 'dictionary.json'))),
    patterns: compilePatterns(readJson(join(root, 'gate', 'patterns.json')).detectors),
    generator: generatorId(root),
    now,
    existing: loadExisting(root),
    index: createIndex(),
    out: dryRun ? join(staging, 'dry-run') : root,
    reviewDir: join(staging, dryRun ? 'dry-run' : '', 'review'),
    report: {
      dryRun, startedAt: now(), generator: generatorId(root), direct: [], review: [], refreshed: [], unchanged: 0,
      skipped: [], held: [], overCap: [], unsupported: [], discoveredSources: [], leads: [],
    },
  };
  seedIndex(ctx);

  for (const source of selected) {
    try {
      await harvestSource(ctx, source);
    } catch (err) {
      ctx.report.skipped.push({ source: source.repo, reason: 'source-error', detail: String(err.message).slice(0, 200) });
    }
  }
  await discover(ctx, selected);
  ctx.report.refreshed = ctx.report.direct.filter((item) => item.update);
  ctx.report.direct = ctx.report.direct.filter((item) => !item.update);
  ctx.report.finishedAt = now();
  writeJson(join(staging, 'report.json'), ctx.report);
  return ctx.report;
}

// Human-readable digest of a run, the same text for a dry run and for the real one.
export function summarize(report) {
  const list = (title, items, format) => [
    `${title} (${items.length})`,
    ...items.map((i) => `  - ${format(i)}`),
  ];
  const id = (i) => `${i.id} [${i.category}]${i.forced ? ' (fonte descoberta)' : ''}`;
  return [
    `Colheita ${report.dryRun ? '(dry-run) ' : ''}— gerador ${report.generator}`,
    ...list('direto para a main', report.direct, id),
    ...list('atualizado na main', report.refreshed, id),
    ...list('aguardando PR', report.review, id),
    `inalterados: ${report.unchanged}`,
    ...list('retidos (decisão pendente)', report.held, (i) => `${i.id} ≈ ${i.of}`),
    ...list('pulados', report.skipped, (i) => `${i.source ? `${i.source}: ` : ''}${i.id ?? ''} — ${i.reason}${i.detail ? ` (${i.detail})` : ''}`),
    ...list('fora do limite', report.overCap, (i) => `${i.source}: ${i.skipped.length} — ${i.skipped.slice(0, 8).join(', ')}${i.skipped.length > 8 ? ', …' : ''}`),
    ...list('tipo de source não suportado', report.unsupported, (i) => `${i.source}: ${i.count} × ${i.kind} — ${i.examples.join(', ')}`),
    ...list('fontes descobertas', report.discoveredSources, (i) => `${i.repo} (${i.kind}, via ${i.via})`),
    ...list('leads não admitidos', report.leads, (i) => `${i.repo}: ${i.why}`),
  ].join('\n');
}
