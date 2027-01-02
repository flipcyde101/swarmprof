import { describe, expect, it } from "vitest";
import { analyzeRun } from "../src/analyze/autopsy.js";
import { exportChromeTraceJson } from "../src/export/chrome-trace.js";
import { parseTrace } from "../src/ingest/parsers.js";

function call(agentId?: string, path = "a.ts", input: object = {}, name = "Edit", id = "edit") {
  return {
    type: "assistant", agentId, uuid: `request-${path}-${id}`,
    message: { content: [{ type: "tool_use", id, name, input: { path, ...input } }] },
  };
}

function result(agentId?: string, fields: object = {}, id = "edit") {
  return {
    type: "user", agentId,
    message: { content: [{ type: "tool_result", tool_use_id: id, tokens: 37, ...fields }] },
  };
}

function traces(events: object[], sessionId: string | null = "session-1") {
  const run = parseTrace(events.map((event, i) =>
    JSON.stringify({ sessionId, timestamp: 1000 + i * 100, ...event })).join("\n"));
  expect(run.sourceFormat).toBe("claude-code");
  return [run, parseTrace(exportChromeTraceJson(run))];
}

function read(agent: string) {
  return [call(agent, "a.ts", {}, "Read", agent), result(agent, { tokens: 100 }, agent)];
}

