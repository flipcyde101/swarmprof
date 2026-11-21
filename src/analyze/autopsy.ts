import type {
  AgentLane,
  AgentRun,
  AutopsyFinding,
  AutopsyReport,
  ConcurrencyPoint,
  ConcurrencySummary,
  CriticalPathAgentShare,
  CriticalPathSummary,
  FindingSeverity,
  Span,
  TokenSummary,
} from "../types.js";

export const AUTOPSY_VERSION = "0.1.0";

interface Interval {
  start: number;
  end: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function mergeIntervals(intervals: Interval[]): Interval[] {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = intervals
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length === 0) {
    return [];
  }
  const first = sorted[0]!;
  const merged: Interval[] = [{ start: first.start, end: first.end }];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end) {
      if (cur.end > last.end) {
        last.end = cur.end;
      }
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function sumIntervals(intervals: Interval[]): number {
  let total = 0;
  for (const iv of intervals) {
    total += Math.max(0, iv.end - iv.start);
  }
  return total;
}

function isContainerSpan(span: Span, allSpans: Span[]): boolean {
  if (span.kind !== "agent") {
    return false;
  }
  return allSpans.some(
    (other) =>
      other.id !== span.id &&
      (other.parentId === span.id ||
        (other.agentId !== span.agentId &&
          other.startMs >= span.startMs &&
          other.endMs <= span.endMs)),
  );
}

function selectWorkSpans(spans: Span[]): Span[] {
  const nonContainers = spans.filter(
    (s) => s.durationMs > 0 && !isContainerSpan(s, spans),
  );
  if (nonContainers.length > 0) {
    return nonContainers;
  }
  return spans.filter((s) => s.durationMs > 0);
}

function computeLanesAndConcurrency(
  run: AgentRun,
  workSpans: Span[],
): { lanes: AgentLane[]; concurrency: ConcurrencySummary } {
  const byAgent = new Map<string, Span[]>();
  for (const agentId of run.agents) {
    byAgent.set(agentId, []);
  }
  for (const span of run.spans) {
    const list = byAgent.get(span.agentId) ?? [];
    list.push(span);
    byAgent.set(span.agentId, list);
  }

  const workByAgent = new Map<string, Span[]>();
  for (const span of workSpans) {
    const list = workByAgent.get(span.agentId) ?? [];
    list.push(span);
    workByAgent.set(span.agentId, list);
  }

  const laneIntervals = new Map<string, Interval[]>();
  const lanes: AgentLane[] = [];

  for (const [agentId, agentSpans] of byAgent.entries()) {
    const agentWork = workByAgent.get(agentId) ?? agentSpans;
    const merged = mergeIntervals(
      agentWork.map((s) => ({ start: s.startMs, end: s.endMs })),
    );
    laneIntervals.set(agentId, merged);

    const activeMs = Math.round(sumIntervals(merged));
    const laneStart =
      agentSpans.length > 0 ? Math.min(...agentSpans.map((s) => s.startMs)) : run.startMs;
    const laneEnd =
      agentSpans.length > 0 ? Math.max(...agentSpans.map((s) => s.endMs)) : run.startMs;
    const laneWallMs = Math.max(0, Math.round(laneEnd - laneStart));
    const idleMs = Math.max(0, run.wallMs - activeMs);

    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let costUsd = 0;
    let errorCount = 0;

    for (const s of agentSpans) {
      inputTokens += s.inputTokens ?? 0;
      outputTokens += s.outputTokens ?? 0;
      cachedTokens += s.cachedTokens ?? 0;
      costUsd += estimateSpanCostUsd(s);
      if (s.status === "error") {
        errorCount += 1;
      }
    }

    const utilizationPct =
      run.wallMs > 0 ? round2((activeMs / run.wallMs) * 100) : 0;

    lanes.push({
      agentId,
      spanCount: agentSpans.length,
      activeMs,
      wallMs: laneWallMs,
      idleMs,
      errorCount,
      inputTokens,
      outputTokens,
      cachedTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: round4(costUsd),
      utilizationPct,
    });
  }

  // Sweep-line across merged lane intervals
  const events: Array<{ t: number; delta: number }> = [];
  for (const intervals of laneIntervals.values()) {
    for (const iv of intervals) {
      events.push({ t: iv.start, delta: 1 });
      events.push({ t: iv.end, delta: -1 });
    }
  }
  events.sort((a, b) => a.t - b.t || a.delta - b.delta);

  let currentActive = 0;
  let peakConcurrency = 0;
  let weightedArea = 0;
  let prevT: number | undefined;
  const timeline: ConcurrencyPoint[] = [];

  let i = 0;
  while (i < events.length) {
    const t = events[i]!.t;
    if (prevT !== undefined && t > prevT) {
      weightedArea += currentActive * (t - prevT);
    }
    while (i < events.length && events[i]!.t === t) {
      currentActive += events[i]!.delta;
      i++;
    }
    if (currentActive > peakConcurrency) {
      peakConcurrency = currentActive;
    }
    timeline.push({
      offsetMs: Math.max(0, Math.round(t - run.startMs)),
      activeAgents: Math.max(0, currentActive),
    });
    prevT = t;
  }

  const totalActiveMs = Math.round(weightedArea);
  const agentCount = lanes.length;
  const averageConcurrency =
    run.wallMs > 0 ? round2(weightedArea / run.wallMs) : 0;
  const parallelEfficiencyPct =
    run.wallMs > 0 && agentCount > 0
      ? round2((weightedArea / (run.wallMs * agentCount)) * 100)
      : 0;

  return {
    lanes,
    concurrency: {
      wallMs: Math.round(run.wallMs),
      totalActiveMs,
      averageConcurrency,
      peakConcurrency,
      parallelEfficiencyPct,
      agentCount,
      timeline,
    },
  };
}

function computeCriticalPath(run: AgentRun, workSpans: Span[]): CriticalPathSummary {
  if (workSpans.length === 0 || run.wallMs <= 0) {
    return {
      totalWallMs: Math.round(run.wallMs),
      criticalDurationMs: 0,
      criticalSpanIds: [],
      bottleneckAgentId: run.agents[0] ?? "main",
      bottleneckMs: 0,
      bottleneckPct: 0,
      agentBreakdown: [],
    };
  }

  // Sort by endMs asc, then startMs asc, then id asc for weighted interval scheduling
  const sorted = [...workSpans].sort(
    (a, b) => a.endMs - b.endMs || a.startMs - b.startMs || a.id.localeCompare(b.id),
  );

  const n = sorted.length;
  const dp = new Array<number>(n).fill(0);
  const prev = new Array<number>(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const cur = sorted[i]!;
    let bestScore = cur.durationMs;
    let bestPrev = -1;

    for (let j = i - 1; j >= 0; j--) {
      const cand = sorted[j]!;
      if (cand.endMs <= cur.startMs + 1) {
        const continuityBonus =
          cand.agentId === cur.agentId || cur.parentId === cand.id ? 0.001 : 0;
        const score = dp[j]! + cur.durationMs + continuityBonus;
        if (score > bestScore) {
          bestScore = score;
          bestPrev = j;
        }
      }
    }

    dp[i] = bestScore;
    prev[i] = bestPrev;
  }

  let bestEndIdx = 0;
  for (let i = 1; i < n; i++) {
    if (dp[i]! > dp[bestEndIdx]!) {
      bestEndIdx = i;
    }
  }

  const criticalSpans: Span[] = [];
  let cursor = bestEndIdx;
  while (cursor !== -1) {
    criticalSpans.push(sorted[cursor]!);
    cursor = prev[cursor]!;
  }
  criticalSpans.reverse();

  const perAgentMs = new Map<string, number>();
  let criticalDurationMs = 0;
  for (const span of criticalSpans) {
    criticalDurationMs += span.durationMs;
    perAgentMs.set(
      span.agentId,
      (perAgentMs.get(span.agentId) ?? 0) + span.durationMs,
    );
  }

  const agentBreakdown: CriticalPathAgentShare[] = Array.from(perAgentMs.entries())
    .map(([agentId, criticalMs]) => ({
      agentId,
      criticalMs: Math.round(criticalMs),
      sharePct:
        run.wallMs > 0
          ? round2(Math.min(100, (criticalMs / run.wallMs) * 100))
          : 0,
    }))
    .sort((a, b) => b.criticalMs - a.criticalMs || a.agentId.localeCompare(b.agentId));

  const top = agentBreakdown[0] ?? {
    agentId: run.agents[0] ?? "main",
    criticalMs: 0,
    sharePct: 0,
  };

  return {
    totalWallMs: Math.round(run.wallMs),
    criticalDurationMs: Math.round(criticalDurationMs),
    criticalSpanIds: criticalSpans.map((s) => s.id),
    bottleneckAgentId: top.agentId,
    bottleneckMs: top.criticalMs,
    bottleneckPct: top.sharePct,
    agentBreakdown,
  };
}

const READ_TOOL_PATTERN =
  /^(read|read_file|view|view_file|open_file|cat|get_file|file_read|readfile)$/i;
const READ_NAME_PATTERN = /^(read|read_file|view|view_file|cat|open_file)\b/i;
const WRITE_TOOL_PATTERN = /^(write|edit|patch|delete|remove|create|append)/i;

function isFileReadSpan(span: Span): boolean {
  if (!span.filePath) {
    return false;
  }
  const tool = (span.toolName ?? "").trim();
  if (tool && WRITE_TOOL_PATTERN.test(tool)) {
    return false;
  }
  if (tool && READ_TOOL_PATTERN.test(tool)) {
    return true;
  }
  return READ_NAME_PATTERN.test(span.name.trim());
}

function getReadTokenEstimate(span: Span): number {
  if (span.inputTokens !== undefined && span.inputTokens > 0) {
    return Math.round(span.inputTokens);
  }
  if (span.outputTokens !== undefined && span.outputTokens > 0) {
    return Math.round(span.outputTokens);
  }
  const attrs = span.attributes;
  if (attrs) {
    const fileTokens = attrs["file.tokens"] ?? attrs["swarm.file_tokens"];
    if (typeof fileTokens === "number" && fileTokens > 0) {
      return Math.round(fileTokens);
    }
    const bytes = attrs["file.size"] ?? attrs["bytes"];
    if (typeof bytes === "number" && bytes > 0) {
      return Math.max(1, Math.round(bytes / 4));
    }
  }
  return 0;
}

function detectDuplicateReads(spans: Span[]): {
  findings: AutopsyFinding[];
  wastedDuplicateReadTokens: number;
} {
  const byFile = new Map<string, Span[]>();
  for (const span of spans) {
    if (!isFileReadSpan(span) || !span.filePath) {
      continue;
    }
    const list = byFile.get(span.filePath) ?? [];
    list.push(span);
    byFile.set(span.filePath, list);
  }

  const findings: AutopsyFinding[] = [];
  let totalWastedTokens = 0;

  for (const [filePath, reads] of byFile.entries()) {
    const sorted = [...reads].sort((a, b) => a.startMs - b.startMs);
    const uniqueAgents = Array.from(new Set(sorted.map((s) => s.agentId)));
    if (uniqueAgents.length < 2 && sorted.length < 3) {
      continue;
    }

    const redundant = sorted.slice(1);
    const wastedTokens = redundant.reduce(
      (acc, span) => acc + getReadTokenEstimate(span),
      0,
    );
    const wastedMs = Math.round(
      redundant.reduce((acc, span) => acc + span.durationMs, 0),
    );
    totalWastedTokens += wastedTokens;

    const severity: FindingSeverity =
      wastedTokens >= 5000 || uniqueAgents.length >= 3
        ? "high"
        : wastedTokens >= 1500
          ? "medium"
          : "low";

    findings.push({
      kind: "DUPLICATE_READ",
      severity,
      title: `Duplicate reads of ${filePath} (${sorted.length}x across ${uniqueAgents.length} agents)`,
      summary: `${filePath} was read ${sorted.length} times by ${uniqueAgents.join(", ")}, wasting ~${wastedTokens.toLocaleString("en-US")} tokens across ${redundant.length} redundant read(s).`,
      agentIds: uniqueAgents,
      spanIds: sorted.map((s) => s.id),
      impactMs: wastedMs,
      wastedTokens,
      occurrences: sorted.length,
      filePath,
      recommendation: `Extract a shared interface summary for ${filePath} in the coordinator brief or enable cross-agent prompt caching so subagents do not re-read the full file.`,
    });
  }

  findings.sort(
    (a, b) =>
      (b.wastedTokens ?? 0) - (a.wastedTokens ?? 0) ||
      (b.occurrences ?? 0) - (a.occurrences ?? 0),
  );

  return { findings, wastedDuplicateReadTokens: totalWastedTokens };
}

function normalizeErrorSignature(raw: string): string {
  return raw
    .trim()
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/\bpid=\d+\b/gi, "pid=<n>")
    .replace(/\s+/g, " ")
    .slice(0, 160);
}

