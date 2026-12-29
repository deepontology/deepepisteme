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
| `graph_neighbors` | Bounded, deterministically ordered neighbor handles and typed edges around one `nodeKey` with direction, `relationTypes`, `asOf`/`activeMode`, `basisFloor`, and `includeProvenance` filters. |
| `graph_paths` | Bounded, cycle-safe shortest-first paths between `fromKey` and `toKey` (symmetric relationship edges are traversable in both directions) with temporal, epistemic, and provenance filters. |
| `graph_subgraph` | Bounded k-hop ego subgraph around `seedKeys` with `hops`, `maxNodes`, `maxEdges`, temporal, epistemic, and provenance filters. |

### Caching and Reload

`createMcpHandler` caches the loaded deployment together with its parsed and resolved corpus inside the handler closure, and builds the typed graph index (`engine.graph(resolved)`) lazily on the first graph tool call. Repeated `corpus_search`, `record_get`, `claim_slots`, `corpus_summary`, `corpus_check`, `graph_neighbors`, `graph_paths`, `graph_subgraph`, `resources/list`, and `resources/read` calls reuse that cache instead of re-running `engine.parse()`, `engine.resolve()`, or graph indexing on every request. The cache has no module-level state.

Call `corpus_reload` after canonical data files change. It clears the cache (including the lazy graph view), reloads `<deployment>/data/`, rebuilds the parsed and resolved corpus once, and returns the refreshed summary counts and `datasetHash`.

### Search Ranking and Pagination

`corpus_search` ranks matches deterministically by relevance tier and then by `kind:id`:

1. Exact `id` match (case-insensitive)
2. `title`, `name`, or `name_en` match (and non-exact `id` matches)
3. `summary`, `notes`, `description`, or `excerpt` match

Pass `offset` (a non-negative integer, default `0`) with `limit` (default `25`, max `100`) to page through ranked matches. Responses include `offset`, `limit`, `totalMatched`, `count` (items on this page), `hasMore`, and `results`; `total` is kept as a backwards-compatible alias of `totalMatched`.

### Progressive Disclosure on `record_get`

- `includeSources` defaults to `false`, returning compact source stubs `{ id, tier, title }` instead of full source records. Pass `includeSources: true` to receive full cited source objects.
- `fields?: string[]` projects only the requested top-level fields of the returned `record`. `id` and `kind` are always preserved.

### Graph Traversal Tools

The three graph tools expose `engine.graph(resolved)` using compact node handles (`{ key, kind, id, label }`) and typed edges (`{ edgeId, edgeKind, relationType, from, to, direction, basis, confidence, interval, sourceIds }`) — never full raw YAML records. Node keys accept canonical `kind:id` keys or uniquely resolvable bare ids.

- `graph_neighbors`: `direction` (`out` | `in` | `both`, default `both`), `limit` (default `50`, max `200`).
- `graph_paths`: `maxHops` (default `3`, max `5`), `maxPaths` (default `10`, max `50`). Traverses forward along directed/contextual edges and in both directions along `symmetric` relationship edges.
- `graph_subgraph`: `hops` (default `2`, max `4`), `maxNodes` (default `100`, max `500`), `maxEdges` (default `250`, max `1000`).

All three tools accept:

- `relationTypes?: string[]` to restrict traversal to named relation types (for example `holds`, `of_role`, `actor_in`, `institution_in`, `causes`, `appointment`, `political-alliance`, `cites`, `disputes`).
- `asOf?: string` with `activeMode?: 'certainly' | 'possibly'` (default `possibly`) to filter dated edges via `engine.time`. Undated edges pass through.
- `basisFloor?: 'documented' | 'reported' | 'inferred' | 'unsubstantiated'` to keep only edges at or above the requested basis floor (`documented > reported > inferred > unsubstantiated`).
- `includeProvenance?: boolean` (default `false`) to include `record -> source` (`cites`) and `record -> dispute.source` (`disputes`) edges.

### Response Context Budgets

Tool payloads are serialized as compact JSON. Every handler enforces a character budget configured by `maxResponseChars` on `McpHandlerOptions` (and forwarded by `McpStdioOptions`); the default is `24000` characters.

When a response exceeds the budget, the handler trims search results, source items, record fields, findings, slots, or graph neighbors/paths/edges/nodes deterministically and adds `truncated: true` plus a `guidance` string explaining how to narrow the request (for example, lowering `limit`, using `offset`, setting `includeSources: false`, projecting fewer `fields`, or reducing `hops`/`maxNodes`/`maxEdges`/`maxPaths`). The returned text is always valid JSON within the configured budget.

## Resources

- `deepepisteme://summary` (JSON corpus summary)
- `deepepisteme://kinds` (registered kinds and data file names)
- `deepepisteme://record/<kind>/<id>` (JSON record payload)

## Programmatic Usage

```js
import { createMcpHandler, runMcpStdio } from 'deepepisteme/mcp';
```
