import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyGate, executableBlocks, runtimeFetchers } from '../scripts/lib/gate.mjs';

const files = (obj) => new Map(Object.entries(obj));

test('a prose-only plugin goes direct', () => {
  const gate = classifyGate(files({
    'README.md': '# Readme',
    'skills/writing/SKILL.md': 'Write clearly.\n\n```json\n{"a": 1}\n```',
  }));
  assert.deepEqual(gate, { decision: 'direct', reasons: [] });
});

test('scripts, hooks and MCP definitions ask for a review', () => {
  const gate = classifyGate(files({
    '.claude-plugin/plugin.json': '{"name":"x","mcpServers":{"db":{"command":"node","args":["db.js"]}}}',
    'hooks/hooks.json': '{"hooks":{"Stop":[{"matcher":"*","hooks":[{"type":"command","command":"x.sh"}]}]}}',
    'scripts/setup': '#!/bin/sh\necho hi\n',
    'skills/a/SKILL.md': 'prose',
    'assets/logo.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]),
  }));
  assert.equal(gate.decision, 'review');
  assert.deepEqual(gate.reasons.map((r) => [r.kind, r.path]), [
    ['mcp', '.claude-plugin/plugin.json'],
    ['hook', 'hooks/hooks.json'],
    ['script', 'scripts/setup'],
  ]);
});

test('a manifest may point at the files that hold its hooks and servers', () => {
  const gate = classifyGate(files({
    '.zcode-plugin/plugin.json': '{"name":"x","hooks":"./config/hooks.json","mcpServers":"./config/servers.json"}',
    'config/hooks.json': '{}',
    'config/servers.json': '{}',
  }));
  assert.deepEqual(gate.reasons.map((r) => r.path), ['config/hooks.json', 'config/servers.json']);
});

test('a missing target is reported on the manifest itself', () => {
  assert.deepEqual(classifyGate(files({ '.zcode-plugin/plugin.json': '{"name":"x","hooks":"./nowhere.json"}' })).reasons,
    [{ kind: 'hook', path: '.zcode-plugin/plugin.json' }]);
});

test('executable fenced code and bash markers in markdown count as code', () => {
  const text = ['# Title', '```json', '{"a":1}', '```', '', '```python', 'print(1)', '```', '', '```! ls -la', '```', '', 'Run !`git status` now.'].join('\n');
  assert.deepEqual(executableBlocks(text, { bashMarkers: true }).map((b) => [b.lang, b.line, b.code]), [
    ['python', 6, 'print(1)'],
    ['bash', 10, ''],
    ['bash', 13, 'git status'],
  ]);
  assert.deepEqual(classifyGate(files({ 'commands/x.md': text })).reasons,
    [{ kind: 'inline-code', path: 'commands/x.md', blocks: 3, langs: ['python', 'bash'] }]);
});

test('runtimeFetchers lists the servers that pull code at install time', () => {
  const found = runtimeFetchers(files({
    '.mcp.json': JSON.stringify({
      mcpServers: {
        ctx: { command: 'npx', args: ['-y', 'ctx'] },
        local: { command: 'node', args: ['s.js'] },
        remote: { type: 'http', url: 'https://x' },
      },
    }),
  }));
  assert.deepEqual(found, [{ file: '.mcp.json', server: 'ctx', command: 'npx' }]);
});
