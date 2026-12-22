import { describe, expect, it } from "vitest";
import { analyzeRun } from "../src/analyze/autopsy.js";
import { createDemoRun } from "../src/demo/fixture.js";
import { exportChromeTraceJson } from "../src/export/chrome-trace.js";
import { parseGenericJsonl, parseTrace } from "../src/ingest/parsers.js";
import type { AgentRun } from "../src/types.js";

describe("autopsy analyzer", () => {
  it("diagnoses demo fixture with >50% critical path bottleneck, duplicate schema reads, and 5x tsc retry loop", () => {
    const run = createDemoRun();
    const report = analyzeRun(run);

    expect(report.wallMs).toBe(120000);
    expect(report.lanes).toHaveLength(4);
    expect(report.errorCount).toBe(5);

    // Critical path: subagent-tester blocks >50% of wall time
    expect(report.criticalPath.bottleneckAgentId).toBe("subagent-tester");
    expect(report.criticalPath.bottleneckPct).toBeGreaterThan(50);
    const critFinding = report.findings.find((f) => f.kind === "CRITICAL_PATH");
    expect(critFinding).toBeDefined();
    expect(critFinding?.severity).toBe("critical");
    expect(critFinding?.agentIds).toEqual(["subagent-tester"]);

    // Duplicate reads of src/schema.ts across 3 subagents -> 2 redundant reads = 8,400 wasted tokens
    const schemaDup = report.findings.find(
      (f) => f.kind === "DUPLICATE_READ" && f.filePath === "src/schema.ts",
    );
    expect(schemaDup).toBeDefined();
    expect(schemaDup?.occurrences).toBe(3);
    expect(schemaDup?.agentIds).toHaveLength(3);
    expect(schemaDup?.wastedTokens).toBe(8400);

    // 5x identical tsc --noEmit failure loop
    const retryFinding = report.findings.find((f) => f.kind === "RETRY_LOOP");
    expect(retryFinding).toBeDefined();
    expect(retryFinding?.severity).toBe("critical");
    expect(retryFinding?.occurrences).toBe(5);
    expect(retryFinding?.agentIds).toEqual(["subagent-tester"]);
    expect(retryFinding?.errorSignature).toContain("TS2345");

    // Idle wait finding present due to imbalanced lanes
    const idleFinding = report.findings.find((f) => f.kind === "IDLE_WAIT");
    expect(idleFinding).toBeDefined();
    expect(report.concurrency.peakConcurrency).toBe(3);
    expect(report.concurrency.averageConcurrency).toBeGreaterThan(1);
    expect(report.concurrency.averageConcurrency).toBeLessThan(2.5);
  });

  it("computes exact sweep-line concurrency and ignores container agent wrapper spans", () => {
    const run: AgentRun = {
      traceId: "conc-test",
      sourceFormat: "jsonl",
      schemaVersion: "generic-jsonl/v1",
      startMs: 0,
      endMs: 10000,
      wallMs: 10000,
      agents: ["coord", "worker-a", "worker-b"],
      spans: [
        // Container wrapper across full duration should NOT steal critical path or active concurrency
        {
          id: "wrap",
          traceId: "conc-test",
          agentId: "coord",
          name: "coordinator session",
          kind: "agent",
          startMs: 0,
          endMs: 10000,
          durationMs: 10000,
          status: "ok",
        },
        {
          id: "c1",
          traceId: "conc-test",
          parentId: "wrap",
          agentId: "coord",
          name: "plan",
          kind: "llm",
          startMs: 0,
          endMs: 1000,
          durationMs: 1000,
          status: "ok",
        },
        {
          id: "a1",
          traceId: "conc-test",
          parentId: "wrap",
          agentId: "worker-a",
          name: "fast work",
          kind: "tool",
          startMs: 1000,
          endMs: 3000,
          durationMs: 2000,
          status: "ok",
        },
        {
          id: "b1",
          traceId: "conc-test",
          parentId: "wrap",
          agentId: "worker-b",
          name: "slow work",
          kind: "command",
          startMs: 1000,
          endMs: 9000,
          durationMs: 8000,
          status: "ok",
        },
        {
          id: "c2",
          traceId: "conc-test",
          parentId: "wrap",
          agentId: "coord",
          name: "finish",
          kind: "llm",
          startMs: 9000,
          endMs: 10000,
          durationMs: 1000,
          status: "ok",
        },
      ],
    };

    const report = analyzeRun(run);
    // Active total = coord(2000) + worker-a(2000) + worker-b(8000) = 12000ms over 10000ms wall => avg 1.2x
    expect(report.concurrency.totalActiveMs).toBe(12000);
    expect(report.concurrency.averageConcurrency).toBe(1.2);
    expect(report.concurrency.peakConcurrency).toBe(2);
    expect(report.concurrency.parallelEfficiencyPct).toBe(40);
    expect(report.criticalPath.bottleneckAgentId).toBe("worker-b");
    expect(report.criticalPath.bottleneckPct).toBe(80);
  });

  it("detects 6x identical failure retry loop and ignores distinct errors", () => {
    const spans = Array.from({ length: 6 }, (_, idx) => ({
      id: `fail-${idx + 1}`,
      traceId: "retry-6x",
      agentId: "fixer",
      name: "bash: tsc --noEmit",
      kind: "command" as const,
      startMs: idx * 2000,
      endMs: idx * 2000 + 1500,
      durationMs: 1500,
      status: "error" as const,
      toolName: "bash",
      command: "tsc --noEmit",
      errorMessage: "error TS2304: Cannot find name 'SessionToken'",
      inputTokens: 1000,
      outputTokens: 100,
    }));
    // Add two distinct errors that should NOT be flagged as a retry loop
    spans.push(
      {
        id: "other-1",
        traceId: "retry-6x",
        agentId: "fixer",
        name: "bash: eslint",
        kind: "command",
        startMs: 12000,
        endMs: 12500,
        durationMs: 500,
        status: "error",
        toolName: "bash",
        command: "eslint",
        errorMessage: "no-unused-vars",
        inputTokens: 200,
        outputTokens: 50,
      },
      {
        id: "other-2",
        traceId: "retry-6x",
        agentId: "fixer",
        name: "bash: eslint",
        kind: "command",
        startMs: 12500,
        endMs: 13000,
        durationMs: 500,
        status: "error",
        toolName: "bash",
        command: "eslint",
        errorMessage: "semi missing",
        inputTokens: 200,
        outputTokens: 50,
      },
    );

    const run: AgentRun = {
      traceId: "retry-6x",
      sourceFormat: "jsonl",
      schemaVersion: "generic-jsonl/v1",
      startMs: 0,
      endMs: 13000,
      wallMs: 13000,
      agents: ["fixer"],
      spans,
    };

    const report = analyzeRun(run);
    const retries = report.findings.filter((f) => f.kind === "RETRY_LOOP");
    expect(retries).toHaveLength(1);
    expect(retries[0]?.occurrences).toBe(6);
    expect(retries[0]?.wastedTokens).toBe(5500);
    expect(report.tokens.wastedRetryTokens).toBe(5500);
  });
});

