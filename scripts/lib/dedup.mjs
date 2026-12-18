// Keeps the aggregator free of the same plugin appearing twice under different names,
// and of two different plugins silently sharing one name.
import { sha256 } from './util.mjs';

// Tokens that only say "this is a plugin", not what the plugin does.
const NOISE = new Set(['claude', 'claude-code', 'zcode', 'agent', 'agents', 'skill', 'skills', 'plugin', 'plugins']);
const STOP = new Set('the a an and or for to of in on with your this that from when use using how into by as is are be it its can will you we not'.split(' '));
// A token shared by more items than this does not narrow the search down.
const RARE_MAX = 20;
// Likeness a pair must show in its content before it is worth a closer look. Names alone
// do not count: siblings from the same source often share a prefix and nothing else.
const PREFILTER = { description: 0.5, body: 0.3 };

export function normalizeName(name) {
  const parts = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    // "claude-code" is one word of noise, not two: "code-review" must survive.
    .replace(/^(claude|zcode)-code-/, '')
    .split('-').filter(Boolean);
  while (parts.length > 1 && NOISE.has(parts[0])) parts.shift();
  while (parts.length > 1 && NOISE.has(parts.at(-1))) parts.pop();
  return parts.join('-');
}

const MIN_DUPLICATE_CHARS = 200;

// Two plugins with the same contentKey ship exactly the same instructions. Only the
// body counts: a copy published under another name keeps the text and changes the
// frontmatter. Short texts are not distinctive enough to prove a duplicate (null).
export function contentKey(files) {
  const hashes = new Set();
  let chars = 0;
  for (const [path, content] of files) {
    if (!/\.(md|mdx)$/i.test(path)) continue;
    const body = String(content).replace(/^---\r?\n[\s\S]*?\r?\n---/, '').replace(/\r\n/g, '\n').trim();
    chars += body.length;
    hashes.add(sha256(body));
  }
  return chars < MIN_DUPLICATE_CHARS ? null : sha256([...hashes].sort().join('\n'));
}

function tokens(text) {
  return (String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 2 && !STOP.has(t));
}

function bigrams(text) {
  const s = String(text).replace(/-/g, '');
  return new Set(Array.from({ length: Math.max(s.length - 1, 1) }, (_, i) => s.slice(i, i + 2)));
}

function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return (2 * shared) / (a.size + b.size);
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const x of a) if (b.has(x)) shared++;
  return shared / (a.size + b.size - shared);
}

function shingles(list, n = 3) {
  if (list.length < n) return new Set(list);
  return new Set(list.slice(0, -n + 1).map((_, i) => list.slice(i, i + n).join(' ')));
}

// Three views of how alike two plugins are, all between 0 and 1.
export function similarity(a, b) {
  return {
    name: dice(bigrams(a.normalizedName), bigrams(b.normalizedName)),
    description: jaccard(new Set(tokens(a.description)), new Set(tokens(b.description))),
    body: jaccard(shingles(tokens(a.body)), shingles(tokens(b.body))),
  };
}

/**
 * The gray zone of the dedup: names and content did not match exactly, but the two
 * plugins look alike. Decides whether they are "the same thing".
 *
 * `sim` holds the likenesses already computed (0..1):
 *   name        Dice coefficient over the bigrams of the normalized name
 *   description Jaccard over the tokens of the description
 *   body        Jaccard over 3-word shingles of the instruction text
 *
 * Returns:
 *   'same'       the candidate is dropped as a duplicate of `existing`
 *   'different'  both stay
 *   'undecided'  the candidate is held and listed in the report for a manual decision
 */
export function isSameThing(candidate, existing, sim) {
  // TODO(you): implement the policy. While this returns 'undecided', every candidate in
  // the gray zone is held and reported (see test/dedup.test.mjs for the expected cases).
  return 'undecided';
}

export function createIndex() {
  return { byName: new Map(), byContent: new Map(), byToken: new Map(), items: new Map() };
}

function indexTokens(item) {
  return [...new Set([...item.normalizedName.split('-'), ...tokens(item.description)])];
}

export function addToIndex(index, item) {
  index.items.set(item.id, item);
  index.byName.set(item.normalizedName, item);
  if (item.contentKey) index.byContent.set(item.contentKey, item.id);
  for (const t of indexTokens(item)) {
    if (!index.byToken.has(t)) index.byToken.set(t, new Set());
    index.byToken.get(t).add(item.id);
  }
}

// Existing items that plausibly are "the same thing": they share at least two rare
// tokens with the candidate and pass a cheap likeness pre-filter.
export function nearItems(index, candidate) {
  const shared = new Map();
  for (const t of new Set(indexTokens(candidate))) {
    const ids = index.byToken.get(t);
    if (!ids || ids.size > RARE_MAX) continue;
    for (const id of ids) {
      if (id !== candidate.id) shared.set(id, (shared.get(id) ?? 0) + 1);
    }
  }
  const near = [];
  for (const [id, count] of shared) {
    if (count < 2) continue;
    const item = index.items.get(id);
    const sim = similarity(candidate, item);
    if (sim.description >= PREFILTER.description || sim.body >= PREFILTER.body) near.push({ item, sim });
  }
  const score = (x) => x.sim.name + x.sim.description + x.sim.body;
  return near.sort((x, y) => score(y) - score(x)).slice(0, 5);
}

// Keeps a conflicting name valid and no longer than ZCode allows.
export function prefixedName(sourceId, name) {
  const prefix = `${sourceId}--`;
  return `${prefix}${name}`.slice(0, 128);
}

/**
 * Decides what to do with a candidate. `sameThing` is injectable for the tests.
 * Result: { action: 'skip' | 'hold' | 'insert', reason, of?, name, conflict? }
 */
export function decide(index, candidate, sameThing = isSameThing) {
  const twin = index.byContent.get(candidate.contentKey);
  if (twin && twin !== candidate.id) return { action: 'skip', reason: 'duplicate-content', of: twin };

  let name = candidate.name;
  // Same name, different content: never overwrite, never merge — keep both under distinct names.
  const namesake = index.byName.get(candidate.normalizedName);
  if (namesake && namesake.id !== candidate.id) {
    return { action: 'insert', name: prefixedName(candidate.sourceId, candidate.name), conflict: namesake.id };
  }

  for (const { item, sim } of nearItems(index, candidate)) {
    const verdict = sameThing(candidate, item, sim);
    if (verdict === 'same') return { action: 'skip', reason: 'duplicate-content', of: item.id, sim };
    if (verdict === 'undecided') return { action: 'hold', reason: 'undecided', of: item.id, sim };
  }
  return { action: 'insert', name };
}
