// Shared helpers for the harvester and the catalog generator.
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, sep } from 'node:path';

// Same rule ZCode applies to plugin and marketplace names.
export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/;
export const MAX_FILE_BYTES = 1024 * 1024;

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function writeJson(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
}

// Writes a Map<relative path, Buffer|string> below dir.
export function writeFiles(dir, files) {
  for (const [rel, content] of files) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

// Only paths that stay inside the tree they came from are accepted.
export function isSafeRelPath(path) {
  return typeof path === 'string' && path.length > 0 && path.length <= 400
    && !/[\\\r\n\0]/.test(path)
    && path.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

const decoder = new TextDecoder('utf-8', { fatal: true });

// null for anything that is not text; such files are copied as they are.
export function decodeText(buf) {
  if (buf.includes(0)) return null;
  try {
    return decoder.decode(buf);
  } catch {
    return null;
  }
}

// Minimal YAML frontmatter reader for the flat "key: value" shape SKILL.md files use.
export function parseFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const unquote = (value) => value.replace(/^(['"])([\s\S]*)\1$/, '$2');
  const out = {};
  let key = null;
  let buf = [];
  for (const line of m[1].split(/\r?\n/)) {
    if (/^[a-zA-Z_-]+:/.test(line)) {
      if (key) out[key] = unquote(buf.join(' ').replace(/\s+/g, ' ').trim());
      const i = line.indexOf(':');
      key = line.slice(0, i).trim();
      buf = [line.slice(i + 1).trim()];
    } else if (key) {
      buf.push(line.trim());
    }
  }
  if (key) out[key] = unquote(buf.join(' ').replace(/\s+/g, ' ').trim());
  return out;
}

export function truncate(text, max = 200) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) : s;
}

// Turns an upstream name into a valid ZCode plugin name; null when nothing usable is left.
export function slugify(name) {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 128)
    .replace(/^[.-]+/, '').replace(/[.-]+$/, '');
  return NAME_RE.test(slug) ? slug : null;
}

// Lists regular files below dir as posix paths relative to dir, skipping symlinks and .git.
export function walk(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.git' || entry.isSymbolicLink()) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function baseName(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function isTextPath(path) {
  return /\.(md|mdx|txt|json|ya?ml|toml|ini|cfg|csv|xml|html?|css|scss|sh|bash|zsh|py|rb|pl|php|lua|r|js|mjs|cjs|ts|tsx|jsx|go|rs|java|kt|swift|c|h|cpp|hpp|cs|sql|ps1|psm1)$/i.test(extname(path));
}
