// Read-only client for the GitHub REST API and raw file downloads. Nothing here ever
// executes content from a repository: it only lists trees and downloads bytes.
import { execFileSync } from 'node:child_process';

const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const MAX_WAIT_MS = 10 * 60_000;
let token = '';

export function setToken(value) {
  token = value ?? '';
}

// GITHUB_TOKEN in Actions, GH_TOKEN from the environment, or the gh CLI login.
export function resolveToken() {
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function request(url, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'anthropics-skills-harvester', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      lastError = err;
      if (attempt === attempts) throw err;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    const retryable = res.status === 429 || res.status >= 500 || res.headers.get('x-ratelimit-remaining') === '0';
    lastError = new Error(`GitHub ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
    if (!retryable || attempt === attempts) throw lastError;
    const waitMs = res.headers.get('x-ratelimit-remaining') === '0'
      ? Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now() + 1000
      : 1000 * 2 ** attempt;
    if (waitMs > MAX_WAIT_MS) throw new Error(`${lastError.message} (rate limit resets in ${Math.round(waitMs / 60_000)} min)`);
    await sleep(waitMs);
  }
  throw lastError;
}

export async function github(path) {
  return (await request(`${API}${path}`)).json();
}

export async function download(repo, commit, path) {
  const url = `${RAW}/${repo}/${commit}/${path.split('/').map(encodeURIComponent).join('/')}`;
  return Buffer.from(await (await request(url)).arrayBuffer());
}

// Runs fn over the items with at most `limit` calls in flight, keeping the order.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

// Normalizes and validates "owner/repo" input coming from sources.json or a marketplace manifest.
export function parseRepo(value) {
  const m = String(value ?? '').trim().match(/^(?:https?:\/\/github\.com\/|git@github\.com:)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/);
  return m && REPO_RE.test(m[1]) ? m[1] : null;
}

export function repoSlug(repo) {
  return repo.replace('/', '-').toLowerCase();
}
