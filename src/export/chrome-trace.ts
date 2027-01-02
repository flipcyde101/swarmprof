import type { AgentRun, ChromeTraceDocument, ChromeTraceEvent } from "../types.js";

export const CHROME_TRACE_GENERATOR_VERSION = "0.1.0";

export function buildChromeTrace(run: AgentRun): ChromeTraceDocument {
  const pid = 1;
  const agentTidMap = new Map<string, number>();
  const traceEvents: ChromeTraceEvent[] = [
    {
      name: "process_name",
      ph: "M",
      pid,
      tid: 0,
      args: { name: `swarmprof (${run.traceId})` },
    },
  ];

  let nextTid = 1;
  for (const agentId of run.agents) {
    if (agentTidMap.has(agentId)) {
      continue;
    }
    agentTidMap.set(agentId, nextTid);
    traceEvents.push({
      name: "thread_name",
      ph: "M",
      pid,
      tid: nextTid,
      args: { name: agentId },
    });
    nextTid += 1;
  }

  const baseStartMs = Number.isFinite(run.startMs) ? run.startMs : 0;

  for (const span of run.spans) {
    let tid = agentTidMap.get(span.agentId);
    if (tid === undefined) {
      tid = nextTid++;
      agentTidMap.set(span.agentId, tid);
      traceEvents.push({
        name: "thread_name",
        ph: "M",
        pid,
        tid,
        args: { name: span.agentId },
      });
    }

    const rawStart = Number.isFinite(span.startMs) ? span.startMs : baseStartMs;
    const rawDur = Number.isFinite(span.durationMs) && span.durationMs > 0 ? span.durationMs : 0;
    const tsUs = Math.max(0, Math.round((rawStart - baseStartMs) * 1000));
    const durUs = Math.max(1, Math.round(rawDur * 1000));

    const args: Record<string, unknown> = {
      spanId: span.id,
      traceId: span.traceId,
      agentId: span.agentId,
      kind: span.kind,
      status: span.status,
    };

    if (span.parentId !== undefined) args.parentId = span.parentId;
    if (span.toolName !== undefined) args.toolName = span.toolName;
    if (span.filePath !== undefined) args.filePath = span.filePath;
    if (span.changedFiles !== undefined) args.changedFiles = span.changedFiles;
    if (span.attributes?.["swarm.incomplete"] === true) args["swarm.incomplete"] = true;
    const resultAgent = span.attributes?.["swarm.result_agent_id"];
    if (typeof resultAgent === "string") args["swarm.result_agent_id"] = resultAgent;
    if (span.command !== undefined) args.command = span.command;
    if (span.errorMessage !== undefined) args.errorMessage = span.errorMessage;
    if (span.model !== undefined) args.model = span.model;
    if (span.inputTokens !== undefined) args.inputTokens = span.inputTokens;
    if (span.outputTokens !== undefined) args.outputTokens = span.outputTokens;
    if (span.cachedTokens !== undefined) args.cachedTokens = span.cachedTokens;
    if (span.costUsd !== undefined) args.costUsd = span.costUsd;

    traceEvents.push({
      name: span.name,
      cat: span.kind,
      ph: "X",
      pid,
      tid,
      ts: tsUs,
      dur: durUs,
      args,
    });
  }

  return {
    displayTimeUnit: "ms",
    metadata: {
      generator: "swarmprof",
      version: CHROME_TRACE_GENERATOR_VERSION,
      traceId: run.traceId,
      sourceFormat: run.sourceFormat,
      wallMs: Math.round(run.wallMs),
      spanCount: run.spans.length,
    },
    traceEvents,
  };
}

export function exportChromeTraceJson(run: AgentRun, pretty = false): string {
  const doc = buildChromeTrace(run);
  return pretty ? JSON.stringify(doc, null, 2) : JSON.stringify(doc);
}
