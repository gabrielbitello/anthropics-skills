import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCatalog, generateMarketplace } from '../scripts/generate-marketplace.mjs';
import { writeJson } from '../scripts/lib/util.mjs';
import { cleanup, makeRoot, skill } from './helpers.mjs';

test("the catalog lists this repo's skills next to the harvested plugins", (t) => {
  const root = makeRoot({
    sources: { sources: [] },
    skills: {
      docx: skill('docx', 'Word documents'),
      'algorithmic-art': skill('algorithmic-art', 'Generative art with p5.js'),
    },
  });
  cleanup(t, root);
  mkdirSync(join(root, 'plugins/acme-mkt/writer'), { recursive: true });
  writeJson(join(root, 'catalog/acme-mkt/writer.json'), {
    id: 'acme-mkt/writer', name: 'writer', version: '1.2.0', description: 'How to write documentation', category: 'productivity',
    homepage: 'https://github.com/acme/mkt', author: { name: 'acme', url: 'https://github.com/acme' }, source: { repo: 'acme/mkt' },
  });
  // An entry whose plugin never landed (its PR is still open) is not advertised.
  writeJson(join(root, 'catalog/acme-mkt/runner.json'), { id: 'acme-mkt/runner', name: 'runner', version: '2.0.0', category: 'developer-tools' });
  // A plugin ZCode knows by name gets its icon there; an icon of our own would hide it.
  mkdirSync(join(root, 'plugins/anthropics-claude-plugins-official/hookify'), { recursive: true });
  writeJson(join(root, 'catalog/anthropics-claude-plugins-official/hookify.json'), {
    id: 'anthropics-claude-plugins-official/hookify', name: 'hookify', version: '0.1.1', description: 'Rules that warn', category: 'productivity',
    author: { name: 'anthropics', url: 'https://github.com/anthropics' }, source: { repo: 'anthropics/claude-plugins-official' },
  });

  const catalog = generateMarketplace(root);
  assert.deepEqual(catalog.plugins, [
    { name: 'algorithmic-art', source: './skills/algorithmic-art', version: '0.1.0', description: 'Generative art with p5.js', category: 'other' },
    { name: 'docx', source: './skills/docx', version: '0.1.0', description: 'Word documents', category: 'productivity' },
    {
      name: 'writer', source: './plugins/acme-mkt/writer', version: '1.2.0', description: 'How to write documentation', category: 'productivity',
      homepage: 'https://github.com/acme/mkt', author: { name: 'acme', url: 'https://github.com/acme' }, icon: 'https://github.com/acme.png',
    },
    {
      name: 'hookify', source: './plugins/anthropics-claude-plugins-official/hookify', version: '0.1.1', description: 'Rules that warn', category: 'productivity',
      homepage: undefined, author: { name: 'anthropics', url: 'https://github.com/anthropics' },
    },
  ]);
  assert.equal(catalog.name, 'anthropics-skills');
  assert.equal(JSON.parse(readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8')).plugins.length, 4);
});

test('a catalog entry without its plugin directory is not listed', (t) => {
  const root = makeRoot({ sources: { sources: [] } });
  cleanup(t, root);
  writeJson(join(root, 'catalog/acme-mkt/ghost.json'), { name: 'ghost', version: '1.0.0', category: 'other' });
  assert.deepEqual(buildCatalog(root).plugins, []);
});

test('a duplicate name fails the build instead of producing a broken marketplace', (t) => {
  const root = makeRoot({ sources: { sources: [] }, skills: { docx: skill('docx', 'Word documents') } });
  cleanup(t, root);
  mkdirSync(join(root, 'plugins/acme-mkt/docx'), { recursive: true });
  writeJson(join(root, 'catalog/acme-mkt/docx.json'), { name: 'docx', version: '1.0.0', category: 'other' });
  assert.throws(() => buildCatalog(root), /Duplicate plugin name: docx/);
});
