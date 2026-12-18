// Harvests plugins from the sources listed in sources.json.
//   node scripts/harvest.mjs [--dry-run] [--only owner/repo] [--no-discovery]
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { harvest, summarize } from './lib/harvest.mjs';
import { resolveToken } from './lib/github.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);

const report = await harvest({
  root,
  dryRun: args.includes('--dry-run'),
  only: value('--only'),
  discoverSources: !args.includes('--no-discovery'),
  token: resolveToken(),
});

const text = summarize(report);
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${text}\n\`\`\`\n`);
