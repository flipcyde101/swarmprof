import { describe, expect, it } from "vitest";
import { analyzeRun } from "../src/analyze/autopsy.js";
import { exportChromeTraceJson } from "../src/export/chrome-trace.js";
import { parseGenericJsonl, parseTrace } from "../src/ingest/parsers.js";
import type { AgentRun } from "../src/types.js";

const file = "src/a.ts";
const read = (agent: string, startMs: number, path = file) => ({
  id: agent, agent, startMs, durationMs: 10, tool: "Read", file: path, inputTokens: 100,
});
const edit = { id: "edit", tool: "Edit", file, startMs: 200, durationMs: 50 };

function jsonl(records: object[]) {
  return parseTrace(records.map((record) => JSON.stringify(record)).join("\n"));
}

function duplicateIds(run: AgentRun) {
  return analyzeRun(run).findings.filter((f) => f.kind === "DUPLICATE_READ").map((f) => f.spanIds);
}

function checkBoundary(run: AgentRun, changed: boolean) {
  const expected = changed ? [] : [["A", "B"]];
  expect(duplicateIds(run)).toEqual(expected);
  const restored = parseTrace(exportChromeTraceJson(run));
  expect(duplicateIds(restored)).toEqual(expected);
  const outcomes = (r: AgentRun) => r.spans.map((s) => [s.id, s.status, s.attributes?.["swarm.incomplete"]]);
  expect(outcomes(restored)).toEqual(outcomes(run));
}

function openCodeRead(agentId: string, start: number, filePath = file) {
  return {
    agentId, part: { type: "tool", tool: "read_file", callID: agentId, state: {
      status: "completed", input: { filePath }, time: { start, end: start + 10 }, output: "test",
    } },
  };
}

function claudeTool(id: string, name: string, timestamp: number, input: object, result?: object) {
  return [
    { type: "assistant", agentId: id, timestamp, message: { content: [
      { type: "tool_use", id, name, input },
    ] } },
    ...(result ? [{ type: "user", timestamp: timestamp + 10, message: { content: [
      { type: "tool_result", tool_use_id: id, ...result },
    ] } }] : []),
  ];
}

describe("edit outcomes", () => {
  it.each([
    ["declined", "cancelled"], ["rejected", "cancelled"], ["canceled", "cancelled"],
    ["cancelled", "cancelled"], ["failed", "error"], ["error", "error"],
    ["in_progress", "incomplete"], ["pending", "incomplete"], ["running", "incomplete"],
    ["requested", "incomplete"], ["unknown", "incomplete"], ["completed", "ok"],
    ["success", "ok"], ["ok", "ok"], [undefined, "ok"],
  ])("classifies generic status %s before and after Chrome export", (status, expected) => {
    const run = parseGenericJsonl([read("A", 0), { ...edit, status }, read("B", 1000)]);
    checkBoundary(run, expected === "ok");
    expect(run.spans[1]?.status).toBe(expected === "incomplete" ? "ok" : expected);
    expect(run.spans[1]?.attributes?.["swarm.incomplete"] === true).toBe(expected === "incomplete");
  });

  it("keeps a start without a result distinct from a finished generic span", () => {
    const run = parseGenericJsonl([read("A", 0), { ...edit, durationMs: undefined }, read("B", 1000)]);
    checkBoundary(run, false);
    expect(run.spans[1]?.attributes?.["swarm.incomplete"]).toBe(true);
  });

  it.each([
    { type: "item.completed", timestamp: 300, item: { id: "e", type: "edit", path: file, status: "declined" } },
    { type: "item.started", timestamp: 200, item: { id: "e", type: "edit", path: file, status: "completed" } },
    { part: { type: "tool", tool: "edit", state: { input: { filePath: file }, status: "in_progress", time: { start: 200 } } } },
    { part: { type: "tool", tool: "edit", state: { input: { filePath: file }, time: { start: 200 } } } },
  ])("keeps duplicates for an unconfirmed Codex or OpenCode edit %j", (event) => {
    checkBoundary(jsonl([openCodeRead("A", 0), event, openCodeRead("B", 1000)]), false);
  });

  it.each([undefined, { status: "canceled" }, { is_error: true }, { status: "completed" }])(
    "uses the matched function output %j, never the request, to confirm an edit", (result) => {
      const call = { type: "response_item", timestamp: 200, payload: {
        type: "function_call", call_id: "e", name: "Edit", arguments: JSON.stringify({ path: file }),
      } };
      const outputs = result ? [{ type: "response_item", timestamp: 300, payload: {
        type: "function_call_output", call_id: "e", output: "test", ...result,
      } }] : [];
      checkBoundary(jsonl([openCodeRead("A", 0), call, ...outputs, openCodeRead("B", 1000)]),
        result?.status === "completed");
    },
  );

  it("respects a rejected Claude tool_result even without is_error", () => {
    checkBoundary(jsonl([
      ...claudeTool("A", "Read", 100, { file_path: file }, {}),
      ...claudeTool("edit", "Edit", 200, { file_path: file }, { status: "rejected" }),
      ...claudeTool("B", "Read", 1000, { file_path: file }, {}),
    ]), false);
  });

  it("does not treat an OTLP start without an end as a completed edit", () => {
    const spans = ["Read", "Edit", "Read"].map((toolName, i) => ({
      spanId: ["A", "edit", "B"][i], startTimeUnixNano: i * 100000000,
      endTimeUnixNano: i === 1 ? undefined : i * 100000000 + 10000000,
      attributes: [
        { key: "gen_ai.agent.name", value: { stringValue: String(i) } },
        { key: "gen_ai.tool.name", value: { stringValue: toolName } },
        { key: "file.path", value: { stringValue: file } },
      ],
    }));
    checkBoundary(parseTrace(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] })), false);
  });

  it.each(["X", "B"])("honors Chrome %s event status including end args", (ph) => {
    const args = { toolName: "Edit", filePath: file };
    const events = ph === "X"
      ? [{ ph, ts: 200000, dur: 50000, args: { ...args, status: "canceled" } }]
      : [{ ph, ts: 200000, args }, { ph: "E", ts: 250000, args: { status: "in_progress" } }];
    const reads = ["A", "B"].map((agentId, i) => ({
      ph: "X", ts: i * 1000000, dur: 10000, args: { toolName: "Read", filePath: file, spanId: agentId, agentId },
    }));
    checkBoundary(parseTrace(JSON.stringify({ traceEvents: [...reads, ...events] })), false);
  });
});
