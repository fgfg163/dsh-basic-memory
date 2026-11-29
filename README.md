# @fgfg163/dsh-basic-memory

> **⚠️ Deprecated — the author no longer uses dsh-basic-memory. This repository is kept for reference only.**

Capture and recall for [Basic Memory](https://basicmemory.com) inside [DeepSeek Harness](https://github.com/deepseek-ai/dsh): one transcript note per workspace per day, written as you talk, plus per-turn recall injected from the knowledge base.

## Why this exists

Basic Memory ships integrations for Claude Code, Codex, Pi, OpenClaw and Hermes. None of them is a DSH plugin:

- **OpenClaw plugin** has real `autoCapture`, but it is tied to OpenClaw's `memory` slot.
- **Claude Code / Codex hooks** (`bm install …`) only append lifecycle envelopes — event name, session id, cwd — into a local inbox. Basic Memory's own documentation says an envelope "is not a transcript or a knowledge-graph note". Installing those hooks does not give you conversation memory.
- **MCP** (`@deepseek-ai/dsh-mcp-client`) gives an agent the `bm_*` tools, but a tool only writes when someone calls it.

This plugin is both missing halves for DSH: it listens to session events and writes on its own, and it retrieves per turn.

## What gets recorded

| Recorded | Not recorded |
|---|---|
| The user's prompt, once per turn | Model reasoning / thinking |
| The assistant's visible reply, once per turn | Tool calls and tool output |
| | Injected context blocks (memory recall, system reminders) |

Reasoning and tool traffic are the bulk of a transcript and the least useful part of it when searching later. DSH's own session log keeps them in full.

## Note layout

```
dsh/index.md                        one line per workspace-day, linking the notes
dsh/2026-11-27-e-gem12-dsh.md       that day, that workspace
```

Each transcript line carries the wall-clock time and the speaker:

```markdown
- 22:48 **主人**：base memory 能不能自动记录？
- 22:48 **小灵助手**：可以，但现在这套接法不会……
```

Notes are appended to, never rewritten. A note is created on the first write of the day; the checksum returned by that create makes every later append conditional on the revision the plugin last saw.

## Recall

Once per turn, the user's prompt is used as a query against the knowledge base, and the top hits are injected ahead of the reply.

**Transcripts are excluded from recall by default.** `bm_search` ranks notes, not lines: a busy day's transcript runs to a hundred lines of chatter, beats a three-line decision note on keyword density, and drags the whole day into the prompt. Measured on a real knowledge base, the transcript note ranked first for the query `记忆插件怎么做召回`. Excluding it keeps recall useful — the daily notes stay searchable by hand, they just do not compete for the automatic context. Change `recall.excludeTypes` to widen or narrow that.

The injected block rides `@fgfg163/dsh-prompt-slot`'s `request` channel, which is appended outside the system prompt and never written to the session log. Without that plugin, recall stays off (`recall.withoutSlot: "off"`): the alternatives are rebuilding the system prompt every turn (which invalidates DeepSeek's context cache) or adding a permanent `user/message` to history every turn, and neither is worth it by default.

## Configuration

All fields are live-editable in the plugin's settings form (no restart):

| Field | Default | Meaning |
|---|---|---|
| `url` | `http://100.120.120.160:8765/mcp` | Basic Memory MCP endpoint |
| `project` | `main` | Target project |
| `timeoutMs` | `15000` | Per-request timeout |
| `capture.enabled` | `true` | Capture master switch |
| `capture.captureUser` | `true` | Record prompts |
| `capture.captureAssistant` | `true` | Record replies |
| `capture.maxChars` | `600` | Per-line character ceiling |
| `capture.flushDelayMs` | `1200` | Delay before writing a settled turn |
| `capture.maintainIndex` | `true` | Maintain `dsh/index.md` |
| `recall.enabled` | `false` | Recall master switch |
| `recall.limit` | `5` | Results asked from the server |
| `recall.maxChars` | `3000` | Whole-block ceiling |
| `recall.entryMaxChars` | `500` | Per-note ceiling |
| `recall.minQueryChars` | `8` | Shorter prompts skip recall |
| `recall.excludeTypes` | `transcript` | Note types kept out of recall |
| `recall.placement` | `after` | `after` or `before` the prompt |

`capture` and `recall` are separate blocks, so a machine can write without reading, or read without writing.

## Privacy

- `<private>…</private>` spans are replaced with `[REDACTED]` before anything leaves the process.
- JSON keys matching `password`, `secret`, `token`, `api_key`, `authorization`, `credential` are replaced with `[REDACTED_SECRET]`.
- Nothing is captured or recalled while the respective block is disabled.

## Failure behaviour

Both halves are fail-open and fire-and-forget, like Basic Memory's own harness hooks. A refused connection, a slow server or a malformed note must never break the conversation, so every write and every retrieval is wrapped and every error is logged once and dropped. Writes are serialized per session so two turns cannot interleave two appends into the same note.

## Install

```bash
# in the DSH profile directory
pnpm add @fgfg163/dsh-basic-memory
```

The bundle registers itself through `cordis.patch.yml`. Restart the host after installing.

Basic Memory must be reachable over the MCP **streamable-http** transport. The official Docker image defaults to `--transport sse`, which DSH does not support:

```bash
docker run -d --name basic-memory -p 8765:8000 \
  -v /path/to/data:/app/data \
  ghcr.io/basicmachines-co/basic-memory:latest \
  mcp --transport streamable-http --host 0.0.0.0 --port 8000
```

## Tests

```bash
node test/unit.mjs          # capture: paths, slugs, redaction, frontmatter
node test/recall.mjs        # recall: parsing, filtering, block composition
node test/integration.mjs   # drives apply() against a real server
```

The integration test writes into `dsh/` under a throwaway workspace slug and asserts four things: both turns landed, the injected context block did not, reasoning did not, and the frontmatter appears exactly once.

## Notes on the two halves

Two shape traps are worth knowing if you extend this, both discovered the hard way:

- `user/message.content` is an **array of parts**, not a string. Stringifying it yields `"[object Object]"`, which then redacts to an empty string and silently drops every prompt.
- With `output_format: "json"`, `bm_search` puts the JSON document in the reply's **text part**; `structuredContent.result` holds the same data already rendered as a list. Reading only the structured field makes every query look like "nothing matched".

`bm_edit`'s `isError` is also not a reliable success signal: both a successful append and `NOT_FOUND` come back with `isError: true`. Branch on the reply text prefix instead.

## License

Apache-2.0
