# swarmprof

Zero-dependency multi-agent coding swarm profiler, interactive concurrency flamegraph viewer, and failure autopsy CLI.

`swarmprof` ingests OpenTelemetry `gen_ai.*` OTLP/JSON traces, Claude Code JSONL transcripts, Codex / OpenCode JSONL logs, and Chrome Trace JSON, then automatically diagnoses why your multi-agent run was slow or expensive:

- **Critical Path Bottlenecks (`CRITICAL_PATH`)**: Pinpoints which subagent or sequential span chain blocked the largest share of wall time.
- **Cross-Subagent Duplicate Reads (`DUPLICATE_READ`)**: Detects files repeatedly read by multiple agents and estimates exact wasted tokens.
- **Identical Failure Retry Loops (`RETRY_LOOP`)**: Catches agents burning wall time and tokens on repeated identical errors (for example, 5x identical `tsc --noEmit` failures).
- **Parallel Underutilization (`IDLE_WAIT`)**: Computes multi-lane average/peak concurrency and parallel efficiency so straggler wait times stand out immediately.

## 15-second demo

[![Swarmprof shows four agent lanes and highlights wasted work](./docs/media/swarmprof-poster.png)](./docs/media/swarmprof-demo.mp4)

[Open the demo video (MP4)](./docs/media/swarmprof-demo.mp4)

## Quickstart

Requires **Node.js >= 24.0.0** (uses Node built-ins including `node:http` and `node:sqlite`, with zero runtime npm dependencies).

Run the built-in 4-agent coding swarm demo immediately:

```bash
npx swarmprof --demo --out flamegraph.html --chrome-trace trace.json
```

Or emit machine-readable JSON for CI gates and scripts:

```bash
npx swarmprof --demo --json
```

Analyze an existing trace file (format is auto-detected):

```bash
npx swarmprof analyze ./session.jsonl --out flamegraph.html
npx swarmprof analyze ./otlp-spans.json --chrome-trace perfetto.json --json
```

Start a local loopback-only OTLP/HTTP JSON receiver (`127.0.0.1:4319`):

```bash
npx swarmprof receive --port 4319 --sqlite ./work/spans.sqlite --out flamegraph.html
```

Point any OpenTelemetry SDK or coding agent exporter at `http://127.0.0.1:4319/v1/traces` (`OTEL_EXPORTER_OTLP_PROTOCOL=http/json`). Query live autopsy metrics while the swarm is still running via `GET http://127.0.0.1:4319/v1/report` or check health via `GET http://127.0.0.1:4319/health`.

## Architecture

```mermaid
flowchart LR
    subgraph Ingest["Trace Ingestion"]
        OTLP["OTLP/HTTP JSON\n(gen_ai.* resourceSpans)"]
        CC["Claude Code JSONL\n(~/.claude/projects/**/*.jsonl)"]
        CDX["Codex / OpenCode JSONL"]
        CT["Chrome Trace / Generic JSONL"]
        RCV["Local OTLP Receiver\n127.0.0.1:4319 (Memory / node:sqlite WAL)"]
    end

    NORM["Normalized AgentRun\n(Spans, Lanes, Tokens, Errors)"]

    subgraph Autopsy["Autopsy Engine"]
        CONC["Sweep-Line Concurrency\n(avg, peak, efficiency)"]
        CRIT["Critical Path Solver\n(CRITICAL_PATH)"]
        DUP["Cross-Agent File Audit\n(DUPLICATE_READ)"]
        RET["Error Signature Clustering\n(RETRY_LOOP & IDLE_WAIT)"]
    end

    subgraph Export["Outputs"]
        CLI["Terminal Summary / --json"]
        HTML["Standalone HTML Flamegraph\n(Canvas + Autopsy Banner + 1-click Export)"]
        PERF["Perfetto / Chrome Trace JSON\n(ph: X, pid, tid, ts, dur)"]
    end

    OTLP --> NORM
    CC --> NORM
    CDX --> NORM
    CT --> NORM
    RCV --> NORM

    NORM --> CONC
    NORM --> CRIT
    NORM --> DUP
    NORM --> RET

    CONC --> CLI
    CRIT --> CLI
    DUP --> CLI
    RET --> CLI

    CONC --> HTML
    CRIT --> HTML
    DUP --> HTML
    RET --> HTML

    NORM --> PERF
```

