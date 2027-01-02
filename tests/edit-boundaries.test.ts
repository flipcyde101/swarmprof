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

describe("edit tools", () => {
  const editor = "str_replace_based_edit_tool";

  it.each(["create", "insert", "str_replace"])("splits reads after a successful Claude 4 %s", (command) => {
    const run = jsonl([
      ...claudeTool("A", "Read", 100, { path: file }, { tokens: 100 }),
      ...claudeTool("edit", editor, 200, { path: file, command }, { tokens: 37 })
        .map((record) => ({ ...record, agentId: "X" })),
      ...claudeTool("B", "Read", 210, { path: file }, { tokens: 100 }),
    ]);
    for (const trace of [run, parseTrace(exportChromeTraceJson(run))]) {
      expect(analyzeRun(trace).tokens).toMatchObject({ totalTokens: 237, wastedDuplicateReadTokens: 0 });
      expect(duplicateIds(trace)).toEqual([]);
      expect(trace.spans.find((span) => span.id === "edit")).toMatchObject({
        kind: "tool", toolName: editor, command, filePath: file, agentId: "X", inputTokens: 37,
      });
    }
  });

  it.each([
    { command: "view" }, { command: "undo_edit" }, { command: "preview" }, { command: undefined },
    { tool: editor + "_info" }, { file: "src/b.ts" }, { status: "error" }, { status: "running" },
    { status: "rejected" }, { durationMs: undefined }, { durationMs: 801 },
  ])("preserves duplicates without a completed same-file mutation %j", (change) => {
    const operation = { ...edit, tool: editor, command: "insert", ...change };
    const run = parseGenericJsonl([read("A", 0), operation, read("B", 1000)]);
    expect(analyzeRun(run).tokens.wastedDuplicateReadTokens).toBe(100);
    checkBoundary(run, false);
  });

  it("distinguishes editor commands from shell commands in generic and OTLP spans", () => {
    const tools = [editor, "str_replace_editor", "bash"];
    const generic = parseGenericJsonl(tools.map((tool, i) => ({ ...edit, id: String(i), tool, command: "insert" })));
    const spans = tools.map((tool, i) => ({
      spanId: String(i), startTimeUnixNano: 0, endTimeUnixNano: 10000000,
      attributes: [
        { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
        { key: "gen_ai.tool.name", value: { stringValue: tool } },
        { key: "tool.command", value: { stringValue: "insert" } },
      ],
    }));
    const otlp = parseTrace(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] }));
    for (const trace of [generic, otlp]) {
      expect(trace.spans.map((span) => span.kind)).toEqual(["tool", "tool", "command"]);
    }
  });

  it.each([
    ["str_replace_editor", { path: file, command: "str_replace", old_str: "a", new_str: "b" }],
    ["search_replace", { target_file: file, old_string: "a", new_string: "b" }],
    ["NotebookEdit", { notebook_path: "./demo.ipynb", cell_id: "cell-1", new_source: "x = 1" }],
  ] as const)("uses the successful Claude %s result and its target", (tool, input) => {
    const path = tool === "NotebookEdit" ? "demo.ipynb" : file;
    for (const result of [{ is_error: false }, { is_error: true }, { status: "canceled" }, undefined]) {
      const run = jsonl([
        ...claudeTool("A", "Read", 100, { file_path: path }, {}),
        ...claudeTool("edit", tool, 200, input, result),
        ...claudeTool("B", "Read", 1000, { file_path: path }, {}),
      ]);
      checkBoundary(run, result?.is_error === false);
    }
  });

  it.each(["view", "read", "preview", undefined, "str_replace", "insert", "create", "undo_edit"])(
    "only treats known str_replace_editor mutations as writes (%s)", (command) => {
      const run = parseGenericJsonl([read("A", 0), { ...edit, tool: "str_replace_editor", command }, read("B", 1000)]);
      checkBoundary(run, ["str_replace", "insert", "create", "undo_edit"].includes(command ?? ""));
    },
  );

  it.each([
    { tool: "search_replace_preview" }, { tool: "NotebookEditor" }, { tool: "file_change_summary" },
    { tool: "str_replace_editor_info", command: "insert" }, { tool: "search_replace", file: "src/b.ts" },
    { tool: "search_replace", status: "running" },
  ])("ignores unrelated or unfinished operations %j", (change) => {
    checkBoundary(parseGenericJsonl([read("A", 0), { ...edit, ...change }, read("B", 1000)]), false);
  });

  it("uses the OpenCode search_replace target and completion time", () => {
    const part = { type: "tool", tool: "search_replace", state: {
      input: { target_file: file }, status: "completed", time: { start: 200, end: 500 },
    } };
    for (const start of [400, 500]) {
      checkBoundary(jsonl([openCodeRead("B", start), { part }, openCodeRead("A", 0)]), start === 500);
    }
  });

  const patch = {
    id: "patch", type: "file_change", status: "completed", tokens: 42,
    changes: [{ path: "./src\\a.ts", kind: "update" }, { path: "b.ts", kind: "add" }],
  };

  it("splits only successful files in a single Codex patch without multiplying spans or tokens", () => {
    const changes = [
      ...patch.changes, { path: "c.ts", kind: "delete", status: "completed" },
      ...["failed", "canceled", "in_progress", "declined"].map((status) => ({ path: status, kind: "update", status })),
      { path: "view", kind: "view" }, { path: "src/a.ts", kind: "update" },
    ];
    const paths = [file, "b.ts", "c.ts", "failed", "canceled", "in_progress", "declined", "view", "other"];
    const reads = paths.flatMap((path) => [openCodeRead("A", 0, path), openCodeRead("B", 1000, path)]);
    const run = jsonl([...reads, { type: "item.completed", timestamp: 500, item: { ...patch, changes } }]);
    for (const r of [run, parseTrace(exportChromeTraceJson(run))]) {
      expect(r.spans).toHaveLength(reads.length + 1);
      const report = analyzeRun(r);
      expect(report.tokens.inputTokens).toBe(42 + reads.length);
      const duplicates = report.findings.filter((f) => f.kind === "DUPLICATE_READ");
      expect(duplicates.map((f) => f.filePath).sort()).toEqual(paths.slice(3).sort());
    }
  });

  it.each(["failed", "canceled", "in_progress", "rejected", "started"])(
    "does not let a child change override a %s patch", (status) => {
      const event = {
        type: status === "started" ? "item.started" : "item.completed", timestamp: 200,
        item: { ...patch, status, changes: [{ path: file, kind: "update", status: "completed" }] },
      };
      checkBoundary(jsonl([openCodeRead("A", 0), event, openCodeRead("B", 1000)]), false);
    },
  );

  it("keeps local IDs distinct across agents and deduplicates replayed reads around a patch", () => {
    const first = openCodeRead("A", 0);
    const second = openCodeRead("B", 400);
    second.part.callID = "A";
    const event = { type: "item.completed", timestamp: 500, item: patch };
    const run = jsonl([openCodeRead("C", 500), second, first, event, second, event]);
    run.spans.reverse();
    expect(duplicateIds(run)).toEqual([["A", "A"]]);
    expect(analyzeRun(run).tokens.wastedDuplicateReadTokens).toBe(1);
  });

  it("matches simultaneous Codex function calls by agent even when call IDs collide", () => {
    const call = (agent_id: string, path: string) => ({
      type: "response_item", agent_id, timestamp: 200, payload: {
        type: "function_call", call_id: "local", name: "search_replace", arguments: JSON.stringify({ path }),
      },
    });
    const output = (agent_id: string, is_error: boolean) => ({
      type: "response_item", agent_id, timestamp: 400, payload: {
        type: "function_call_output", call_id: "local", is_error, output: "test",
      },
    });
    const events = [call("X", file), call("Y", "other"), output("X", false), output("Y", true)];
    for (const path of [file, "other"]) {
      checkBoundary(jsonl([openCodeRead("A", 0, path), ...events, openCodeRead("B", 1000, path)]), path === file);
    }
  });
});
