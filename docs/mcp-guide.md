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
| `corpus_check` | Runs `engine.check()` and returns `{ ok, errorCount, warningCount, findings }` with optional `severity`, `rule`, and `limit` filters. |
| `corpus_search` | Case-insensitive search across records by text, `kind`, `confidence`, and `basis`. |
| `record_get` | Fetches one record by `{ kind, id }`, including resolved basis, resolved time interval, and linked `sources`. |
| `claim_slots` | Runs deterministic `engine.slots(kind, record)` claim slot decomposition. |
| `propose_candidate` | Writes candidate records to `data/contrib/<filename>` (where `filename` is a basename ending in `.yaml`) with path-safety and V33 guards. |

## Resources

- `deepepisteme://summary` (JSON corpus summary)
- `deepepisteme://kinds` (registered kinds and data file names)
- `deepepisteme://record/<kind>/<id>` (JSON record payload)

## Programmatic Usage

```js
import { createMcpHandler, runMcpStdio } from 'deepepisteme/mcp';
```
