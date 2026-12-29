# Model Context Protocol (MCP) Server Guide

DeepEpisteme ships a zero-dependency stdio JSON-RPC 2.0 MCP server (`deepepisteme/mcp` and `deepepisteme mcp <dir>`) so AI coding and research clients (Claude Desktop, Cursor, OpenCode, Antigravity) can inspect, validate, search, and draft candidates against any DeepEpisteme deployment.

## Running the Server

```bash
deepepisteme mcp ./examples/ruritania
```

Example MCP client configuration:

```json
{
  "mcpServers": {
    "deepepisteme": {
      "command": "npx",
      "args": ["deepepisteme", "mcp", "/path/to/your/deployment"]
    }
  }
}
```

## Security and Epistemic Boundaries

The MCP server enforces the Researcher role boundary by construction:

- All corpus inspection tools are strictly read-only.
- `propose_candidate` writes YAML exclusively inside `<deployment>/data/contrib/` and rejects path traversal (`..`, `/`, `\`) and non-`.yaml` filenames.
- `propose_candidate` rejects any record carrying `verification: verified` (rule V33).
- Canonical `data/*.yaml` files are never modified by the MCP server.

## Tools

| Tool | Description |
|---|---|
| `corpus_summary` | Deployment name, cutoff, canonical SHA-256 dataset hash, record counts by kind, total records, and finding counts. |
| `corpus_check` | Runs the engine check and returns `{ ok, errorCount, warningCount, findings }` with optional `severity`, `rule`, and `limit` filters. |
| `corpus_reload` | Clears and refreshes the handler's cached corpus (reloads deployment data, then parses and resolves it) and returns `{ reloaded: true, ...summary }`, including updated counts and `datasetHash`. |
| `corpus_search` | Case-insensitive search across records by text, `kind`, `confidence`, and `basis`, with deterministic ranking and `offset` pagination. |
| `record_get` | Fetches one record by `{ kind, id }`, including resolved basis, resolved time interval, linked `sources` (stubs by default), and optional field projection. |
| `claim_slots` | Runs deterministic `engine.slots(kind, record)` claim slot decomposition. |
| `propose_candidate` | Writes candidate records to `data/contrib/<filename>` (where `filename` is a basename ending in `.yaml`) with path-safety and V33 guards. |

### Caching and Reload

`createMcpHandler` caches the loaded deployment together with its parsed and resolved corpus inside the handler closure. Repeated `corpus_search`, `record_get`, `claim_slots`, `corpus_summary`, `corpus_check`, `resources/list`, and `resources/read` calls reuse that cache instead of re-running `engine.parse()` and `engine.resolve()` on every request. The cache has no module-level state.

Call `corpus_reload` after canonical data files change. It clears the cache, reloads `<deployment>/data/`, rebuilds the parsed and resolved corpus once, and returns the refreshed summary counts and `datasetHash`.

### Search Ranking and Pagination

`corpus_search` ranks matches deterministically by relevance tier and then by `kind:id`:

1. Exact `id` match (case-insensitive)
2. `title`, `name`, or `name_en` match (and non-exact `id` matches)
3. `summary`, `notes`, `description`, or `excerpt` match

Pass `offset` (a non-negative integer, default `0`) with `limit` (default `25`, max `100`) to page through ranked matches. Responses include `offset`, `limit`, `totalMatched`, `count` (items on this page), `hasMore`, and `results`; `total` is kept as a backwards-compatible alias of `totalMatched`.

### Progressive Disclosure on `record_get`

- `includeSources` defaults to `false`, returning compact source stubs `{ id, tier, title }` instead of full source records. Pass `includeSources: true` to receive full cited source objects.
- `fields?: string[]` projects only the requested top-level fields of the returned `record`. `id` and `kind` are always preserved.

### Response Context Budgets

Tool payloads are serialized as compact JSON. Every handler enforces a character budget configured by `maxResponseChars` on `McpHandlerOptions` (and forwarded by `McpStdioOptions`); the default is `24000` characters.

When a response exceeds the budget, the handler trims search results, source items, record fields, findings, or slots deterministically and adds `truncated: true` plus a `guidance` string explaining how to narrow the request (for example, lowering `limit`, using `offset`, setting `includeSources: false`, or projecting fewer `fields`). The returned text is always valid JSON within the configured budget.

## Resources

- `deepepisteme://summary` (JSON corpus summary)
- `deepepisteme://kinds` (registered kinds and data file names)
- `deepepisteme://record/<kind>/<id>` (JSON record payload)

## Programmatic Usage

```js
import { createMcpHandler, runMcpStdio } from 'deepepisteme/mcp';
```
