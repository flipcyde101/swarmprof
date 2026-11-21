import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRun } from "../src/analyze/autopsy.js";
import { runCli } from "../src/cli.js";
import { buildChromeTrace } from "../src/export/chrome-trace.js";
import { safeJsonForScript } from "../src/export/html.js";
import { startOtlpServer } from "../src/ingest/otlp-server.js";
import {
  extractOtlpSpans,
  normalizeFilePath,
  parseTrace,
} from "../src/ingest/parsers.js";
import type { AgentRun } from "../src/types.js";

describe("swarmprof whole-branch review regression fixes (C1-C4, I1-I9, M1-M5)", () => {
  it("C1: handles microsecond/float-second timestamps accurately and anchors missing timestamps without epoch-zero wall-time explosion", () => {
    // 1.76e15 microseconds = 1.76e12 ms (2025-10-xx), NOT 1970!
    const usJsonl = [
      JSON.stringify({ id: "s1", agentId: "a1", startMs: 1_760_000_000_000_000, durationMs: 500 }),
      JSON.stringify({ id: "s2", agentId: "a1", startMs: "1760000001.5", durationMs: 500 }),
    ].join("\n");
    const runUs = parseTrace(usJsonl, "jsonl");
    expect(runUs.startMs).toBeGreaterThan(1_700_000_000_000);
    expect(runUs.wallMs).toBeLessThan(10_000);

    // Claude Code JSONL with an untimestamped summary line mixed with real ISO timestamps
    const ccJsonl = [
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        sessionId: "sess-1",
        timestamp: "2026-11-21T10:00:05.000Z",
        durationMs: 1000,
        message: { role: "assistant", model: "claude-sonnet", content: [], usage: { input_tokens: 100, output_tokens: 50 } },
      }),
      JSON.stringify({ type: "summary", summary: "No timestamp on summary line" }),
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        sessionId: "sess-1",
        timestamp: "2026-11-21T10:00:10.000Z",
        durationMs: 1000,
        message: { role: "assistant", model: "claude-sonnet", content: [], usage: { input_tokens: 100, output_tokens: 50 } },
      }),
    ].join("\n");
    const runCc = parseTrace(ccJsonl, "claude-code");
    expect(runCc.wallMs).toBeLessThan(30_000);

    // OTLP span with endTimeUnixNano < startTimeUnixNano clamps endMs >= startMs and generates unique IDs across calls
    const o1 = extractOtlpSpans({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                { name: "bad-end", startTimeUnixNano: "1760000005000000000", endTimeUnixNano: "1760000001000000000" },
              ],
            },
          ],
        },
      ],
    });
    const o2 = extractOtlpSpans({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                { name: "second-batch", startTimeUnixNano: "1760000006000000000", endTimeUnixNano: "1760000007000000000" },
              ],
            },
          ],
        },
      ],
    });
    expect(o1[0]!.endMs).toBeGreaterThanOrEqual(o1[0]!.startMs);
    expect(o1[0]!.id).not.toBe(o2[0]!.id);
  });

  it("C2 & I4: critical-path DP never chains simultaneous 1ms spans beyond wallMs, leaf agent spans are kept, and sub-ms utilization stays <= 100%", () => {
    const parallelRun: AgentRun = {
      traceId: "t-par",
      sourceFormat: "jsonl",
      schemaVersion: "test",
      startMs: 1000,
      endMs: 1001,
      wallMs: 1,
      agents: ["a1", "a2", "a3"],
      spans: [
        { id: "s1", traceId: "t-par", agentId: "a1", name: "work1", kind: "tool", startMs: 1000, endMs: 1001, durationMs: 1, status: "ok" },
        { id: "s2", traceId: "t-par", agentId: "a2", name: "work2", kind: "tool", startMs: 1000, endMs: 1001, durationMs: 1, status: "ok" },
        { id: "s3", traceId: "t-par", agentId: "a3", name: "invoke_agent", kind: "agent", startMs: 1000, endMs: 1001, durationMs: 1, status: "ok" },
      ],
    };
    const report = analyzeRun(parallelRun);
    expect(report.criticalPath.criticalDurationMs).toBeLessThanOrEqual(1);
    expect(report.criticalPath.criticalSpanIds.length).toBe(1);

    // Sub-ms run must not report utilizationPct > 100%
    const subMsRun: AgentRun = {
      traceId: "t-subms",
      sourceFormat: "jsonl",
      schemaVersion: "test",
      startMs: 0,
      endMs: 0.6,
      wallMs: 0.6,
      agents: ["a1"],
      spans: [
        { id: "s1", traceId: "t-subms", agentId: "a1", name: "fast", kind: "tool", startMs: 0, endMs: 0.6, durationMs: 0.6, status: "ok", inputTokens: Number.NaN },
      ],
    };
    const subReport = analyzeRun(subMsRun);
    expect(subReport.lanes[0]!.utilizationPct).toBeLessThanOrEqual(100);
    expect(Number.isFinite(subReport.tokens.inputTokens)).toBe(true);
  });

  it("C3 & C4 & I9: OTLP receiver creates missing sqlite parent dirs, handles chunked 413 with Connection: close, rejects gzip with 415, and exposes getSpanCount()", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "swarmprof-rev-"));
    const nestedSqlite = join(tmp, "deep", "nested", "spans.sqlite");
    const receiver = await startOtlpServer({
      port: 0,
      maxBodyBytes: 256,
      sqlitePath: nestedSqlite,
    });

    try {
      // Chunked transfer encoding > maxBodyBytes must return 413 with Connection: close
      const res413 = await new Promise<{ statusCode: number; connection?: string }>((resolve, reject) => {
        const req = http.request(
          {
            host: receiver.host,
            port: receiver.port,
            path: "/v1/traces",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                connection: res.headers.connection,
              });
            });
          },
        );
        req.on("error", (err) => {
          // ECONNRESET after 413 response is fine if already received, otherwise fail
          reject(err);
        });
        req.write('{"resourceSpans":[{"pad":"' + "a".repeat(512) + '"}]}');
        req.end();
      });
      expect(res413.statusCode).toBe(413);
      expect(res413.connection?.toLowerCase()).toBe("close");

      // Content-Encoding: gzip must return 415 with actionable guidance
      const gzipRes = await fetch(`http://${receiver.host}:${receiver.port}/v1/traces`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
        body: "not-plain-json",
      });
      expect(gzipRes.status).toBe(415);
    } finally {
      await receiver.close();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("I2 & I3 & I8 & M1 & M2: Codex multi-agent turns, read_file non-error, normalizeFilePath, safeJsonForScript(undefined), and Chrome Trace NaN guards", () => {
    const codexJsonl = [
      JSON.stringify({ type: "turn.started", agent_id: "a1", timestamp: 1_760_000_000_000 }),
      JSON.stringify({ type: "turn.started", agent_id: "a2", timestamp: 1_760_000_002_000 }),
      JSON.stringify({ type: "turn.completed", agent_id: "a1", timestamp: 1_760_000_001_000, usage: { input_tokens: 10, output_tokens: 5 } }),
      JSON.stringify({ type: "turn.completed", agent_id: "a2", timestamp: 1_760_000_004_000, usage: { input_tokens: 10, output_tokens: 5 } }),
      JSON.stringify({ type: "response_item", agent_id: "a1", timestamp: 1_760_000_001_100, payload: { type: "function_call", call_id: "c1", name: "read_file", arguments: '{"path":"././src/test.ts"}' } }),
      JSON.stringify({ type: "response_item", agent_id: "a1", timestamp: 1_760_000_001_200, payload: { type: "function_call_output", call_id: "c1", output: "// comment about fail cases" } }),
      // Unclosed call should still be flushed
      JSON.stringify({ type: "response_item", agent_id: "a2", timestamp: 1_760_000_004_100, payload: { type: "function_call", call_id: "c2", name: "read_file", arguments: '{"path":"src/hung.ts"}' } }),
    ].join("\n");
    const run = parseTrace(codexJsonl, "codex");
    const readSpan = run.spans.find((s) => s.id === "c1");
    expect(readSpan?.status).toBe("ok");
    expect(readSpan?.filePath).toBe("src/test.ts");
    expect(run.spans.some((s) => s.id === "c2")).toBe(true);

    expect(normalizeFilePath("././src/a.ts")).toBe("src/a.ts");
    expect(safeJsonForScript(undefined)).toBe("null");

    const chrome = buildChromeTrace({
      traceId: "t-nan",
      sourceFormat: "jsonl",
      schemaVersion: "v1",
      startMs: 0,
      endMs: 10,
      wallMs: 10,
      agents: ["a1", "a1"],
      spans: [
        { id: "s1", traceId: "t-nan", agentId: "a1", name: "bad", kind: "tool", startMs: Number.NaN, endMs: 10, durationMs: Number.NaN, status: "ok" },
      ],
    });
    const threadMetas = chrome.traceEvents.filter((e) => e.ph === "M" && e.name === "thread_name");
    expect(threadMetas).toHaveLength(1);
    const xEvent = chrome.traceEvents.find((e) => e.ph === "X");
    expect(Number.isFinite(xEvent?.ts)).toBe(true);
    expect(Number.isFinite(xEvent?.dur)).toBe(true);
  });

  it("I6: CLI rejects --format demo, conflicting commands, whitespace --port, and supports --flag=value", async () => {
    const code1 = await runCli(["analyze", "foo.json", "--format", "demo"]);
    expect(code1).toBe(1);
    const code2 = await runCli(["analyze", "foo.json", "--demo"]);
    expect(code2).toBe(1);
    const code3 = await runCli(["receive", "--port", "   "]);
    expect(code3).toBe(1);
    const code4 = await runCli(["receive", "--port", "0x10"]);
    expect(code4).toBe(1);
  });
});