describe("Claude tool results", () => {
  it.each([
    [{}, "ok", 0],
    [{ is_error: true }, "error", 100],
    [{ status: "rejected" }, "cancelled", 100],
    [{ status: "unknown" }, "ok", 100],
  ] as const)("accounts for a named result %j once on the original unnamed call", (fields, status, waste) => {
    const receipt = result("X", fields);
    const events = [...read("A"), call(), receipt, receipt, ...read("B")];
    for (const run of traces(events)) {
      const report = analyzeRun(run);
      expect(report.tokens).toMatchObject({ totalTokens: 237, wastedDuplicateReadTokens: waste });
      expect(report.findings.filter((f) => f.kind === "DUPLICATE_READ")).toHaveLength(waste ? 1 : 0);
      expect(report.lanes.find((lane) => lane.agentId === "main")?.totalTokens).toBe(37);
      expect(run.agents).not.toContain("X");
      const edits = run.spans.filter((s) => s.id === "edit");
      expect(edits).toMatchObject([{
        agentId: "main", parentId: "request-a.ts-edit", traceId: "session-1", filePath: "a.ts",
        durationMs: 100, inputTokens: 37, status, attributes: { "swarm.result_agent_id": "X" },
      }]);
      expect(edits[0]?.attributes?.["swarm.incomplete"] === true).toBe("status" in fields && fields.status === "unknown");
    }
  });

  it.each([
    [call("X"), result(), "X", 37],
    [call(), result(), "main", 37],
    [call(), result("main"), "main", 37],
    [call(), { ...result(), subagentName: "X" }, "main", 37],
    [call(undefined, "a.ts", { tokens: 9 }), result("X"), "main", 9],
    [call(), { ...result(undefined, { tokens: undefined, content: "abcdefgh" }), agent_name: "X" }, "main", 2],
  ] as const)("supports unique file-local matches and token precedence %#", (request, receipt, lane, tokens) => {
    for (const run of traces([request, receipt], null)) {
      expect(run.spans.find((s) => s.id === "edit")).toMatchObject({ agentId: lane, inputTokens: tokens, durationMs: 100 });
    }
  });

  it.each([true, false])("uses the Claude 4 editor result when is_error is %s", (is_error) => {
    const edit = call(undefined, "a.ts", { command: "insert" }, "str_replace_based_edit_tool");
    for (const run of traces([...read("A"), edit, result("X", { is_error }), ...read("B")])) {
      expect(analyzeRun(run).tokens).toMatchObject({
        totalTokens: 237, wastedDuplicateReadTokens: is_error ? 100 : 0,
      });
    }
  });

  it.each([
    [call("X"), result("Y")],
    [call("main"), result("X")],
    [call(), result("X"), result("Y")],
    [call(), result("X"), result("X", { is_error: true })],
    [call("X"), result("X"), result("X", { tokens: 51 })],
    [call(), call("Y", "b.ts"), result("X")],
    [call("X"), call("Y", "b.ts"), result()],
    [call(), call(undefined, "b.ts"), result()],
    [call("X"), call("X", "b.ts"), result("X")],
    [call("X"), { ...result("X"), sessionId: "session-2" }],
    [call(), { ...result("X"), sessionId: undefined }],
    [{ ...call(), sessionId: undefined }, result("X")],
    [{ ...call(), isSidechain: true }, result("X")],
    [call(), { ...result("X"), timestamp: 900 }],
    [result("X"), call()],
    [call(), result("main"), result("X")],
    [call("X"), call("Y", "b.ts"), { ...result("X"), uuid: "r" }, { ...result("Y"), uuid: "r" }],
    [{ ...call(), sessionId: undefined }, { ...result("X"), sessionId: undefined }, result("Y")],
    [call(undefined, "a.ts", {}, "Edit", ""), result("main", {}, "request-a.ts--tool-1")],
  ])("leaves conflicting or ambiguous calls incomplete %#", (...events) => {
    for (const run of traces(events)) {
      const edits = run.spans.filter((s) => s.toolName === "Edit");
      expect(edits).toHaveLength(events.filter((event) => event.type === "assistant").length);
      for (const edit of edits) {
        expect(edit.attributes?.["swarm.incomplete"]).toBe(true);
        expect(edit.inputTokens).toBeUndefined();
      }
    }
  });

  it.each(["X", "main"])("reserves a repeated result for explicit %s alongside an anonymous call", (agent) => {
    for (const run of traces([call(), call(agent, "b.ts"), result(agent), result(agent)])) {
      expect(run.spans.filter((s) => s.id === "edit")).toMatchObject([
        { filePath: "a.ts", attributes: { "swarm.incomplete": true } },
        { filePath: "b.ts", agentId: agent, inputTokens: 37 },
      ]);
      expect(analyzeRun(run).tokens.totalTokens).toBe(37);
    }
  });

  it("prefers a later exact result over an earlier anonymous or mismatched result", () => {
    for (const run of traces([call("X"), result(), result("Y"), result("X", { tokens: 51 })])) {
      expect(run.spans.find((s) => s.id === "edit")).toMatchObject({ agentId: "X", inputTokens: 51, durationMs: 300 });
    }
  });

  it.each([
    { agentId: "Y", sessionId: "session-1" },
    { agentId: "X", sessionId: "session-2" },
  ])("keeps concurrent local IDs separate for %j", (scope) => {
    const events = [
      call("X"), { ...call("X", "b.ts"), ...scope },
      { ...result("X", { is_error: true, tokens: 51 }), ...scope }, result("X"),
    ];
    for (const run of traces(events)) {
      expect(run.spans.filter((s) => s.id === "edit")).toMatchObject([
        { traceId: "session-1", filePath: "a.ts", agentId: "X", inputTokens: 37, status: "ok", durationMs: 300 },
        { traceId: scope.sessionId, filePath: "b.ts", agentId: scope.agentId, inputTokens: 51, status: "error", durationMs: 100 },
      ]);
      expect(analyzeRun(run).tokens.totalTokens).toBe(88);
    }
  });

  it("keeps identical output from separate agents when both identities match", () => {
    for (const run of traces([call("X"), call("Y", "b.ts"), result("X"), result("Y")])) {
      expect(analyzeRun(run).tokens.totalTokens).toBe(74);
    }
  });

  it("does not consume an anonymous result again after ID reuse", () => {
    const receipt = { ...result(), uuid: "response", timestamp: 1100 };
    for (const run of traces([call("X"), receipt, call("Y", "b.ts"), receipt])) {
      expect(run.spans.filter((s) => s.id === "edit")).toMatchObject([
        { agentId: "X", inputTokens: 37 },
        { agentId: "Y", attributes: { "swarm.incomplete": true } },
      ]);
      expect(analyzeRun(run).tokens.totalTokens).toBe(37);
    }
  });
});
