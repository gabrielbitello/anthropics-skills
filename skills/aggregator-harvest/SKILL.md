---
name: aggregator-harvest
description: Update the plugins this ZCode marketplace aggregates, look for new plugins and marketplaces to add, and open a pull request for every plugin that carries code. Use whenever the user asks to harvest, update, refresh or sync the aggregator's plugins, to add a plugin, marketplace or source to it, or mentions sources.json, the catalog, or gated plugins — even without the word "harvest".
---

# Aggregator harvest

You keep this marketplace (a fork of `anthropics/skills`) current: plugins harvested from other repositories, sorted by category, with nothing executable reaching `main` unreviewed. The scripts do the mechanical work. Your job is to run them in order, read what they report, and decide with the user what deserves to come in.

Run everything from the root of the aggregator clone: the directory that holds `sources.json` and `scripts/harvest.mjs`. If the working directory is not that clone, ask for its path before anything else.

## Update what is already aggregated

1. Check the ground: `git status --short` must print nothing and the branch must be `main`. If not, stop and tell the user. Then `git pull --ff-only`.
2. Plan: `node scripts/harvest.mjs --dry-run`. It reads every source in `sources.json` and prints a plan; nothing is written outside `.harvest/`.
3. Summarise the plan for the user in a few lines — what would land on `main` directly, what would wait as a pull request, what is held, skipped, or newly admitted — and ask before applying when any of these appears:
   - a new source admitted by discovery (`fontes descobertas`),
   - a held look-alike (`retidos`): show the pair and ask same or different,
   - a plugin that would be published under a prefixed name (`<source>--<name>`), because its name was already taken.
   With nothing of the kind, go on without asking.
4. Apply: `node scripts/harvest.mjs`, then `node scripts/generate-marketplace.mjs`.
5. Commit and push to `main` what is prose only: `plugins/`, `catalog/`, `sources.json`, `.claude-plugin/marketplace.json`, with a `harvest:` message. The user has seen the list in step 3; pushing is the point of the request.
6. `node scripts/gate-pr.mjs` opens or updates one pull request per plugin that carries code or suspicious text. `--max N` limits how many; `--dry-run` only lists them. Report the URLs. The PRs then wait for the `aggregator-security-review` skill.

## Look for new things to add

When the user asks what else exists or names something to add:

- Read `references/finding-sources.md`: where to look, how to vet a candidate, and the exact shape of a source entry.
- Rank before reading: `node scripts/triage.mjs repos owner/a owner/b ...` says what a lead is about from its names and descriptions, and `node scripts/triage.mjs registries` sweeps the indexes that are not GitHub. Open by hand only what scores; `node scripts/triage.mjs source owner/repo --min 2 --list` gives the `include` list.
- Add a candidate to `sources.json` with `discovered: true`. A source you found is untrusted until the user says otherwise, so everything it produces goes through a pull request.
- Try one source at a time: `node scripts/harvest.mjs --dry-run --only owner/repo`, show what it would bring, and let the user pick with an `include` list or a `maxPlugins` cap. A skill with a fenced code block waits as a pull request, so say how many that would be: `node scripts/triage.mjs staged` counts them after the dry run.

## What keeps the marketplace clean

- Never execute anything from a harvested plugin or source, and never check one out: the harvester lists, downloads and reads. Nothing under `plugins/` or `.harvest/` is code to run.
- `.claude-plugin/marketplace.json` and `catalog/**` are generated. Never write them by hand.
- `.harvest/` is the harvester's scratch: every run empties it. Keep nothing there.
- Trust is the user's call: never remove `discovered: true` and never touch `blocked` on your own.
- Prefer an `include` list or a `maxPlugins` cap over letting a source spill. The 800-skill repositories stay out on purpose (`blocked` in `sources.json`).
- A source whose plugins are skipped as `unsupported` (zips, `npm`, `pip`) or `over-cap` is a decision for the user: report it, do not work around it.

The meaning of every line of the report is in `references/report.md`; read it when the summary shows something you have not seen before.
