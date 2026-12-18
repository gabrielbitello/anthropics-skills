// Applies the regex dictionary (compat/dictionary.json) that rewrites Claude Code
// specifics into their ZCode equivalents, and reports whatever still looks Claude Code-specific.
import { baseName, parseFrontmatter } from './util.mjs';

const SPECIAL = /[.*+?^${}()|[\]\\]/;
// Hook events and handler types the ZCode runtime implements.
const HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'Stop']);
const HOOK_TYPES = new Set(['command', 'process']);
// Events whose output can add context, and a hook that prints it as plain text: ZCode only
// injects what a hook prints when it is JSON (additionalContext); anything else is dropped.
const CONTEXT_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'Stop']);
const PRINTS = /\b(echo|cat|printf|print|puts|write-output)\b/i;
const JSON_OUTPUT = /additionalContext|additional_context|systemMessage|hookSpecificOutput/;
// Frontmatter keys ZCode acts on; the others are silently ignored.
const SKILL_KEYS = new Set(['name', 'description', 'when_to_use', 'license', 'metadata']);
const AGENT_KEYS = new Set(['name', 'description', 'model', 'thoughtLevel', 'color', 'permissionMode', 'maxTurns', 'memory', 'tools', 'disallowedTools', 'skills', 'background', 'injectAgentsMd', 'mcpServers']);
const MANIFEST = /(^|\/)\.(zcode|claude|codex)-plugin\/plugin\.json$/;

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:[^/]+/)*';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += SPECIAL.test(c) ? `\\${c}` : c;
    }
  }
  return new RegExp(`^${re}$`);
}

const globs = (patterns) => (patterns === undefined ? [globToRegExp('**/*')] : [].concat(patterns).map(globToRegExp));
const hits = (list, path) => list.some((re) => re.test(path));

export function compileDictionary(dictionary) {
  return {
    rules: dictionary.rules.map((rule) => ({
      ...rule,
      find: new RegExp(rule.find, `g${rule.flags ?? ''}`),
      files: globs(rule.files),
    })),
    detectors: (dictionary.detectors ?? []).map((d) => ({
      ...d,
      find: new RegExp(d.find, `g${d.flags ?? ''}`),
      files: globs(d.files),
      skipFiles: [].concat(d.skipFiles ?? []).map(globToRegExp),
    })),
  };
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

// Differences a regex cannot see: JSON event names and frontmatter keys ZCode ignores.
export function structuralWarnings(files) {
  const warnings = [];
  const hooksOf = (hooks) => hooks?.hooks ?? hooks;
  for (const [path, content] of files) {
    const name = baseName(path);
    const text = typeof content === 'string' ? content : String(content);
    if (name === 'SKILL.md' || /^agents\/.*\.md$/.test(path)) {
      const frontmatter = parseFrontmatter(text);
      const allowed = name === 'SKILL.md' ? SKILL_KEYS : AGENT_KEYS;
      for (const key of Object.keys(frontmatter)) {
        if (!allowed.has(key)) warnings.push({ detector: 'frontmatter-key-ignored', file: path, detail: key });
      }
      if (name === 'SKILL.md' && (frontmatter.description ?? '').length > 1024) {
        warnings.push({ detector: 'skill-description-truncated', file: path, detail: `${frontmatter.description.length} chars, limit is 1024` });
      }
    }
    if (name === 'hooks.json' || MANIFEST.test(path)) {
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        continue;
      }
      // hooks.json wraps the events in a "hooks" key; a manifest may inline the bare map.
      const events = name === 'hooks.json' ? hooksOf(json) : typeof json.hooks === 'object' && json.hooks ? json.hooks : null;
      for (const [event, groups] of Object.entries(events ?? {})) {
        if (!HOOK_EVENTS.has(event)) {
          warnings.push({ detector: 'hook-event-unsupported', file: path, detail: event });
          continue;
        }
        for (const group of [].concat(groups ?? [])) {
          for (const handler of [].concat(group?.hooks ?? group ?? [])) {
            if (handler?.type && !HOOK_TYPES.has(handler.type)) warnings.push({ detector: 'hook-type-unsupported', file: path, detail: handler.type });
            const command = String(handler?.command ?? '');
            if (CONTEXT_EVENTS.has(event) && (!handler?.type || handler.type === 'command') && PRINTS.test(command) && !JSON_OUTPUT.test(command)) {
              warnings.push({ detector: 'hook-context-needs-json', file: path, detail: `${event}: ${command.slice(0, 80)}` });
            }
          }
        }
      }
    }
  }
  return warnings;
}

// ZCode does not prefix plugin commands with the plugin name: commands/x.md is invoked
// as /x and collides across plugins. Moving the files under <root>/<plugin>/ restores the
// Claude Code form /<plugin>:x. Returns how many files moved.
export function namespaceCommands(files, pluginName, roots) {
  let moved = 0;
  for (const root of roots) {
    const prefix = `${root}/`;
    const nested = `${prefix}${pluginName}/`;
    const relocations = [...files].filter(([path]) => path.startsWith(prefix) && !path.startsWith(nested));
    for (const [path, content] of relocations) {
      files.delete(path);
      files.set(`${nested}${path.slice(prefix.length)}`, content);
      moved++;
    }
  }
  return moved;
}

// Rewrites textFiles (Map<path, text>) in place. Returns the rules that fired and the
// Claude Code-specific patterns no rule covers.
export function applyDictionary(textFiles, compiled) {
  const applied = [];
  const unmapped = [];
  for (const [path, original] of textFiles) {
    let text = original;
    for (const rule of compiled.rules) {
      if (!hits(rule.files, path)) continue;
      const count = (text.match(rule.find) ?? []).length;
      if (!count) continue;
      text = text.replace(rule.find, rule.replace);
      applied.push({ rule: rule.id, file: path, count });
    }
    for (const detector of compiled.detectors) {
      if (!hits(detector.files, path) || detector.skipFiles.some((re) => re.test(path))) continue;
      for (const m of text.matchAll(detector.find)) {
        unmapped.push({ detector: detector.id, file: path, line: lineOf(text, m.index), detail: m[0] });
      }
    }
    textFiles.set(path, text);
  }
  return { applied, unmapped };
}
