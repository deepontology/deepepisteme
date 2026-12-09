# Portable Subagent Blueprints

DeepEpisteme ships four role blueprints for teams and solo maintainers who use AI coding agents to build and maintain an evidence-graded ledger.

The design is simple: **separate finding claims from publishing claims, and keep human verification sovereign.**

```text
  [Researcher]  --->  data/contrib/*.yaml  (proposals only, never canonical data)
                           |
                           v
   [Editor]     --->  data/*.yaml via engine.splicer  --->  deepepisteme check
                           |
                           v
   [Auditor]    --->  precheck + diff + risk queue    --->  human review
                           |
                           v
  [Human Desk]  --->  deepepisteme serve --desk       --->  verification: verified (V33)
                           |
                           v
 [Site Builder] --->  deepepisteme site               --->  static HTML + JSON twins + llms.txt
```

## The four recommended roles

| Role | Blueprint | What it owns | What it is forbidden to do |
|---|---|---|---|
| **Researcher** | [researcher.md](researcher.md) | Finds primary and secondary sources, assigns honest tiers and confidence grades, writes candidate records to `data/contrib/`. | Never edits canonical `data/*.yaml`. Never invents dates, URLs, numbers, or quotes. Never writes `verification: verified`. |
| **Editor** | [editor.md](editor.md) | Promotes approved candidates into `data/*.yaml` using `engine.splicer`, fixes validator errors (V1 to V33) honestly, keeps diffs minimal. | Never weakens a validator to pass a bad record. Never deletes unsubstantiated claims. Never sets `review.actor: human`. |
| **Auditor** | [auditor.md](auditor.md) | Runs `check`, `precheck`, and `diff`; audits archive timestamps (`V29`), basis overrides (`V27`), narrative consistency, and source origin diversity; prepares worklists for human verification. | Never alters canonical data silently. Never marks a record verified on behalf of a human. |
| **Site Builder** | [site-builder.md](site-builder.md) | Configures `site.json`, builds and previews the static site (`site` / `serve`), verifies `/e/<id>` JSON twins and `llms.txt`, customizes themes or frontend views. | Never hides basis distinctions, strips disputes, drops uncertainty envelopes, or removes the methodology contract. |

## How deployments get these automatically

Running `deepepisteme init <dir> --template <minimal|country|ai|finance>` writes:

- `<dir>/AGENTS.md` (automatically read by Claude Code, OpenCode, Codex, Cursor, Antigravity, and other agent tools)
- `<dir>/agents/researcher.md`
- `<dir>/agents/editor.md`
- `<dir>/agents/auditor.md`
- `<dir>/agents/site-builder.md`
- `<dir>/data/contrib/README.md` (explaining the candidate outbox)

Each file is tailored to the chosen template's vocabulary, primary source tiers, and CLI scripts.

## Wiring blueprints into your agent tool

The blueprint files use plain Markdown with standard YAML frontmatter, so you can plug them into whichever harness you prefer:

- **OpenCode**: copy or symlink `agents/*.md` into `.opencode/agents/`.
- **Claude Code**: copy or symlink `agents/*.md` into `.claude/agents/`.
- **Codex / Antigravity / custom orchestrators**: keep `AGENTS.md` at the repo root and pass the matching `agents/<role>.md` file as the system prompt or task brief when spawning a subagent.

If you only have one agent session instead of subagents, tell the agent which role it is wearing for each pass (for example: "Act as `agents/researcher.md` for this turn and write candidates to `data/contrib/`").
