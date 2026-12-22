// Fixtures shared by the tests: an in-memory GitHub and a throwaway aggregator root.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256, writeJson } from '../scripts/lib/util.mjs';

export const MIT = 'MIT License\n\nCopyright (c) 2026 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction.';

// An in-memory GitHub: repos maps "owner/repo" to { path: content }.
export function fakeWorld(repos) {
  return {
    resolveCommit: async (repo) => sha256(repo).slice(0, 40),
    getTree: async (repo) => Object.entries(repos[repo] ?? {}).map(([path, content]) => ({
      path, type: 'blob', mode: '100644', size: Buffer.byteLength(content), sha: sha256(content),
    })),
    download: async (repo, commit, path) => {
      const content = repos[repo]?.[path];
      if (content === undefined) throw new Error(`404 ${repo}/${path}`);
      return Buffer.from(content);
    },
    searchRepositories: async () => [],
    searchCode: async () => [],
    stars: async () => 0,
  };
}

export function makeRoot({ sources, skills = {}, dictionary } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harvest-test-'));
  writeJson(join(root, 'sources.json'), sources);
  mkdirSync(join(root, 'compat'));
  writeFileSync(join(root, 'compat', 'dictionary.json'), dictionary ?? readFileSync(new URL('../compat/dictionary.json', import.meta.url)));
  mkdirSync(join(root, 'gate'));
  writeFileSync(join(root, 'gate', 'patterns.json'), readFileSync(new URL('../gate/patterns.json', import.meta.url)));
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(root, 'skills', name), { recursive: true });
    writeFileSync(join(root, 'skills', name, 'SKILL.md'), text);
  }
  return root;
}

export const cleanup = (t, root) => t.after(() => rmSync(root, { recursive: true, force: true }));

// A stand-in for gh on PATH. It logs every call, answers from `responses` (the start of the
// command line, such as "pr view", to what it prints; an API read by a part of its path, such
// as "issues/7/comments") and with "[]" otherwise, and keeps the body of an --input call in
// last-input.json. Returns the calls logged so far.
export function fakeGh(t, responses = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses));
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_GH_DIR;
const responses = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'));
fs.appendFileSync(dir + '/calls', (process.env.GH_PROMPT_DISABLED ? 'promptless ' : '') + (process.env.GH_REPO ?? 'no-repo') + ' | ' + args.join(' ') + '\\n');
if (args[0] === 'api') {
  if (args[1] === '-X') {
    const at = args.indexOf('--input');
    if (at >= 0) fs.copyFileSync(args[at + 1], dir + '/last-input.json');
    process.exit(0);
  }
  const key = Object.keys(responses).find((k) => args.join(' ').includes(k));
  process.stdout.write(key ? responses[key] : '[]');
  process.exit(0);
}
const key = args.slice(0, 2).join(' ');
if (key in responses) process.stdout.write(responses[key]);
else if (['pr edit', 'pr create', 'pr merge', 'label create', 'pr view', 'workflow run'].includes(key)) process.exit(0);
else { process.stderr.write('unexpected: ' + args.join(' ') + '\\n'); process.exit(1); }
`);
  chmodSync(join(dir, 'gh'), 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const had = { PATH: process.env.PATH, FAKE_GH_DIR: process.env.FAKE_GH_DIR };
  Object.assign(process.env, { PATH: `${dir}:${had.PATH}`, FAKE_GH_DIR: dir });
  t.after(() => Object.assign(process.env, had));
  const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean) : []);
  return { calls, lastInput: () => JSON.parse(readFileSync(join(dir, 'last-input.json'), 'utf8')), set: (key, value) => { responses[key] = value; writeFileSync(join(dir, 'responses.json'), JSON.stringify(responses)); } };
}

// A throwaway git repository with a bare "origin": a main branch to diff against, and the
// head of a fake pull request under refs/pull/<pr>/head.
export function gitWorld(t, files, pr = 7) {
  const dir = mkdtempSync(join(tmpdir(), 'git-world-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin.git');
  const clone = join(dir, 'clone');
  const run = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['init', '-q', '--initial-branch=main', clone]);
  run(clone, 'remote', 'add', 'origin', origin);
  writeFileSync(join(clone, 'README.md'), '# Base\n');
  run(clone, 'add', 'README.md');
  run(clone, 'commit', '-q', '-m', 'base');
  run(clone, 'push', '-q', '-u', 'origin', 'main');
  mkdirSync(join(clone, '.harvest'), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), content);
  }
  run(clone, 'add', '-A');
  run(clone, 'commit', '-q', '-m', 'pull request', '--allow-empty');
  run(clone, 'push', '-q', 'origin', `HEAD:refs/pull/${pr}/head`);
  return { clone, head: run(clone, 'rev-parse', 'HEAD') };
}

export const marketplace = (plugins) => JSON.stringify({ name: 'upstream', plugins });
export const manifest = (fields) => JSON.stringify(fields);
export const skill = (name, description, body = '') => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
export const NOW = () => '2026-12-18T12:00:00.000Z';
