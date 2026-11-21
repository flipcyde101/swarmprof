import { describe, expect, it } from "vitest";
import {
  PARSER_VERSIONS,
  detectTraceFormat,
  normalizeFilePath,
  parseTrace,
} from "../src/ingest/parsers.js";

describe("parsers", () => {
  it("parses OpenTelemetry gen_ai.* OTLP/JSON resourceSpans", () => {
    const otlpPayload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "swarm-runner" } },
              { key: "gen_ai.agent.name", value: { stringValue: "backend-dev" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "trace-otlp-1",
                  spanId: "span-llm-1",
                  name: "chat claude-sonnet-4",
                  startTimeUnixNano: "1763750000000000000",
                  endTimeUnixNano: "1763750004500000000",
                  attributes: [
                    { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
                    { key: "gen_ai.request.model", value: { stringValue: "claude-sonnet-4" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: "4100" } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: 950 } },
                    { key: "gen_ai.usage.cache_read_input_tokens", value: { intValue: 1200 } },
                  ],
                  status: { code: 1 },
                },
                {
                  traceId: "trace-otlp-1",
                  spanId: "span-tool-2",
                  parentSpanId: "span-llm-1",
                  name: "execute_tool read_file",
                  startTimeUnixNano: "1763750004500000000",
                  endTimeUnixNano: "1763750005750000000",
                  attributes: [
                    { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
                    { key: "gen_ai.tool.name", value: { stringValue: "read_file" } },
                    {
                      key: "gen_ai.tool.arguments",
                      value: { stringValue: JSON.stringify({ file_path: "./src\\schema.ts" }) },
                    },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: 3200 } },
                  ],
                  status: { code: 1 },
                },
                {
                  traceId: "trace-otlp-1",
                  spanId: "span-cmd-3",
                  parentSpanId: "span-tool-2",
                  name: "bash: tsc --noEmit",
                  startTimeUnixNano: "1763750005750000000",
                  endTimeUnixNano: "1763750009750000000",
                  attributes: [
                    { key: "gen_ai.agent.name", value: { stringValue: "subagent-tester" } },
                    { key: "process.command_line", value: { stringValue: "tsc --noEmit" } },
                  ],
                  status: { code: 2, message: "TS2345 type mismatch" },
                },
              ],
            },
          ],
        },
      ],
    };

    const raw = JSON.stringify(otlpPayload);
    expect(detectTraceFormat(raw)).toBe("otlp");

    const run = parseTrace(raw);
    expect(run.sourceFormat).toBe("otlp");
    expect(run.schemaVersion).toBe(PARSER_VERSIONS.otlp);
    expect(run.traceId).toBe("trace-otlp-1");
    expect(run.wallMs).toBeCloseTo(9750, 0);
    expect(run.agents).toEqual(["backend-dev", "subagent-tester"]);
    expect(run.spans).toHaveLength(3);

    const llm = run.spans[0]!;
    expect(llm.kind).toBe("llm");
    expect(llm.model).toBe("claude-sonnet-4");
    expect(llm.inputTokens).toBe(4100);
    expect(llm.outputTokens).toBe(950);
    expect(llm.cachedTokens).toBe(1200);

    const tool = run.spans[1]!;
    expect(tool.kind).toBe("tool");
    expect(tool.filePath).toBe("src/schema.ts");
    expect(tool.durationMs).toBeCloseTo(1250, 0);

    const cmd = run.spans[2]!;
    expect(cmd.kind).toBe("command");
    expect(cmd.status).toBe("error");
    expect(cmd.errorMessage).toBe("TS2345 type mismatch");
  });

  it("parses Claude Code JSONL transcripts with parent and sidechain subagent tool calls", () => {
    const lines = [
      JSON.stringify({
        type: "assistant",
        uuid: "u-1",
        sessionId: "sess-abc12345",
        isSidechain: false,
        timestamp: "2026-05-01T10:00:02.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4",
          usage: { input_tokens: 2000, output_tokens: 400, cache_read_input_tokens: 500 },
          content: [
            {
              type: "tool_use",
              id: "tu-1",
              name: "Read",
              input: { file_path: "src/schema.ts" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-2",
        parentUuid: "u-1",
        sessionId: "sess-abc12345",
        isSidechain: false,
        timestamp: "2026-05-01T10:00:03.500Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-1",
              content: "x".repeat(4000),
              is_error: false,
            },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "u-3",
        sessionId: "sess-abc12345",
        isSidechain: true,
        agentId: "subagent-tester",
        timestamp: "2026-05-01T10:00:04.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4",
          usage: { input_tokens: 1800, output_tokens: 300 },
          content: [
            {
              type: "tool_use",
              id: "tu-2",
              name: "Bash",
              input: { command: "tsc --noEmit" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-4",
        parentUuid: "u-3",
        sessionId: "sess-abc12345",
        isSidechain: true,
        agentId: "subagent-tester",
        timestamp: "2026-05-01T10:00:08.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-2",
              content: "error TS2345: Argument mismatch\nmore lines",
              is_error: true,
            },
          ],
        },
      }),
    ].join("\n");

    expect(detectTraceFormat(lines)).toBe("claude-code");
    const run = parseTrace(lines);
    expect(run.sourceFormat).toBe("claude-code");
    expect(run.schemaVersion).toBe(PARSER_VERSIONS["claude-code"]);
    expect(run.agents).toEqual(["main", "subagent-tester"]);

    const readSpan = run.spans.find((s) => s.id === "tu-1");
    expect(readSpan).toBeDefined();
    expect(readSpan?.filePath).toBe("src/schema.ts");
    expect(readSpan?.durationMs).toBe(1500);
    expect(readSpan?.inputTokens).toBe(1000);

    const bashSpan = run.spans.find((s) => s.id === "tu-2");
    expect(bashSpan).toBeDefined();
    expect(bashSpan?.status).toBe("error");
    expect(bashSpan?.command).toBe("tsc --noEmit");
    expect(bashSpan?.errorMessage).toContain("error TS2345");
    expect(bashSpan?.durationMs).toBe(4000);
  });

  it("parses Codex CLI JSONL and OpenCode JSONL traces", () => {
    const codexLines = [
      JSON.stringify({
        type: "turn.started",
        thread_id: "codex-thread-9",
        agent_id: "codex-worker",
        timestamp: "2026-05-01T12:00:00.000Z",
      }),
      JSON.stringify({
        type: "item.started",
        thread_id: "codex-thread-9",
        agent_id: "codex-worker",
        timestamp: "2026-05-01T12:00:01.000Z",
        item: { id: "cmd-1", type: "command_execution", command: "npm test" },
      }),
      JSON.stringify({
        type: "item.completed",
        thread_id: "codex-thread-9",
        agent_id: "codex-worker",
        timestamp: "2026-05-01T12:00:05.000Z",
        item: {
          id: "cmd-1",
          type: "command_execution",
          command: "npm test",
          exit_code: 1,
          stderr: "FAIL tests/app.test.ts",
        },
      }),
      JSON.stringify({
        type: "turn.completed",
        thread_id: "codex-thread-9",
        agent_id: "codex-worker",
        model: "gpt-5-codex",
        timestamp: "2026-05-01T12:00:06.000Z",
        usage: { input_tokens: 5100, cached_input_tokens: 2000, output_tokens: 800 },
      }),
      JSON.stringify({
        sessionID: "codex-thread-9",
        agentId: "opencode-helper",
        part: {
          type: "tool",
          callID: "oc-read-1",
          tool: "read_file",
          state: {
            status: "completed",
            input: { filePath: "src/config.ts" },
            output: "export const cfg = {};",
            time: {
              start: Date.parse("2026-05-01T12:00:02.000Z"),
              end: Date.parse("2026-05-01T12:00:02.800Z"),
            },
          },
        },
      }),
    ].join("\n");

    expect(detectTraceFormat(codexLines)).toBe("codex");
    const run = parseTrace(codexLines);
    expect(run.sourceFormat).toBe("codex");
    expect(run.traceId).toBe("codex-thread-9");
    expect(run.agents).toEqual(["codex-worker", "opencode-helper"]);

    const cmd = run.spans.find((s) => s.id === "cmd-1");
    expect(cmd?.status).toBe("error");
    expect(cmd?.durationMs).toBe(4000);
    expect(cmd?.errorMessage).toBe("FAIL tests/app.test.ts");

    const oc = run.spans.find((s) => s.id === "oc-read-1");
    expect(oc?.filePath).toBe("src/config.ts");
    expect(oc?.durationMs).toBe(800);
  });

  it("parses Chrome Trace JSON and generic JSONL fallback", () => {
    const chromeJson = JSON.stringify({
      traceEvents: [
        { name: "thread_name", ph: "M", pid: 1, tid: 1, args: { name: "alpha" } },
        { name: "read_file a.ts", cat: "tool", ph: "X", pid: 1, tid: 1, ts: 0, dur: 1500000, args: { filePath: "a.ts", toolName: "read_file", inputTokens: 1200 } },
        { name: "run build", cat: "command", ph: "B", pid: 1, tid: 1, ts: 1500000, args: { command: "npm run build" } },
        { name: "run build", cat: "command", ph: "E", pid: 1, tid: 1, ts: 3500000 },
      ],
    });
    expect(detectTraceFormat(chromeJson)).toBe("chrome-trace");
    const ctRun = parseTrace(chromeJson);
    expect(ctRun.spans).toHaveLength(2);
    expect(ctRun.agents).toEqual(["alpha"]);
    expect(ctRun.wallMs).toBe(3500);

    const genericJsonl = [
      JSON.stringify({ id: "g1", agent: "worker-1", name: "read_file x.ts", tool: "read_file", file: "x.ts", startMs: 100, durationMs: 500, inputTokens: 900 }),
      JSON.stringify({ id: "g2", agent: "worker-2", name: "cmd", command: "pytest", startMs: 200, endMs: 1200, error: "AssertionError" }),
    ].join("\n");
    expect(detectTraceFormat(genericJsonl)).toBe("jsonl");
    const gRun = parseTrace(genericJsonl);
    expect(gRun.spans).toHaveLength(2);
    expect(gRun.spans[1]?.status).toBe("error");
    expect(normalizeFilePath(".\\src\\\\a\\b.ts")).toBe("src/a/b.ts");
  });

  it("throws descriptive errors on empty or malformed JSONL", () => {
    expect(() => parseTrace("   ")).toThrow(/empty/i);
    expect(() => parseTrace("{not valid json}\n")).toThrow(/line 1/i);
  });
});
