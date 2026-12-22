// Batch review: one reviewer reads several small materials, or one part of a large one, from a
// single file and gives one answer. A file holds, for each pull request, what its manifest says
// and every item whole — only lines too long for a reader are wrapped — so the reading is the
// same as if each file had been opened on its own. What goes away is the cost of the calls, each
// of which carries the whole context again.
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BATCH = 10;
const BATCH_CHARS = 60_000; // about eighteen thousand tokens: two reads
const SMALL = 25_000; // what may share its file with other pull requests
const PART_CHARS = 150_000; // what one reviewer reads to the end
const LINE_BYTES = 1500; // a reader drops the tail of a longer line
const MARK = ' \u23ce'; // the line goes on below
const PROSE = new Set(['inline-code', 'binary-build']);
const bar = '='.repeat(78);

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const chars = (items) => items.reduce((n, i) => n + i.chars, 0);
const reasonsText = (gate) => (gate.reasons ?? []).map((r) => `${r.kind} in ${r.path}${r.blocks ? ` (${r.blocks} ${r.blocks === 1 ? 'block' : 'blocks'}${r.langs ? `: ${r.langs.join(',')}` : ''})` : ''}`).join(' | ');

// A reviewer of its own: a script, a hook, a server, a binary or a text a detector did not like.
// Prose with fenced examples does not need one.
const readAlone = (manifest) => manifest.plugins.some((p) => p.components.hooks || p.components.mcp || p.gate.runtimeFetchers?.length || p.gate.reasons.some((r) => !PROSE.has(r.kind)))
  || manifest.items.some((i) => i.lang.startsWith('binary file'));

// Which pull requests share a reviewer and which get their own. `rows` is what review.mjs list
// returns; a material too long for one reader is cut into parts, kept in parts.json beside it.
export function plan(rows, { reviews }) {
  const small = [];
  const own = [];
  const other = [];
  for (const row of rows.filter((r) => ['to review', 'material prepared'].includes(r.state))) {
    const dir = join(reviews, String(row.number));
    if (!existsSync(join(dir, 'manifest.json'))) { other.push({ pr: row.number, state: 'no material yet' }); continue; }
    const manifest = readJson(join(dir, 'manifest.json'));
    const plugins = manifest.plugins ?? [];
    const entry = { pr: row.number, id: plugins[0]?.id ?? row.title, chars: chars(manifest.items) };
    if (readAlone(manifest) || entry.chars > SMALL) {
      if (entry.chars > PART_CHARS) {
        const parts = [[]];
        let size = 0;
        for (const item of manifest.items) {
          if (size + item.chars > PART_CHARS && parts.at(-1).length) {
            parts.push([]);
            size = 0;
          }
          parts.at(-1).push(item.file);
          size += item.chars;
        }
        entry.parts = parts.length;
        writeFileSync(join(dir, 'parts.json'), JSON.stringify(parts, null, 1) + '\n');
      }
      own.push(entry);
    } else small.push(entry);
  }
  // Same source together: a batch reads alike.
  small.sort((a, b) => a.id.localeCompare(b.id));
  const batches = [[]];
  let size = 0;
  for (const entry of small) {
    if (batches.at(-1).length === BATCH || (size + entry.chars > BATCH_CHARS && batches.at(-1).length)) {
      batches.push([]);
      size = 0;
    }
    batches.at(-1).push(entry.pr);
    size += entry.chars;
  }
  return { batches: batches.filter((batch) => batch.length), own, other };
}

// One job per reviewer: the one file to read, and where its answer goes.
export function jobsOf({ batches, own }) {
  return [
    ...batches.map((prs) => ({ kind: 'batch', prs, file: `batch-${prs.join('_')}.txt`, output: `batch-${prs.join('_')}.verdicts.json` })),
    ...own.flatMap(({ pr, parts }) => (parts
      ? Array.from({ length: parts }, (_, n) => ({ kind: 'part', pr, part: n + 1, of: parts, file: `${pr}/combined-part-${n + 1}.txt`, output: `${pr}/findings-${n + 1}.json` }))
      : [{ kind: 'own', pr, file: `${pr}/combined-all.txt`, output: `${pr}/verdict.json` }])),
  ];
}

// A line that would not fit is cut into pieces, and every piece but the last says so, so nothing
// reads as two lines.
const wrap = (text) => text.split('\n').map((line) => {
  if (Buffer.byteLength(line) <= LINE_BYTES) return line;
  const out = [];
  let piece = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > LINE_BYTES) {
      out.push(piece + MARK);
      piece = '';
      bytes = 0;
    }
    piece += ch;
    bytes += size;
  }
  return [...out, piece].join('\n');
}).join('\n');