## Honest Comparison

`swarmprof` is a focused local CLI profiler, not a hosted observability platform. Choose the right tool for the job:

| Capability | swarmprof | Langfuse | Arize Phoenix | Perfetto UI | OTel Collector |
| --- | --- | --- | --- | --- | --- |
| Primary role | Local multi-agent profiler & autopsy CLI | Full LLM observability & eval platform | ML/LLM tracing & eval server | Interactive trace timeline viewer | Telemetry routing & ingestion pipeline |
| Runtime dependencies | 0 npm deps (Node 24 built-ins only) | Postgres, ClickHouse, Redis / Docker | Python server + SQLite/Postgres | Browser web app / C++ engine | Go binary + YAML pipeline |
| Multi-lane swarm concurrency metrics | Built-in sweep-line & efficiency % | Basic trace trees | Span trees | Visual only (manual SQL) | No |
| Automated duplicate read & retry loop autopsy | Built-in (`DUPLICATE_READ`, `RETRY_LOOP`) | Custom evaluators required | Custom evaluators required | Manual inspection | No |
| Claude Code & Codex local JSONL ingestion | Built-in versioned parsers | Requires SDK/wrapper | Requires SDK/wrapper | Requires conversion | Requires custom receiver |
| Local OTLP/HTTP JSON receiver | Built-in (`127.0.0.1:4319`, 8 MB cap) | Full OTLP ingestion | Full OTLP ingestion | No | Full OTLP gRPC + HTTP |
| Standalone offline HTML report | Single self-contained `.html` file | Web dashboard | Web dashboard | Hosted/local UI | No |
| Team auth, RBAC, prompt registry, long-term analytics | No (out of scope) | Yes | Partial | No | No |

## Supported Trace Formats

1. **OpenTelemetry `gen_ai.*` OTLP/JSON (`otlp-genai/v1`)**: Parses `resourceSpans` with `gen_ai.agent.name`, `gen_ai.usage.*`, `gen_ai.tool.*`, `file.path`, `process.command_line`, and span status/error attributes.
2. **Claude Code JSONL (`claude-code/v1`)**: Parses `~/.claude/projects/**/*.jsonl` parent and sidechain subagent logs, pairing `tool_use` and `tool_result` blocks for exact tool durations, file paths, errors, and token usage.
3. **Codex / OpenCode JSONL (`codex-opencode/v1`)**: Parses `turn.started` / `turn.completed`, `item.started` / `item.completed`, `response_item` function calls, and OpenCode `part` tool records.
4. **Chrome Trace JSON (`chrome-trace/v1`)**: Parses `traceEvents` (`ph: "X"`, `B`/`E`, and `M` thread names) so exported traces can be round-tripped.
5. **Generic JSON / JSONL (`generic-jsonl/v1`)**: Fallback parser for custom span arrays or line-delimited JSON traces.

## CLI Reference

```text
swarmprof analyze <trace.json|jsonl> [--out flamegraph.html] [--chrome-trace trace.json] [--format auto|otlp|claude-code|codex|chrome-trace|jsonl] [--json]
swarmprof receive [--port 4319] [--sqlite spans.db] [--out flamegraph.html] [--chrome-trace trace.json] [--json]
swarmprof --demo [--out flamegraph.html] [--chrome-trace trace.json] [--json]
swarmprof -h | --help | -v | --version
```

### Security & Safety Defaults

- **Loopback-only OTLP receiver**: `swarmprof receive` binds strictly to `127.0.0.1` and never exposes a wildcard network interface.
- **Bounded request bodies**: `POST /v1/traces` enforces an 8 MB body cap (both via `Content-Length` and streaming byte count) and wraps request parsing in top-level error handling.
- **Safe standalone HTML embedding**: Embedded JSON inside generated HTML escapes `<`, `>`, `&`, `\u2028`, and `\u2029` so trace payloads containing `</script>` cannot break out of script tags.

## Programmatic Usage

```ts
import {
  analyzeRun,
  createDemoRun,
  exportChromeTraceJson,
  exportHtml,
  parseTraceFile,
} from "swarmprof";

const run = parseTraceFile("./session.jsonl");
const report = analyzeRun(run);
const html = exportHtml(run, report);
const chromeTrace = exportChromeTraceJson(run, true);
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm pack --dry-run
```

## License

MIT
