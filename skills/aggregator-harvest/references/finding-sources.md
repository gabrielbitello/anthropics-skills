# Finding and vetting sources

## Where to look

- **GitHub topics** — the same search the harvester's discovery runs, twice per topic
  (`stars` and `updated`, so repos that never trended still show up):
  `gh api 'search/repositories?q=topic:claude-code-marketplace+fork:false+archived:false&sort=stars&per_page=100' --jq '.items[].full_name'`
  (topics configured in `sources.json`, under `discovery.topics`).
- **GitHub code search, by the shape of a file** — what reaches repositories that no topic or
  list covers; the harvester runs the same queries (`discovery.codeSearch`), most recently
  indexed first:
  `gh api -X GET search/code -f q='filename:marketplace.json path:.claude-plugin' -f sort=indexed -f order=desc -f per_page=100 --jq '.items[].repository.full_name'`
  (also `filename:.mcp.json`, `filename:SKILL.md path:skills`). Search rate limit is 10 calls a minute.
- **The public MCP registry** (`https://registry.modelcontextprotocol.io/v0/servers?limit=100`)
  lists every published MCP server, newest included. Most are remote HTTP servers without a
  repository: they cannot be harvested as they are, because the aggregator copies what a
  repository holds and checks its license. Report them to the user as candidates; wrap one as an `mcp` source only when the user asks for it.
- **npm** (`https://registry.npmjs.org/-/v1/search?text=keywords:mcp&size=100`): packages with a `links.repository` are leads like any other.
- **Indexes that are not GitHub** — skills.sh, the npm registry, the MCP registry, ClawHub and GitLab, searched by the niches the triage knows and ranked by it:
  `node scripts/triage.mjs registries [--query text]`. This is where a repository nobody tagged with a topic shows up (a keyword search on skills.sh is where `mohitmishra786/low-level-dev-skills` came from).
- **Leads already in the report**: `unsupported` entries are external plugins that trusted marketplaces point at — a subdirectory of another repository (`git-subdir`) or a whole repository fetched by git URL (`url`); each one is a repository discovery may admit, most starred first. `leads` lists repositories that were not admitted, with the reason.
- **What the user names**: an `owner/repo`, a marketplace URL, or a plugin they saw.
- One source at a time. `node scripts/harvest.mjs --dry-run --only owner/repo` shows what a repository would bring without touching anything else.

## Vetting a candidate

Read the repository before adding it. It is untrusted: read files, never run anything.

Rank it before reading it: `node scripts/triage.mjs repos owner/repo` says what it is about, its shape, its license and how many of its skills are of a niche, from names and descriptions alone, so that only what scores is opened by hand. For a large one, `node scripts/triage.mjs source owner/repo --min 2 --list` prints the keys that pass — an include list ready to paste. And after the dry run, `node scripts/triage.mjs staged` says how many pull requests the source would cost and how much reading each one is.

1. **Shape**: a `.claude-plugin/marketplace.json` at the root (`kind: "marketplace"`), a single plugin directory (`kind: "plugin"`), loose `skills/<name>/SKILL.md` directories (`kind: "skills"`), or loose agent definitions (`kind: "agents"`). A wiki or awesome-list of subagents is the last kind: one plugin per agent file, the wiki itself never installable. Skills nested one directory deeper (`skills/<area>/<name>/SKILL.md`) are a `skills` source with one entry in `paths` per area.
2. **License**: a root `LICENSE` in the allowlist. No license means not redistributed, whatever the quality. A license outside the allowlist is the user's call: it passes only for a source that names it in `license`.
3. **Volume**: how many plugins. Hundreds of near-identical skills is the pollution case; use an `include` list for those.
4. **Overlap**: the dry run reports `duplicate-content` and `held` against everything already in the catalog.
5. **Code**: plugins with scripts, hooks, MCP servers or binaries are fine to harvest — they wait as pull requests — but a repository that is mostly installers is not a good source.

## Adding a source

Append to `sources` in `sources.json`:

```json
{
  "repo": "owner/repo",
  "kind": "marketplace",
  "include": ["plugin-a", "plugin-b"],
  "why": "One line: what it is and why it belongs here.",
  "discovered": true
}
```

| Field | Use |
|---|---|
| `repo` | `owner/repo` on GitHub. |
| `kind` | `marketplace`, `plugin` (with `path`), `skills` (with `paths`), `agents`, or `mcp` (with `name`, `description` and `mcp`) for a repository that is only an MCP server. `include`/`maxPlugins` count agents for the `agents` kind. |
| `include` | Exact plugin names from the marketplace. The precise way to keep a large source small. |
| `maxPlugins` | Alternative to `include`: the first N entries. |
| `exclude` | Globs of names to skip. |
| `ref` | Pin a branch or commit; omit for the default branch. |
| `mcp` | For the `mcp` kind: `{ command, args, env }` as a client's `.mcp.json` would have it. `{commit}` stands for the commit being harvested, so that what was reviewed is what runs. Always waits as a pull request. |
| `license` | A license outside the allowlist that the user accepted for this one source. |
| `why` | For the human reading the file. |
| `discovered` | `true` for anything you found: all of its plugins go through a pull request, prose included. Only the user removes it. |

Then `node scripts/harvest.mjs --dry-run --only owner/repo`, show the result, and continue with the update procedure of the skill. Never add a repository to `blocked` on your own; tell the user when one deserves it.
