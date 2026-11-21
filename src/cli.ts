import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRun } from "./analyze/autopsy.js";
import { createDemoRun } from "./demo/fixture.js";
import { exportChromeTraceJson } from "./export/chrome-trace.js";
import { exportHtml } from "./export/html.js";
import { OTLP_DEFAULT_PORT, startOtlpServer } from "./ingest/otlp-server.js";
import { parseTraceFile } from "./ingest/parsers.js";
import type { AgentRun, AutopsyReport, TraceFormat } from "./types.js";

export const CLI_VERSION = "0.1.0";

const VALID_FORMATS = new Set<TraceFormat>([
  "otlp",
  "claude-code",
  "codex",
  "chrome-trace",
  "jsonl",
]);

const VALUE_FLAGS = new Set([
  "--out",
  "-o",
  "--chrome-trace",
  "--format",
  "--port",
  "-p",
  "--sqlite",
]);

const STRICT_UINT_RE = /^\d+$/;

function printHelp(): void {
  const help = [
    `swarmprof v${CLI_VERSION} - Multi-agent coding swarm profiler and autopsy CLI`,
    "",
    "Usage:",
    "  swarmprof analyze <trace.json|jsonl> [--out flamegraph.html] [--chrome-trace trace.json] [--format auto|otlp|claude-code|codex|chrome-trace|jsonl] [--json]",
    "  swarmprof receive [--port 4319] [--sqlite spans.db] [--out flamegraph.html] [--chrome-trace trace.json] [--json]",
    "  swarmprof --demo [--out flamegraph.html] [--chrome-trace trace.json] [--json]",
    "  swarmprof -h | --help | -v | --version",
    "",
    "Commands:",
    "  analyze <file>   Parse a trace file, run swarm autopsy, and optionally emit HTML or Chrome Trace.",
    "  receive          Start local OTLP/HTTP JSON receiver on 127.0.0.1:<port> (POST /v1/traces).",
    "  --demo           Run built-in 4-agent coding swarm trace with bottleneck, duplicate reads, and 5x tsc retry loop.",
    "",
    "Options:",
    "  --out <file>           Write standalone interactive HTML flamegraph viewer.",
    "  --chrome-trace <file>  Write Perfetto / Chrome Trace JSON file.",
    "  --json                 Output autopsy report as JSON to stdout.",
    "  --format <name>        Force parser format instead of auto-detection.",
    "  --port <number>        OTLP receiver port on 127.0.0.1 (default: 4319).",
    "  --sqlite <file>        Persist received OTLP spans using Node built-in SQLite WAL.",
    "  -h, --help             Show this help message.",
    "  -v, --version          Show version.",
  ].join("\n");
  process.stdout.write(`${help}\n`);
}

function fmtDuration(ms: number): string {
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = ((ms % 60_000) / 1000).toFixed(1);
    return `${mins}m ${secs}s`;
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${Math.round(ms)}ms`;
}

function formatTextReport(report: AutopsyReport): string {
  const lines: string[] = [];
  lines.push(`swarmprof v${report.version} | trace=${report.traceId} | format=${report.sourceFormat} (${report.schemaVersion})`);
  lines.push("------------------------------------------------------------------------");
  lines.push(
    `Wall Time: ${fmtDuration(report.wallMs)} | Spans: ${report.spanCount} | Errors: ${report.errorCount} | Agents: ${report.lanes.length}`,
  );
  lines.push(
    `Concurrency: avg ${report.concurrency.averageConcurrency}x | peak ${report.concurrency.peakConcurrency}x | parallel efficiency ${report.concurrency.parallelEfficiencyPct}%`,
  );
  lines.push(
    `Critical Path: ${report.criticalPath.bottleneckAgentId} blocks ${fmtDuration(report.criticalPath.bottleneckMs)} (${report.criticalPath.bottleneckPct}% of wall time)`,
  );
  lines.push(
    `Tokens: ${report.tokens.totalTokens.toLocaleString("en-US")} total (${report.tokens.inputTokens.toLocaleString("en-US")} in / ${report.tokens.outputTokens.toLocaleString("en-US")} out / ${report.tokens.cachedTokens.toLocaleString("en-US")} cached) | est. $${report.tokens.estimatedCostUsd.toFixed(4)}`,
  );
  lines.push(
    `Wasted Tokens: ${(report.tokens.wastedDuplicateReadTokens + report.tokens.wastedRetryTokens).toLocaleString("en-US")} (${report.tokens.wastedDuplicateReadTokens.toLocaleString("en-US")} duplicate reads + ${report.tokens.wastedRetryTokens.toLocaleString("en-US")} retries)`,
  );
  lines.push("");
  lines.push("Agent Lanes:");
  for (const lane of report.lanes) {
    lines.push(
      `  - ${lane.agentId.padEnd(18)} active=${fmtDuration(lane.activeMs).padEnd(9)} util=${String(lane.utilizationPct + "%").padEnd(7)} spans=${String(lane.spanCount).padEnd(4)} errs=${String(lane.errorCount).padEnd(3)} tokens=${lane.totalTokens.toLocaleString("en-US")}`,
    );
  }
  lines.push("");
  lines.push(`Autopsy Findings (${report.findings.length}):`);
  if (report.findings.length === 0) {
    lines.push("  No critical bottlenecks, duplicate reads, or retry loops found.");
  } else {
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}][${f.kind}] ${f.title}`);
      lines.push(`    ${f.summary}`);
      lines.push(`    Recommendation: ${f.recommendation}`);
    }
  }
  return lines.join("\n");
}

