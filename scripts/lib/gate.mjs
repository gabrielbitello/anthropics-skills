// Decides whether a plugin ships code that will run on the user's machine.
//   'direct' → instructions only; may land on main without a review.
//   'review' → carries executable code; must go through a PR and a security scan.
import { extname } from 'node:path';
import { baseName, decodeText } from './util.mjs';

const SCRIPT_EXTENSIONS = new Set([
  // shell
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd',
  // scripting
  '.py', '.rb', '.pl', '.php', '.lua', '.r', '.jl',
  // js / ts
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.coffee',
  // compiled
  '.go', '.rs', '.java', '.kt', '.kts', '.swift', '.m', '.mm', '.c', '.h', '.cc', '.cpp', '.hpp',
  '.cs', '.hs', '.ex', '.exs', '.erl', '.clj', '.scala', '.dart', '.sql',
]);
const INLINE_CODE_LANGUAGES = new Set([
  'bash', 'sh', 'shell', 'zsh', 'console', 'powershell', 'ps1', 'pwsh', 'cmd', 'bat',
  'python', 'py', 'python3', 'javascript', 'js', 'node', 'typescript', 'ts', 'tsx', 'jsx',
  'ruby', 'rb', 'perl', 'php', 'lua', 'r', 'go', 'golang', 'rust', 'rs', 'java', 'kotlin', 'kt',
  'swift', 'c', 'cpp', 'c++', 'csharp', 'c#', 'cs', 'scala', 'dart', 'sql',
]);
const MARKDOWN = new Set(['.md', '.mdx']);
const MANIFEST = /(^|\/)\.(zcode|claude|codex)-plugin\/plugin\.json$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)/;
const BASH_MARKER = /!`([^`\n]+)`/g;
const RUNTIME_FETCHER = /^(npx|uvx|pipx|bunx|pnpm|yarn|docker|deno)\b/;

export function isScriptFile(path) {
  return SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());
}

// Every fenced code block in a markdown text: { lang, line, code, exec }. A block whose
// info string starts with "!" (```! cmd) is shell that Claude Code runs in advance.
export function fencedBlocks(text) {
  const blocks = [];
  let open = null;
  text.split('\n').forEach((line, i) => {
    const m = line.match(FENCE);
    if (open) {
      if (m && m[1][0] === open.char && m[1].length >= open.length && !m[2]) {
        blocks.push(open);
        open = null;
        return;
      }
      open.code.push(line);
      return;
    }
    if (m) open = { char: m[1][0], length: m[1].length, lang: m[2].toLowerCase(), exec: m[2].startsWith('!'), line: i + 1, code: [] };
  });
  if (open) blocks.push(open);
  return blocks;
}

// The code a markdown file asks the agent to run: fenced blocks in executable languages
// and, in commands, the "!`cmd`" markers. Sorted by line.
export function executableBlocks(text, { bashMarkers = false } = {}) {
  const blocks = fencedBlocks(text)
    .filter((b) => b.exec || INLINE_CODE_LANGUAGES.has(b.lang))
    .map((b) => ({ lang: b.lang.replace(/^!+/, '') || 'bash', line: b.line, code: b.code.join('\n') }));
  if (bashMarkers) {
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(BASH_MARKER)) blocks.push({ lang: 'bash', line: i + 1, code: m[1] });
    });
  }
  return blocks.sort((a, b) => a.line - b.line);
}

function hasShebang(content) {
  if (typeof content === 'string') return content.startsWith('#!');
  return content.length > 1 && content[0] === 0x23 && content[1] === 0x21;
}

function isNonEmpty(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === 'object' ? Object.keys(value).length > 0 : true;
}

// A manifest may point at its hooks / MCP definitions instead of inlining them.
// The path is relative to the plugin root, like everywhere else in a manifest.
function referencedReasons(kind, manifestPath, value, files) {
  if (typeof value === 'string') {
    const target = normalizePath(value);
    return [{ kind, path: files.has(target) ? target : manifestPath }];
  }
  return [{ kind, path: manifestPath }];
}

export function normalizePath(path) {
  const out = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

// files: Map<path, Buffer|string>
export function classifyGate(files) {
  const reasons = [];
  for (const path of [...files.keys()].sort()) {
    const name = baseName(path).toLowerCase();
    const content = files.get(path);
    if (MANIFEST.test(path)) {
      let manifest;
      try {
        manifest = JSON.parse(String(content));
      } catch {
        continue;
      }
      if (isNonEmpty(manifest?.hooks)) reasons.push(...referencedReasons('hook', path, manifest.hooks, files));
      if (isNonEmpty(manifest?.mcpServers)) reasons.push(...referencedReasons('mcp', path, manifest.mcpServers, files));
      continue;
    }
    if (name === 'hooks.json') {
      reasons.push({ kind: 'hook', path });
      continue;
    }
    if (name === '.mcp.json') {
      reasons.push({ kind: 'mcp', path });
      continue;
    }
    if (isScriptFile(path) || hasShebang(content)) {
      reasons.push({ kind: 'script', path });
      continue;
    }
    if (MARKDOWN.has(extname(name))) {
      const text = typeof content === 'string' ? content : decodeText(content);
      if (text === null) continue;
      const blocks = executableBlocks(text, { bashMarkers: path.startsWith('commands/') });
      if (blocks.length) reasons.push({ kind: 'inline-code', path, blocks: blocks.length, langs: [...new Set(blocks.map((b) => b.lang))] });
    }
  }
  // A file can be reached twice, by its name and through the manifest that points at it.
  const seen = new Set();
  return {
    decision: reasons.length ? 'review' : 'direct',
    reasons: reasons.filter((reason) => {
      const key = `${reason.kind}:${reason.path}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  };
}

// MCP servers that download and run code when the plugin is installed (npx, uvx, …):
// the scan cannot see that code, so the reviewer has to know about it.
export function runtimeFetchers(files) {
  const found = [];
  for (const path of files.keys()) {
    if (baseName(path) !== '.mcp.json' && !MANIFEST.test(path)) continue;
    let json;
    try {
      json = JSON.parse(String(files.get(path)));
    } catch {
      continue;
    }
    const servers = json.mcpServers;
    if (!servers || typeof servers !== 'object') continue;
    for (const [server, def] of Object.entries(servers)) {
      if (RUNTIME_FETCHER.test(String(def?.command ?? ''))) found.push({ file: path, server, command: def.command });
    }
  }
  return found;
}