function detectRetryLoops(spans: Span[]): {
  findings: AutopsyFinding[];
  wastedRetryTokens: number;
} {
  const errorSpans = spans.filter((s) => s.status === "error");
  const groups = new Map<
    string,
    {
      agentId: string;
      subject: string;
      signature: string;
      spans: Span[];
    }
  >();

  for (const span of errorSpans) {
    const subject = (span.command ?? span.toolName ?? span.name).trim();
    const errSig = normalizeErrorSignature(span.errorMessage ?? span.name);
    const key = `${span.agentId}::${subject.toLowerCase()}::${errSig.toLowerCase()}`;
    const existing = groups.get(key);
    if (existing) {
      existing.spans.push(span);
    } else {
      groups.set(key, {
        agentId: span.agentId,
        subject,
        signature: errSig,
        spans: [span],
      });
    }
  }

  const findings: AutopsyFinding[] = [];
  let wastedRetryTokens = 0;

  for (const group of groups.values()) {
    if (group.spans.length < 3) {
      continue;
    }
    const sorted = [...group.spans].sort((a, b) => a.startMs - b.startMs);
    const redundant = sorted.slice(1);
    const totalLoopMs = Math.round(
      sorted.reduce((acc, s) => acc + s.durationMs, 0),
    );
    const redundantTokens = redundant.reduce(
      (acc, s) => acc + (s.inputTokens ?? 0) + (s.outputTokens ?? 0),
      0,
    );
    wastedRetryTokens += redundantTokens;

    const severity: FindingSeverity =
      sorted.length >= 5 ? "critical" : "high";

    findings.push({
      kind: "RETRY_LOOP",
      severity,
      title: `${sorted.length}x identical failure in ${group.agentId}: ${group.subject}`,
      summary: `${group.agentId} hit the same error ${sorted.length} times (${redundant.length} wasted retries, ${(totalLoopMs / 1000).toFixed(1)}s spent, ~${redundantTokens.toLocaleString("en-US")} wasted tokens): ${group.signature}`,
      agentIds: [group.agentId],
      spanIds: sorted.map((s) => s.id),
      impactMs: totalLoopMs,
      wastedTokens: redundantTokens,
      occurrences: sorted.length,
      errorSignature: group.signature,
      recommendation: `Add a retry circuit-breaker (max 2 identical failures) for ${group.subject} and escalate the error signature to the coordinator or inspect upstream types before retrying.`,
    });
  }

  findings.sort(
    (a, b) =>
      (b.occurrences ?? 0) - (a.occurrences ?? 0) ||
      (b.impactMs ?? 0) - (a.impactMs ?? 0),
  );

  return { findings, wastedRetryTokens };
}

