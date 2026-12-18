// Decides whether a plugin ships code that will run on the user's machine, or text that
// tries to make the agent run something.
//   'direct' → nothing executable and nothing suspicious; may land on main without a review.
//   'review' → executable code, a binary, or a regex hit; must go through a pull request.
import { extname } from 'node:path';
import { globToRegExp } from './compat.mjs';
import { baseName, decodeText } from './util.mjs';

const SCRIPT_EXTENSIONS = new Set([
  // shell, and the Windows Script Host formats that launch programs of their own
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.psm1', '.bat', '.cmd', '.wsf', '.vbs', '.vbe', '.jse', '.hta',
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
  'swift', 'c', 'cpp', 'c++', 'csharp', 'c#', 'cs', 'scala', 'dart', 'sql', 'dockerfile', 'makefile', 'awk',
]);
const MARKDOWN = new Set(['.md', '.mdx']);
const MANIFEST = /(^|\/)\.(zcode|claude|codex)-plugin\/plugin\.json$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`~]*)/;
const BASH_MARKER = /!`([^`\n]+)`/g;
const RUNTIME_FETCHER = /^(npx|uvx|pipx|bunx|pnpm|yarn|docker|deno)\b/;
// Executables, native libraries, bytecode and installers, whatever their content looks like.
const BINARY_EXTENSION = /\.(exe|com|dll|sys|scr|cpl|msi|msix|pif|run|so(\.\d+)*|dylib|o|obj|a|out|bin|elf|ko|node|wasm|appimage|kext|bundle|class|dex|jar|war|xpi|crx|deb|rpm|apk|ipa|dmg|pkg|whl|pyc|pyo|pyd)$/i;
// Executable formats, by their leading bytes. The signatures are looked for anywhere in the
// file, so an executable appended to another file is caught too.
const MAGIC = [
  ['ELF', [0x7f, 0x45, 0x4c, 0x46]],
  ['Mach-O', [0xfe, 0xed, 0xfa, 0xce]],
  ['Mach-O', [0xfe, 0xed, 0xfa, 0xcf]],
  ['Mach-O', [0xce, 0xfa, 0xed, 0xfe]],
  ['Mach-O', [0xcf, 0xfa, 0xed, 0xfe]],
  ['Mach-O universal / Java class', [0xca, 0xfe, 0xba, 0xbe]],
  ['WebAssembly', [0x00, 0x61, 0x73, 0x6d]],
];
const LICENSE_NAME = /^(LICENSE|LICENCE|COPYING)(\.[A-Za-z0-9]+)?$/i;
const HITS_SHOWN = 5;
// A long line is read in windows of LINE_WINDOW characters that overlap by OVERLAP, so that
// no pattern has a place where it cannot look. No pattern spans more than OVERLAP characters.
const LINE_WINDOW = 2000;
const OVERLAP = 200;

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

// The format of an executable file, or null. "extension" means the name says executable and
// the bytes do not: still nothing a plugin should ship unreviewed.
export function binaryFormat(content, path = '') {
  if (typeof content === 'string') return BINARY_EXTENSION.test(path) ? 'extension' : null;
  // MZ is two bytes: it only counts at the start, and only in a file that is not text.
  if (content[0] === 0x4d && content[1] === 0x5a && decodeText(content) === null) return 'PE';
  for (const [format, magic] of MAGIC) {
    if (content.includes(Buffer.from(magic))) return format;
  }
  return BINARY_EXTENSION.test(path) ? 'extension' : null;
}

// Prepares a line for the pattern detectors: lower case, Latin letters without their
// diacritics, Arabic without its marks and with one alef. Other scripts stay as written:
// their accents are letters of their own (Cyrillic й, Japanese プ), not diacritics.
export function foldLine(line) {
  return line.toLowerCase()
    .replace(/[\u00c0-\u02af\u1e00-\u1eff\u0300-\u036f]+/gu, (run) => run.normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
    .replace(/[\u064b-\u0652\u0670\u0640]/g, '')
    .replace(/[’‘]/g, "'")
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه');
}

export function compilePatterns(detectors) {
  return detectors.map((d) => ({ ...d, find: new RegExp(d.find, 'u'), files: [].concat(d.files ?? '**/*').map(globToRegExp) }));
}

// Where the detectors fire in the text of a plugin: Map<path, [{ id, kind, line, detail }]>.
// At most HITS_SHOWN hits per file and detector; the first hit of a line is the one reported.
export function patternHits(files, detectors) {
  const hits = new Map();
  for (const [path, content] of files) {
    const text = typeof content === 'string' ? content : decodeText(content);
    if (text === null || LICENSE_NAME.test(baseName(path))) continue;
    const lines = text.replace(/^\ufeff/, '').split(/\r?\n/);
    const active = detectors.filter((d) => d.files.some((re) => re.test(path)));
    const read = active.some((d) => d.fold !== false) ? lines.map(foldLine) : lines;
    for (const detector of active) {
      const found = [];
      for (const [i, line] of lines.entries()) {
        const whole = detector.fold === false ? line : read[i];
        for (let start = 0; start < whole.length; start += LINE_WINDOW - OVERLAP) {
          const m = detector.find.exec(whole.slice(start, start + LINE_WINDOW));
          if (m) found.push({ id: detector.id, kind: detector.kind, line: i + 1, detail: m[0].slice(0, 120) });
          if (m || start + LINE_WINDOW >= whole.length) break;
        }
        if (found.length >= HITS_SHOWN) break;
      }
      if (found.length) hits.set(path, [...(hits.get(path) ?? []), ...found]);
    }
  }
  return hits;
}

// files: Map<path, Buffer|string>. `detectors` are compiled patterns (gate/patterns.json);
// without them only the structural checks run.
export function classifyGate(files, detectors = []) {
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
    const binary = binaryFormat(content, path);
    if (binary) {
      reasons.push({ kind: 'binary', path, format: binary });
      continue;
    }
    if (isScriptFile(path) || hasShebang(content)) {
      reasons.push({ kind: 'script', path });
      continue;
    }
    if (MARKDOWN.has(extname(name))) {
      const blocks = executableBlocks(String(content), { bashMarkers: path.startsWith('commands/') });
      if (blocks.length) reasons.push({ kind: 'inline-code', path, blocks: blocks.length, langs: [...new Set(blocks.map((b) => b.lang))] });
    }
  }
  // One reason per file and kind, with the hits that justify it, in path order.
  const hits = [...patternHits(files, detectors)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [path, list] of hits) {
    for (const kind of new Set(list.map((h) => h.kind))) {
      const ofKind = list.filter((h) => h.kind === kind);
      reasons.push({ kind, path, hits: ofKind.slice(0, HITS_SHOWN).map(({ id, line, detail }) => ({ id, line, detail })), total: ofKind.length });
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
