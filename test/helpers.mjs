// Fixtures shared by the tests: an in-memory GitHub and a throwaway aggregator root.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  };
}

export function makeRoot({ sources, skills = {}, dictionary } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'harvest-test-'));
  writeJson(join(root, 'sources.json'), sources);
  mkdirSync(join(root, 'compat'));
  writeFileSync(join(root, 'compat', 'dictionary.json'), dictionary ?? readFileSync(new URL('../compat/dictionary.json', import.meta.url)));
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(root, 'skills', name), { recursive: true });
    writeFileSync(join(root, 'skills', name, 'SKILL.md'), text);
  }
  return root;
}

export const cleanup = (t, root) => t.after(() => rmSync(root, { recursive: true, force: true }));

export const marketplace = (plugins) => JSON.stringify({ name: 'upstream', plugins });
export const manifest = (fields) => JSON.stringify(fields);
export const skill = (name, description, body = '') => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
export const NOW = () => '2026-12-18T12:00:00.000Z';