function detectIdleWait(
  run: AgentRun,
  lanes: AgentLane[],
  concurrency: ConcurrencySummary,
  criticalPath: CriticalPathSummary,
): AutopsyFinding[] {
  if (lanes.length < 2 || run.wallMs <= 0) {
    return [];
  }

  const idleLanes = lanes.filter(
    (lane) =>
      lane.agentId !== criticalPath.bottleneckAgentId &&
      lane.utilizationPct < 55 &&
      lane.idleMs >= run.wallMs * 0.4,
  );

  if (idleLanes.length === 0 && concurrency.parallelEfficiencyPct >= 60) {
    return [];
  }

  const targetLanes =
    idleLanes.length > 0
      ? idleLanes
      : lanes.filter((l) => l.agentId !== criticalPath.bottleneckAgentId);

  const avgIdleMs = Math.round(
    targetLanes.reduce((acc, l) => acc + l.idleMs, 0) / Math.max(1, targetLanes.length),
  );
  const idlePct = round2((avgIdleMs / run.wallMs) * 100);
  const severity: FindingSeverity =
    concurrency.parallelEfficiencyPct < 45 ? "high" : "medium";

  return [
    {
      kind: "IDLE_WAIT",
      severity,
      title: `Swarm parallel efficiency ${concurrency.parallelEfficiencyPct}% (${targetLanes.length} lanes idle while waiting on ${criticalPath.bottleneckAgentId})`,
      summary: `Average concurrency was ${concurrency.averageConcurrency} across ${lanes.length} agents (peak ${concurrency.peakConcurrency}). Idle lanes (${targetLanes.map((l) => l.agentId).join(", ")}) spent an average of ${(avgIdleMs / 1000).toFixed(1)}s (${idlePct}% of wall time) inactive.`,
      agentIds: targetLanes.map((l) => l.agentId),
      spanIds: [],
      impactMs: avgIdleMs,
      impactPct: idlePct,
      recommendation: `Shard ${criticalPath.bottleneckAgentId}'s workload earlier or reassign finished workers (${targetLanes.map((l) => l.agentId).join(", ")}) to verify failing suites in parallel.`,
    },
  ];
}