function writeFileEnsuringDir(targetPath: string, content: string): string {
  const fullPath = resolve(targetPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

function emitOutputs(
  run: AgentRun,
  report: AutopsyReport,
  opts: { out?: string; chromeTrace?: string; json: boolean },
): void {
  const written: string[] = [];
  if (opts.out) {
    const htmlPath = writeFileEnsuringDir(opts.out, exportHtml(run, report));
    written.push(`HTML flamegraph written to ${htmlPath}`);
  }
  if (opts.chromeTrace) {
    const tracePath = writeFileEnsuringDir(
      opts.chromeTrace,
      exportChromeTraceJson(run, true),
    );
    written.push(`Chrome Trace JSON written to ${tracePath}`);
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    for (const msg of written) {
      process.stderr.write(`${msg}\n`);
    }
  } else {
    process.stdout.write(`${formatTextReport(report)}\n`);
    if (written.length > 0) {
      process.stdout.write(`\n${written.join("\n")}\n`);
    }
  }
}

interface ParsedArgs {
  command: "help" | "version" | "demo" | "analyze" | "receive";
  inputFile?: string;
  out?: string;
  chromeTrace?: string;
  json: boolean;
  format?: TraceFormat;
  port: number;
  sqlitePath?: string;
}

function expandEqualsFlags(argv: string[]): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg.startsWith("--") && arg.includes("=")) {
      const idx = arg.indexOf("=");
      const flag = arg.slice(0, idx);
      const val = arg.slice(idx + 1);
      if (VALUE_FLAGS.has(flag)) {
        out.push(flag, val);
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

function parseArgs(rawArgv: string[]): ParsedArgs {
  const argv = expandEqualsFlags(rawArgv);
  if (argv.length === 0) {
    return { command: "help", json: false, port: OTLP_DEFAULT_PORT };
  }

  let command: ParsedArgs["command"] | undefined;
  let inputFile: string | undefined;
  let out: string | undefined;
  let chromeTrace: string | undefined;
  let json = false;
  let format: TraceFormat | undefined;
  let port = OTLP_DEFAULT_PORT;
  let sqlitePath: string | undefined;

  const setCommand = (next: ParsedArgs["command"]) => {
    if (command && command !== next) {
      throw new Error(`Conflicting commands: "${command}" and "${next}"`);
    }
    command = next;
  };

  const takeValue = (idx: number, flag: string): string => {
    const val = argv[idx + 1];
    if (!val || !val.trim() || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      return { command: "help", json: false, port: OTLP_DEFAULT_PORT };
    }
    if (arg === "-v" || arg === "--version") {
      return { command: "version", json: false, port: OTLP_DEFAULT_PORT };
    }
    if (arg === "--demo" || (arg === "demo" && !command)) {
      setCommand("demo");
      continue;
    }
    if (arg === "analyze" && !command) {
      setCommand("analyze");
      continue;
    }
    if (arg === "receive" && !command) {
      setCommand("receive");
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--out" || arg === "-o") {
      out = takeValue(i, arg);
      i++;
      continue;
    }
    if (arg === "--chrome-trace") {
      chromeTrace = takeValue(i, arg);
      i++;
      continue;
    }
    if (arg === "--format") {
      const val = takeValue(i, arg);
      if (val !== "auto") {
        if (!VALID_FORMATS.has(val as TraceFormat)) {
          throw new Error(`Unsupported format: ${val}`);
        }
        format = val as TraceFormat;
      }
      i++;
      continue;
    }
    if (arg === "--port" || arg === "-p") {
      const val = takeValue(i, arg);
      if (!STRICT_UINT_RE.test(val)) {
        throw new Error(`Invalid port number: ${val}`);
      }
      const parsedPort = Number(val);
      if (!Number.isSafeInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid port number: ${val}`);
      }
      port = parsedPort;
      i++;
      continue;
    }
    if (arg === "--sqlite") {
      sqlitePath = takeValue(i, arg);
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (command === "analyze" && !inputFile) {
      inputFile = arg;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }

  if (!command) {
    throw new Error("No command specified. Run 'swarmprof --help' for usage.");
  }
  if (command === "analyze" && !inputFile) {
    throw new Error("Missing trace file path for 'analyze'. Usage: swarmprof analyze <trace.json|jsonl>");
  }

  return {
    command,
    inputFile,
    out,
    chromeTrace,
    json,
    format,
    port,
    sqlitePath,
  };
}

async function runReceiveCommand(opts: ParsedArgs): Promise<void> {
  let receivedTotal = 0;
  const receiver = await startOtlpServer({
    port: opts.port,
    sqlitePath: opts.sqlitePath,
    onSpans: (spans) => {
      receivedTotal += spans.length;
      process.stderr.write(
        `[swarmprof] accepted ${spans.length} span(s) (total: ${receivedTotal})\n`,
      );
    },
  });

  process.stderr.write(
    `[swarmprof] OTLP/HTTP JSON receiver listening on http://${receiver.host}:${receiver.port}/v1/traces (storage=${receiver.storage})\n`,
  );
  process.stderr.write(
    `[swarmprof] Live autopsy endpoint: http://${receiver.host}:${receiver.port}/v1/report\n`,
  );
  process.stderr.write("[swarmprof] Press Ctrl+C to stop and print summary.\n");

  await new Promise<void>((resolveStop) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      resolveStop();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

  const run = receiver.getRun();
  await receiver.close();

  if (run.spans.length > 0) {
    const report = analyzeRun(run);
    emitOutputs(run, report, {
      out: opts.out,
      chromeTrace: opts.chromeTrace,
      json: opts.json,
    });
  } else {
    process.stderr.write("[swarmprof] Shutting down (0 spans received).\n");
  }
}

export async function runCli(argv: string[]): Promise<number> {
  try {
    const opts = parseArgs(argv);

    if (opts.command === "help") {
      printHelp();
      return 0;
    }

    if (opts.command === "version") {
      process.stdout.write(`${CLI_VERSION}\n`);
      return 0;
    }

    if (opts.command === "demo") {
      const run = createDemoRun();
      const report = analyzeRun(run);
      emitOutputs(run, report, {
        out: opts.out,
        chromeTrace: opts.chromeTrace,
        json: opts.json,
      });
      return 0;
    }

    if (opts.command === "analyze") {
      const run = parseTraceFile(opts.inputFile!, opts.format);
      const report = analyzeRun(run);
      emitOutputs(run, report, {
        out: opts.out,
        chromeTrace: opts.chromeTrace,
        json: opts.json,
      });
      return 0;
    }

    if (opts.command === "receive") {
      await runReceiveCommand(opts);
      return 0;
    }

    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`swarmprof error: ${message}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const normalize = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return normalize(realpathSync.native(fileURLToPath(import.meta.url))) === normalize(realpathSync.native(resolve(entry)));
  } catch {
    return normalize(fileURLToPath(import.meta.url)) === normalize(resolve(entry));
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