describe("duplicate reads between successful file changes", () => {
  const read = (id: string, startMs: number, agent = "A", inputTokens = 100) => ({
    id, startMs, durationMs: 10, agent, tool: "Read", file: "src/a.ts", inputTokens,
  });
  const edit = { id: "edit", startMs: 10, durationMs: 10, tool: "Edit", file: "./src/a.ts" };

  function duplicates(run: AgentRun) {
    const report = analyzeRun(run);
    return {
      findings: report.findings.filter((f) => f.kind === "DUPLICATE_READ"),
      wasted: report.tokens.wastedDuplicateReadTokens,
    };
  }

  it("keeps the three-read threshold per version for a single agent", () => {
    const reads = [read("first", 0), read("review", 20), read("last", 30)];
    expect(duplicates(parseGenericJsonl(reads))).toMatchObject({
      findings: [{ occurrences: 3, agentIds: ["A"], impactMs: 20 }], wasted: 200,
    });
    expect(duplicates(parseGenericJsonl([...reads, edit]))).toEqual({ findings: [], wasted: 0 });
  });

  it("does not merge distinct reads when agents reuse a local span ID", () => {
    const first = read("local", 0);
    const run = parseGenericJsonl([first, first, read("local", 0, "B")]);
    expect(duplicates(run)).toMatchObject({
      findings: [{ occurrences: 2, agentIds: ["A", "B"] }], wasted: 100,
    });
  });

  it.each([
    { status: "failed" }, { status: "cancelled" }, { status: "pending" },
    { file: "src/b.ts" }, { tool: "editor_info" },
  ])("preserves cross-agent duplicates for an unrelated or unsuccessful event %j", (change) => {
    const run = parseGenericJsonl([read("first", 0), { ...edit, ...change }, read("review", 20, "B")]);
    expect(duplicates(run)).toMatchObject({
      findings: [{ spanIds: ["first", "review"], severity: "low", wastedTokens: 100 }], wasted: 100,
    });
  });

  it("splits out-of-order reads at write completion and charges each redundant read once", () => {
    const second = read("second", 15, "B", 1500);
    const run = parseGenericJsonl([
      read("first", 0), { ...edit, tool: "write_file" }, second, second,
      read("review", 20, "B", 9000), read("last", 30, "C", 5000),
    ]);
    run.spans.reverse();
    expect(duplicates(run)).toMatchObject({
      findings: [
        { spanIds: ["review", "last"], agentIds: ["B", "C"], severity: "high", wastedTokens: 5000, impactMs: 10 },
        { spanIds: ["first", "second"], agentIds: ["A", "B"], severity: "medium", wastedTokens: 1500, impactMs: 10 },
      ],
      wasted: 6500,
    });
  });

  it.each(["ok", "error", "pending"])("uses the Claude Code Edit result (%s) before review", (result) => {
    const call = (id: string, name: string, timestamp: number, agentId: string) => ({
      type: "assistant", timestamp, agentId,
      message: { content: [{ type: "tool_use", id, name, input: { file_path: "src/a.ts", tokens: 100 } }] },
    });
    const done = (id: string, timestamp: number, isError = false) => ({
      type: "user", timestamp,
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError }] },
    });
    const records = [
      call("first", "Read", 1000, "A"), done("first", 2000),
      call("edit", "Edit", 2000, "A"),
      ...(result === "pending" ? [] : [done("edit", 3000, result === "error")]),
      call("review", "Read", 3000, "B"), done("review", 4000),
    ];
    const run = parseTrace(records.map((r) => JSON.stringify(r)).join("\n"));
    expect(run.sourceFormat).toBe("claude-code");
    expect(duplicates(run).wasted).toBe(result === "ok" ? 0 : 100);
    expect(duplicates(parseTrace(exportChromeTraceJson(run)))).toEqual(duplicates(run));
  });
});
