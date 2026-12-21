// Regenerates .claude-plugin/marketplace.json from skills/*/SKILL.md and catalog/**.json,
// and creates a .zcode-plugin/plugin.json for any skill dir missing one.
// Run from repo root: node scripts/generate-marketplace.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillCategory } from './lib/category.mjs';
import { NAME_RE, parseFrontmatter, readJson } from './lib/util.mjs';

const KNOWN_CATEGORIES = new Set(['productivity', 'developer-tools', 'utilities', 'finance', 'legal', 'template', 'other']);
// ZCode fills in the icon of a plugin it knows by name, from its own catalog: every plugin of
// claude-plugins-official is in it. Other plugins show their own logo when the author shipped
// one — an icon URL in the manifest, or an icon file the aggregator hosts — and the GitHub
// avatar of the author otherwise.
const ICONS_FROM_ZCODE = 'anthropics/claude-plugins-official';
// This repository on GitHub, from origin: where the plugins and their icon files live.
const repoOf = (root) => {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
    return url.match(/github\.com[:/](.+?)(?:\.git)?$/)?.[1] ?? null;
  } catch { return null; }
};
const iconOf = (entry, repo) => {
  if (entry.source?.repo === ICONS_FROM_ZCODE) return {};
  if (entry.icon?.startsWith('https://')) return { icon: entry.icon };
  if (entry.icon && repo) return { icon: `https://raw.githubusercontent.com/${repo}/main/plugins/${entry.sourceId}/${entry.name}/${entry.icon}` };
  return entry.author?.url ? { icon: `${entry.author.url}.png` } : {};
};

export function buildCatalog(root) {
  const repo = repoOf(root);
  const plugins = [];
  const skillsDir = join(root, 'skills');
  if (existsSync(skillsDir)) {
    const skillDirs = readdirSync(skillsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    for (const name of skillDirs) {
      const dir = join(skillsDir, name);
      const skillMdPath = join(dir, 'SKILL.md');
      if (!existsSync(skillMdPath)) {
        console.log(`skip ${name}: no SKILL.md`);
        continue;
      }
      const fm = parseFrontmatter(readFileSync(skillMdPath, 'utf8'));
      const skillName = fm.name || name;
      const description = (fm.description || '').slice(0, 200);

      const manifestPath = join(dir, '.zcode-plugin', 'plugin.json');
      if (!existsSync(manifestPath)) {
        mkdirSync(join(dir, '.zcode-plugin'), { recursive: true });
        writeFileSync(manifestPath, JSON.stringify({
          name: skillName,
          version: '0.1.0',
          description,
          skills: '.',
        }, null, 2) + '\n');
        console.log(`created ${manifestPath}`);
      }
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

      plugins.push({
        name: skillName,
        source: `./skills/${name}`,
        version: manifest.version,
        description,
        category: skillCategory(name, fm.description),
      });
    }
  }

  // Plugins harvested from other repositories: catalog/<source>/<plugin>.json describes
  // plugins/<source>/<plugin>/. Entries whose plugin has not landed yet are not listed.
  const catalogDir = join(root, 'catalog');
  if (existsSync(catalogDir)) {
    for (const sourceId of readdirSync(catalogDir).sort()) {
      for (const file of readdirSync(join(catalogDir, sourceId)).sort()) {
        if (!file.endsWith('.json')) continue;
        const entry = readJson(join(catalogDir, sourceId, file));
        if (!existsSync(join(root, 'plugins', sourceId, entry.name))) continue;
        plugins.push({
          name: entry.name,
          source: `./plugins/${sourceId}/${entry.name}`,
          version: entry.version,
          description: entry.description,
          category: entry.category,
          homepage: entry.homepage,
        author: entry.author,
        ...iconOf(entry, repo),
      });
      }
    }
  }

  const names = new Set();
  for (const plugin of plugins) {
    if (!NAME_RE.test(plugin.name)) throw new Error(`Invalid plugin name: ${plugin.name}`);
    if (names.has(plugin.name)) throw new Error(`Duplicate plugin name: ${plugin.name}`);
    if (!KNOWN_CATEGORIES.has(plugin.category)) throw new Error(`Unknown category "${plugin.category}" on ${plugin.name}`);
    names.add(plugin.name);
  }
  return {
    name: 'anthropics-skills',
    metadata: {
      description: 'ZCode plugins aggregated from anthropics/skills and other open-source marketplaces, split by category',
      version: '0.3.0',
    },
    plugins,
  };
}

export function generateMarketplace(root) {
  const catalog = buildCatalog(root);
  mkdirSync(join(root, '.claude-plugin'), { recursive: true });
  writeFileSync(join(root, '.claude-plugin', 'marketplace.json'), JSON.stringify(catalog, null, 2) + '\n');
  return catalog;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const catalog = generateMarketplace(process.cwd());
  console.log(`wrote .claude-plugin/marketplace.json with ${catalog.plugins.length} plugins`);
}