function estimateSpanCostUsd(span: Span): number {
  if (span.costUsd !== undefined && Number.isFinite(span.costUsd)) {
    return span.costUsd;
  }
  const input = span.inputTokens ?? 0;
  const output = span.outputTokens ?? 0;
  const cached = span.cachedTokens ?? 0;
  if (input === 0 && output === 0 && cached === 0) {
    return 0;
  }
  // Standard frontier coding model baseline ($3/M input, $15/M output, $0.30/M cached)
  const billableInput = Math.max(0, input - cached);
  return (
    (billableInput * 3.0) / 1_000_000 +
    (cached * 0.3) / 1_000_000 +
    (output * 15.0) / 1_000_000
  );
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function analyzeRun(run: AgentRun): AutopsyReport {
  const workSpans = selectWorkSpans(run.spans);
  const { lanes, concurrency } = computeLanesAndConcurrency(run, workSpans);
  const criticalPath = computeCriticalPath(run, workSpans);
  const { findings: duplicateFindings, wastedDuplicateReadTokens } =
    detectDuplicateReads(run.spans);
  const { findings: retryFindings, wastedRetryTokens } = detectRetryLoops(run.spans);
  const idleFindings = detectIdleWait(run, lanes, concurrency, criticalPath);

  const findings: AutopsyFinding[] = [];

  if (
    criticalPath.bottleneckMs > 0 &&
    (criticalPath.bottleneckPct >= 40 ||
      (lanes.length >= 2 && criticalPath.bottleneckPct >= 35))
  ) {
    const severity: FindingSeverity =
      criticalPath.bottleneckPct >= 50
        ? "critical"
        : criticalPath.bottleneckPct >= 40
          ? "high"
          : "medium";
    const bottleneckSpans = run.spans
      .filter(
        (s) =>
          s.agentId === criticalPath.bottleneckAgentId &&
          criticalPath.criticalSpanIds.includes(s.id),
      )
      .map((s) => s.id);

    findings.push({
      kind: "CRITICAL_PATH",
      severity,
      title: `Critical path bottleneck: ${criticalPath.bottleneckAgentId} blocks ${criticalPath.bottleneckPct}% of wall time`,
      summary: `${criticalPath.bottleneckAgentId} accounted for ${(criticalPath.bottleneckMs / 1000).toFixed(1)}s out of ${(run.wallMs / 1000).toFixed(1)}s total wall time (${criticalPath.bottleneckPct}%).`,
      agentIds: [criticalPath.bottleneckAgentId],
      spanIds: bottleneckSpans,
      impactMs: criticalPath.bottleneckMs,
      impactPct: criticalPath.bottleneckPct,
      recommendation: `Reduce sequential steps in ${criticalPath.bottleneckAgentId}, split independent checks across idle agents, or eliminate repeated retries along the critical path.`,
    });
  }

  findings.push(...retryFindings, ...duplicateFindings, ...idleFindings);
  findings.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (b.impactMs ?? 0) - (a.impactMs ?? 0),
  );

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let estimatedCostUsd = 0;
  let errorCount = 0;

  for (const span of run.spans) {
    inputTokens += span.inputTokens ?? 0;
    outputTokens += span.outputTokens ?? 0;
    cachedTokens += span.cachedTokens ?? 0;
    estimatedCostUsd += estimateSpanCostUsd(span);
    if (span.status === "error") {
      errorCount += 1;
    }
  }

  const tokens: TokenSummary = {
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens: inputTokens + outputTokens,
    wastedDuplicateReadTokens,
    wastedRetryTokens,
    estimatedCostUsd: round4(estimatedCostUsd),
  };

  return {
    version: AUTOPSY_VERSION,
    traceId: run.traceId,
    sourceFormat: run.sourceFormat,
    schemaVersion: run.schemaVersion,
    generatedAt: new Date().toISOString(),
    wallMs: Math.round(run.wallMs),
    spanCount: run.spans.length,
    errorCount,
    concurrency,
    criticalPath,
    tokens,
    lanes,
    findings,
  };
}
