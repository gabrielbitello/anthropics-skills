# Reading the harvest report

`node scripts/harvest.mjs` prints a summary and writes the same information, with details, to `.harvest/report.json`. A dry run writes `.harvest/dry-run/` instead of the tree.

| Section | Field | What it means | What to do |
|---|---|---|---|
| `direto para a main` | `direct` | Plugins with no executable code and no suspicious text. In a real run they are already in `plugins/` and `catalog/`. | Commit and push with the regenerated `marketplace.json`. |
| `atualizado na main` | `refreshed` | Same, for plugins already published: their version went up. | Same. |
| `aguardando PR` | `review` | Plugins staged under `.harvest/review/` because they carry code, a binary, or text a detector flagged. | `node scripts/gate-pr.mjs` turns each into a pull request. |
| `inalterados` | `unchanged` | Already harvested at this exact upstream commit. | Nothing. |
| `retidos` | `held` | A look-alike that `isSameThing` in `scripts/lib/dedup.mjs` could not decide (`undecided`), with the likeness scores `name`, `description`, `body`. The policy compares the instruction files and always decides, so this section stays empty unless the policy is changed. | Show the user the pair; they decide. |
| `pulados` | `skipped` | Not harvested. `reason` tells why. | See below. |
| `fora do limite` | `overCap` | Plugins a source has beyond its `maxPlugins` cap. | Raise the cap or add an `include` entry, if the user wants them. |
| `tipo de source não suportado` | `unsupported` | Entries a marketplace points at in a form ZCode cannot install: `git-subdir`, git `url`, `npm`, `pip`. The git ones are leads for discovery, under `fontes descobertas` or `leads não admitidos`. | Nothing; for `npm` and `pip`, tell the user. |
| `fontes descobertas` | `discoveredSources` | Sources admitted by discovery, now in `sources.json` with `discovered: true`. | The user keeps or removes them. |
| `leads não admitidos` | `leads` | Candidates found but not admitted, with `why`. `brings nothing: …` is a source discovery harvested and gave back: no plugin of it could ship. `brings nothing new: …` is one that only republishes plugins another source already has. | Nothing, unless the user wants to force one. |

Each item of `direct`, `refreshed` and `review` carries `id` (`<source>/<plugin>`), `category`, `version`, `reasons` (how many gate reasons) and `source`.

## Why a plugin is skipped

| `reason` | Meaning |
|---|---|
| `license-missing`, `license-not-allowed` | No license file, or one outside the allowlist (MIT, Apache-2.0, BSD-2/3, ISC, 0BSD, Unlicense, CC0) — unless the source names it in `license`. |
| `duplicate-content` | The same instructions are already published under another name (`of`). |
| `unsupported-manifest-keys` | Needs `lspServers`, `channels`, `outputStyles` or `settings`: ZCode does not implement them. |
| `too-large` | More than 300 files or 3 MiB after dropping tests and media. |
| `not-found` | Named in an `include` list but not in that marketplace. |
| `missing-dir` | The marketplace points at a directory that does not exist. |
| `read-error`, `source-error` | GitHub failed while listing or downloading; usually transient, run again. |
| `invalid-name` | The name is empty or cannot become a plugin name. |