// What the reviewer needs to know before the first line of code.
function headline(pr, manifest, items) {
  const out = [bar, `Pull request #${pr}  ·  commit ${manifest.sha}`, ''];
  for (const p of manifest.plugins ?? []) {
    const fetchers = p.gate?.runtimeFetchers ?? [];
    out.push(
      wrap(`Plugin: ${p.id} v${p.version}`),
      wrap(`Description: ${p.description ?? ''}`),
      wrap(`Source: ${p.source?.repo ?? ''} (${p.source?.license ?? ''}) at the harvested commit ${p.source?.commit ?? '-'}`),
      `Components: skills ${p.components?.skills ?? 0}, commands ${p.components?.commands ?? 0}, agents ${p.components?.agents ?? 0}, hooks ${p.components?.hooks ?? 0}, mcp ${p.components?.mcp ?? 0}`,
      wrap(`Gate reasons: ${reasonsText(p.gate) || 'none'}${p.gate?.forced ? ' — everything from a source the harvester discovered waits for a review, code or not; the items are the prose the agent will load' : ''}`),
    );
    if (fetchers.length) out.push(wrap(`Launched at run time: ${fetchers.map((f) => `${f.server} by "${[f.command, ...(f.args ?? [])].join(' ')}" (${f.file})${f.pinned === 'unpinned' ? ' — NOT pinned: it runs whatever the package publishes at install time, and the review cannot see that code' : f.pinned === 'pinned' ? ' — pinned' : ''}`).join(' | ')}`));
    if (p.compatWarnings?.length) out.push(wrap(`Compatibility warnings: ${JSON.stringify(p.compatWarnings).slice(0, 1500)}`));
    out.push('');
  }
  out.push('Items in this file:');
  for (const item of items) out.push(`  - ${item.path} (${item.lang}) · ${item.chars} characters`);
  out.push(bar, '');
  return out;
}

// Writes the one file of a job: the headline of each pull request, then every item of it. The
// file is read back, and every item must be in it whole once the wrapped lines are undone.
export function combine(reviews, job) {
  const dir = (pr) => join(reviews, String(pr));
  const itemsOf = (pr) => {
    const items = readJson(join(dir(pr), 'manifest.json')).items;
    return job.kind === 'part' ? items.filter((i) => readJson(join(dir(pr), 'parts.json'))[job.part - 1].includes(i.file)) : items;
  };
  const sources = [];
  const out = [];
  for (const pr of job.kind === 'batch' ? job.prs : [job.pr]) {
    const items = itemsOf(pr);
    out.push(...headline(pr, readJson(join(dir(pr), 'manifest.json')), items));
    for (const item of items) {
      const text = readFileSync(join(dir(pr), item.file), 'utf8').trimEnd();
      sources.push(text);
      out.push(wrap(text), '');
    }
  }
  writeFileSync(join(reviews, job.file), out.join('\n'));
  const written = readFileSync(join(reviews, job.file), 'utf8');
  if (written.split('\n').some((line) => Buffer.byteLength(line) > LINE_BYTES + Buffer.byteLength(MARK))) throw new Error(`${job.file}: a line is still too long`);
  const back = written.split(`${MARK}\n`).join('');
  let at = 0;
  for (const source of sources) {
    const found = back.indexOf(source, at);
    if (found < 0) throw new Error(`${job.file} does not hold an item whole: ${job.prs ? `#${job.prs[0]}` : `#${job.pr}`}`);
    at = found + source.length;
  }
  return job.file;
}

// A batch reviewer writes one file with every verdict; publish wants one verdict.json in each
// pull request's directory. This copies each verdict there. A file it cannot read stays as it is.
export function split(reviews) {
  const done = [];
  const refused = [];
  for (const name of readdirSync(reviews).filter((f) => f.endsWith('.verdicts.json')).sort()) {
    const path = join(reviews, name);
    let verdicts;
    try {
      verdicts = JSON.parse(readFileSync(path, 'utf8').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch {
      refused.push(`${name} is not JSON`);
      continue;
    }
    if (!Array.isArray(verdicts) || verdicts.some((v) => !Number.isInteger(v?.pr) || typeof v.verdict !== 'string' || typeof v.summary !== 'string' || !Array.isArray(v.findings))) {
      refused.push(`${name} is not a list of {pr, verdict, summary, findings}`);
      continue;
    }
    for (const { pr, ...verdict } of verdicts) {
      writeFileSync(join(reviews, String(pr), 'verdict.json'), JSON.stringify(verdict, null, 2) + '\n');
      done.push(pr);
    }
    renameSync(path, path.replace(/\.verdicts\.json$/, '.verdicts.done'));
  }
  return { done, refused };
}
