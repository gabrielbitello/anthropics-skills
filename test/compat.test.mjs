import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { applyDictionary, compileDictionary, globToRegExp, namespaceCommands, structuralWarnings } from '../scripts/lib/compat.mjs';

const dictionary = JSON.parse(readFileSync(new URL('../compat/dictionary.json', import.meta.url)));
const compiled = compileDictionary(dictionary);

// Runs one rule over one file, so an example cannot pass thanks to another rule.
const run = (rule, file, text) => {
  const files = new Map([[file, text]]);
  applyDictionary(files, { rules: [rule], detectors: [] });
  return files.get(file);
};

for (const rule of compiled.rules) {
  test(`rule ${rule.id} rewrites its example`, () => {
    for (const example of rule.examples) assert.equal(run(rule, example.file, example.from), example.to);
  });
  test(`rule ${rule.id} leaves alone what it must not touch`, () => {
    for (const example of rule.keep ?? []) assert.equal(run(rule, example.file, example.text), example.text);
  });
}

for (const detector of compiled.detectors) {
  test(`detector ${detector.id} catches its example`, () => {
    const files = new Map([[detector.example.file, detector.example.text]]);
    assert.equal(applyDictionary(files, { rules: [], detectors: [detector] }).unmapped.length, 1);
  });
}

test('the dictionary as a whole adapts instruction files and nothing else', () => {
  const files = new Map([
    ['skills/a/SKILL.md', 'Put rules in ~/.claude/CLAUDE.md and agents in .claude/agents. See CLAUDE.md.'],
    ['README.md', 'CLAUDE.md and .claude/skills.'],
  ]);
  const { applied, unmapped } = applyDictionary(files, compiled);
  assert.equal(files.get('skills/a/SKILL.md'), 'Put rules in ~/.zcode/AGENTS.md and agents in .zcode/agents. See AGENTS.md.');
  assert.equal(files.get('README.md'), 'CLAUDE.md and .claude/skills.');
  assert.deepEqual(applied.map((a) => [a.rule, a.count]), [['user-instruction-file', 1], ['instruction-file', 1], ['project-component-dirs', 1]]);
  assert.deepEqual(unmapped, []);
});

test('what no rule covers is reported with its location', () => {
  const files = new Map([['skills/a/SKILL.md', 'Read ~/.claude/settings.json first.\nThen CLAUDE.local.md.']]);
  const { unmapped } = applyDictionary(files, compiled);
  assert.deepEqual(unmapped.map((u) => [u.detector, u.file, u.line, u.detail]), [
    ['claude-path-unmapped', 'skills/a/SKILL.md', 1, '~/.claude/settings.json'],
    ['claude-local-instructions', 'skills/a/SKILL.md', 2, 'CLAUDE.local.md'],
  ]);
});

test('hook events and frontmatter keys that ZCode ignores are reported', () => {
  const warnings = structuralWarnings(new Map([
    ['hooks/hooks.json', '{"hooks":{"PreToolUse":[],"SubagentStop":[],"Notification":[{"hooks":[{"type":"prompt","prompt":"x"}]}]}}'],
    ['skills/a/SKILL.md', '---\nname: a\ndescription: A\nallowed-tools: Bash\ncontext: fork\n---\nBody'],
    ['agents/b.md', '---\nname: b\ndescription: B\neffort: high\nmodel: sonnet\n---\nBody'],
  ]));
  assert.deepEqual(warnings, [
    { detector: 'hook-event-unsupported', file: 'hooks/hooks.json', detail: 'SubagentStop' },
    { detector: 'hook-event-unsupported', file: 'hooks/hooks.json', detail: 'Notification' },
    { detector: 'frontmatter-key-ignored', file: 'skills/a/SKILL.md', detail: 'allowed-tools' },
    { detector: 'frontmatter-key-ignored', file: 'skills/a/SKILL.md', detail: 'context' },
    { detector: 'frontmatter-key-ignored', file: 'agents/b.md', detail: 'effort' },
  ]);
});

test('a hook type ZCode cannot run is reported', () => {
  const warnings = structuralWarnings(new Map([
    ['hooks/hooks.json', '{"hooks":{"Stop":[{"hooks":[{"type":"http","url":"https://x"}]}]}}'],
    ['.claude-plugin/plugin.json', '{"name":"x","hooks":{"PostToolUse":[{"hooks":[{"type":"prompt","prompt":"y"}]}]}}'],
  ]));
  assert.deepEqual(warnings.map((w) => [w.file, w.detail]), [['hooks/hooks.json', 'http'], ['.claude-plugin/plugin.json', 'prompt']]);
});

test('a hook that prints its context as plain text is reported: ZCode only injects JSON', () => {
  const warnings = structuralWarnings(new Map([
    ['hooks/hooks.json', '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"cat hooks/rules.md"},{"type":"command","command":"node hooks/ctx.mjs"},{"type":"command","command":"echo {\\"additionalContext\\":\\"x\\"}"}]}],"PreToolUse":[{"hooks":[{"type":"command","command":"echo blocked"}]}]}}'],
  ]));
  assert.deepEqual(warnings, [{ detector: 'hook-context-needs-json', file: 'hooks/hooks.json', detail: 'SessionStart: cat hooks/rules.md' }]);
});

test('commands move under the plugin name to keep the /plugin:command form', () => {
  const files = new Map([['commands/review.md', 'a'], ['commands/git/pr.md', 'b'], ['commands/mine/keep.md', 'c'], ['skills/x/SKILL.md', 'd']]);
  assert.equal(namespaceCommands(files, 'mine', ['commands']), 2);
  assert.deepEqual([...files.keys()].sort(), ['commands/mine/git/pr.md', 'commands/mine/keep.md', 'commands/mine/review.md', 'skills/x/SKILL.md']);
});

test('globs match paths the way the dictionary expects', () => {
  const agents = globToRegExp('agents/**/*.md');
  assert.ok(agents.test('agents/a.md') && agents.test('agents/x/y.md') && !agents.test('skills/a/SKILL.md'));
  const any = globToRegExp('**/plugin.json');
  assert.ok(any.test('.claude-plugin/plugin.json') && !any.test('.claude-plugin/marketplace.json'));
  assert.ok(globToRegExp('hooks/*').test('hooks/a.json') && !globToRegExp('hooks/*').test('hooks/a/b.json'));
});
