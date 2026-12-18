// Thin wrappers over the gh CLI for the harvest workflows. Text that comes from
// upstream repositories or from the model (titles, bodies, verdicts) only ever travels
// through files; it never reaches a command line.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRepo } from './github.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

export const LABELS = {
  pending: 'needs-security-review',
  approved: 'security-approved',
  rejected: 'security-rejected',
  error: 'security-review-error',
  harvest: 'harvest',
};
const LABEL_COLORS = {
  [LABELS.pending]: 'fbca04',
  [LABELS.approved]: '0e8a16',
  [LABELS.rejected]: 'd73a4a',
  [LABELS.error]: 'c18401',
  [LABELS.harvest]: 'c5def5',
};
const MARKER = '<!-- glm-security-review -->';

// gh resolves a clone of a fork to its parent repository (anthropics/skills here), in a
// fresh CI checkout as much as by hand. Every call is therefore bound to the repository
// `origin` pushes to, which is also where the gate branches live.
let repository;
export function checkoutRepository() {
  if (repository === undefined) {
    const url = execFileSync('git', ['-C', root, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    repository = parseRepo(url);
    if (!repository) throw new Error('the origin remote is not a GitHub repository: gh would not know where to open the pull requests');
  }
  return repository;
}

export function gh(args, { input } = {}) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_REPO: checkoutRepository() },
    ...(input ? { input: JSON.stringify(input) } : {}),
  }).trim();
}

export function checkPr(pr) {
  if (!/^\d+$/.test(String(pr))) throw new Error(`Not a pull request number: ${pr}`);
  return String(pr);
}

// Idempotent; fails quietly where the token cannot manage labels (fork pull requests).
export function ensureLabels(labels = Object.values(LABELS)) {
  for (const label of labels) {
    try {
      gh(['label', 'create', label, '--color', LABEL_COLORS[label], '--force']);
    } catch (err) {
      console.warn(`label "${label}" not created: ${err.stderr?.toString().trim().split('\n')[0] ?? err.message}`);
    }
  }
}

export function prLabels(pr) {
  return JSON.parse(gh(['pr', 'view', checkPr(pr), '--json', 'labels', '--jq', '[.labels[].name]']));
}

export function setLabels(pr, { add = [], remove = [] }) {
  const present = new Set(prLabels(pr));
  const args = ['pr', 'edit', checkPr(pr)];
  for (const label of add) if (!present.has(label)) args.push('--add-label', label);
  for (const label of remove) if (present.has(label)) args.push('--remove-label', label);
  if (args.length > 4) gh(args);
}

// One review comment per PR, replaced on every new scan. The repository comes from
// checkoutRepository(): `gh repo view` ignores GH_REPO.
export function upsertComment(pr, body) {
  const repo = checkoutRepository();
  const comments = JSON.parse(gh(['api', `repos/${repo}/issues/${checkPr(pr)}/comments?per_page=100`, '--jq', '[.[] | {id, body}]']));
  const existing = comments.find((comment) => comment.body.startsWith(MARKER));
  const dir = mkdtempSync(join(tmpdir(), 'review-comment-'));
  const file = join(dir, 'comment.json');
  writeFileSync(file, JSON.stringify({ body: `${MARKER}\n${body}` }));
  try {
    return existing
      ? gh(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${existing.id}`, '--input', file])
      : gh(['api', '-X', 'POST', `repos/${repo}/issues/${checkPr(pr)}/comments`, '--input', file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Pull requests opened with the workflow token get no CI run of their own (GitHub does
// not trigger workflows for that token), so for those pass skipChecks after having run
// the tests in the same job.
export function mergeIfApproved(pr, { autoMerge, skipChecks = false } = {}) {
  if (!autoMerge) return 'auto-merge is off';
  if (!prLabels(pr).includes(LABELS.approved)) return 'not approved';
  if (!skipChecks) gh(['pr', 'checks', checkPr(pr), '--watch', '--interval', '15']);
  gh(['pr', 'merge', checkPr(pr), '--squash', '--delete-branch']);
  return 'merged';
}
