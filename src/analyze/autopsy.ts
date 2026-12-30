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
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function round4(value: number): number {
  return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : 0;
}

function safeNonNeg(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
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

function selectWorkSpans(spans: Span[]): Span[] {
  // Pre-index parent IDs in O(N) so container detection is O(N) rather than O(N^2),
  // and never misclassifies an unrelated parallel leaf agent span as a container.
  const parentIds = new Set<string>();
  const spansByAgent = new Map<string, Span[]>();
  for (const s of spans) {
    if (s.parentId) {
      parentIds.add(s.parentId);
    }
    const list = spansByAgent.get(s.agentId) ?? [];
    list.push(s);
    spansByAgent.set(s.agentId, list);
  }

  const isContainer = (span: Span): boolean => {
    if (span.kind !== "agent") {
      return false;
    }
    if (parentIds.has(span.id)) {
      return true;
    }
    const sameAgent = spansByAgent.get(span.agentId) ?? [];
    return sameAgent.some(
      (other) =>
        other.id !== span.id &&
        other.startMs >= span.startMs &&
        other.endMs <= span.endMs &&
        other.durationMs < span.durationMs,
    );
  };

  const nonContainers = spans.filter((s) => safeNonNeg(s.durationMs) > 0 && !isContainer(s));
  if (nonContainers.length > 0) {
    return nonContainers;
  }
  return spans.filter((s) => safeNonNeg(s.durationMs) > 0);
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

    const rawActiveMs = sumIntervals(merged);
    const activeMs = Math.round(rawActiveMs);
    let laneStart = run.startMs;
    let laneEnd = run.startMs;
    if (agentSpans.length > 0) {
      laneStart = agentSpans[0]!.startMs;
      laneEnd = agentSpans[0]!.endMs;
      for (let idx = 1; idx < agentSpans.length; idx++) {
        const sp = agentSpans[idx]!;
        if (sp.startMs < laneStart) laneStart = sp.startMs;
        if (sp.endMs > laneEnd) laneEnd = sp.endMs;
      }
    }
    const laneWallMs = Math.max(0, Math.round(laneEnd - laneStart));
    const safeWallMs = safeNonNeg(run.wallMs);
    const idleMs = Math.max(0, Math.round(safeWallMs - rawActiveMs));

    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let costUsd = 0;
    let errorCount = 0;

    for (const s of agentSpans) {
      inputTokens += safeNonNeg(s.inputTokens);
      outputTokens += safeNonNeg(s.outputTokens);
      cachedTokens += safeNonNeg(s.cachedTokens);
      costUsd += estimateSpanCostUsd(s, run.sourceFormat);
      if (s.status === "error") {
        errorCount += 1;
      }
    }

    const utilizationPct =
      safeWallMs > 0 ? round2(Math.min(100, (rawActiveMs / safeWallMs) * 100)) : 0;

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
  const safeWallMs = safeNonNeg(run.wallMs);
  if (workSpans.length === 0 || safeWallMs <= 0) {
    return {
      totalWallMs: Math.round(safeWallMs),
      criticalDurationMs: 0,
      criticalSpanIds: [],
      bottleneckAgentId: run.agents[0] ?? "main",
      bottleneckMs: 0,
      bottleneckPct: 0,
      agentBreakdown: [],
    };
  }

  // Sort by endMs asc, then startMs asc, then id asc for O(N log N) weighted interval scheduling
  const sorted = [...workSpans].sort(
    (a, b) => a.endMs - b.endMs || a.startMs - b.startMs || a.id.localeCompare(b.id),
  );

  const n = sorted.length;
  const dp = new Array<number>(n).fill(0);
  const prev = new Array<number>(n).fill(-1);
  // prefixBestIdx[i] = index in [0..i] maximizing dp[idx]
  const prefixBestIdx = new Array<number>(n).fill(0);

  // Binary search for largest index j < i with sorted[j].endMs <= targetStartMs
  const findLastNonOverlapping = (hiExclusive: number, targetStartMs: number): number => {
    let lo = 0;
    let hi = hiExclusive - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid]!.endMs <= targetStartMs) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans;
  };

  for (let i = 0; i < n; i++) {
    const cur = sorted[i]!;
    const curDur = safeNonNeg(cur.durationMs);
    let bestScore = curDur;
    let bestPrev = -1;

    const compat = findLastNonOverlapping(i, cur.startMs);
    if (compat >= 0) {
      const bestCompatIdx = prefixBestIdx[compat]!;
      const candScore = dp[bestCompatIdx]! + curDur;
      if (candScore > bestScore) {
        bestScore = candScore;
        bestPrev = bestCompatIdx;
      }
    }

    dp[i] = bestScore;
    prev[i] = bestPrev;
    if (i === 0) {
      prefixBestIdx[i] = 0;
    } else {
      const prevBest = prefixBestIdx[i - 1]!;
      prefixBestIdx[i] = dp[i]! > dp[prevBest]! ? i : prevBest;
    }
  }

  const bestEndIdx = prefixBestIdx[n - 1]!;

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
    const dur = safeNonNeg(span.durationMs);
    criticalDurationMs += dur;
    perAgentMs.set(span.agentId, (perAgentMs.get(span.agentId) ?? 0) + dur);
  }

  const agentBreakdown: CriticalPathAgentShare[] = Array.from(perAgentMs.entries())
    .map(([agentId, criticalMs]) => ({
      agentId,
      criticalMs: Math.round(criticalMs),
      sharePct:
        safeWallMs > 0
          ? round2(Math.min(100, (criticalMs / safeWallMs) * 100))
          : 0,
    }))
    .sort((a, b) => b.criticalMs - a.criticalMs || a.agentId.localeCompare(b.agentId));

  const top = agentBreakdown[0] ?? {
    agentId: run.agents[0] ?? "main",
    criticalMs: 0,
    sharePct: 0,
  };

  return {
    totalWallMs: Math.round(safeWallMs),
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
const WRITE_TOOL_PATTERN =
  /^(?:(?:write|edit|patch|delete|remove|create|append)(?:_?file)?|multi_?edit|apply_?patch)(?:$|[\s:])/i;
const EDITOR_MUTATIONS = new Set(["str_replace", "insert", "create", "undo_edit"]);

function isFileWrite(span: Span, tool: string): boolean {
  const name = tool || span.name.trim().split(/[\s:]/, 1)[0]!;
  switch (name.toLowerCase()) {
    case "str_replace_editor":
      return EDITOR_MUTATIONS.has(span.command?.trim().toLowerCase() ?? "");
    case "search_replace":
    case "notebookedit":
    case "file_change":
      return true;
    default:
      return WRITE_TOOL_PATTERN.test(tool || span.name.trim());
  }
}

function getReadTokenEstimate(span: Span): number {
  const input = safeNonNeg(span.inputTokens);
  if (input > 0) {
    return Math.round(input);
  }
  const output = safeNonNeg(span.outputTokens);
  if (output > 0) {
    return Math.round(output);
  }
  const attrs = span.attributes;
  if (attrs) {
    const fileTokens = attrs["file.tokens"] ?? attrs["swarm.file_tokens"];
    if (typeof fileTokens === "number" && Number.isFinite(fileTokens) && fileTokens > 0) {
      return Math.round(fileTokens);
    }
    const bytes = attrs["file.size"] ?? attrs["bytes"];
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0) {
      return Math.max(1, Math.round(bytes / 4));
    }
  }
  return 0;
}

function* fileReadGroups(spans: Span[]): Generator<[string, Span[]]> {
  const byFile = new Map<string, { reads: Map<string, Span>; writeEnds: number[] }>();
  function group(path: string) {
    let file = byFile.get(path);
    if (!file) {
      file = { reads: new Map(), writeEnds: [] };
      byFile.set(path, file);
    }
    return file;
  }
  for (const span of spans) {
    if (!span.filePath && !span.changedFiles?.length) continue;
    const tool = span.toolName?.trim() ?? "";
    if (isFileWrite(span, tool)) {
      if (span.status !== "ok" || span.attributes?.["swarm.incomplete"] === true) continue;
      if (span.changedFiles) {
        for (const path of span.changedFiles) group(path).writeEnds.push(span.endMs);
      } else if (span.filePath) {
        group(span.filePath).writeEnds.push(span.endMs);
      }
    } else if (span.filePath && (READ_TOOL_PATTERN.test(tool) || READ_NAME_PATTERN.test(span.name.trim()))) {
      // Replayed records can repeat a span, while distinct agents can reuse local IDs.
      const key = JSON.stringify([span.traceId, span.agentId, span.id, span.startMs]);
      group(span.filePath).reads.set(key, span);
    }
  }

  for (const [filePath, { reads, writeEnds }] of byFile) {
    if (reads.size < 2) continue;
    const sorted = [...reads.values()].sort(
      (a, b) =>
        a.startMs - b.startMs || a.id.localeCompare(b.id) || a.agentId.localeCompare(b.agentId),
    );
    writeEnds.sort((a, b) => a - b);
    // Reads starting while a write is in flight still belong to the previous version.
    let start = 0;
    let end = 0;
    for (const changedAt of writeEnds) {
      while (end < sorted.length && sorted[end]!.startMs < changedAt) end++;
      if (end > start) yield [filePath, sorted.slice(start, end)];
      start = end;
    }
    if (start < sorted.length) yield [filePath, sorted.slice(start)];
  }
}

function detectDuplicateReads(spans: Span[]): {
  findings: AutopsyFinding[];
  wastedDuplicateReadTokens: number;
} {
  const findings: AutopsyFinding[] = [];
  let totalWastedTokens = 0;

  for (const [filePath, sorted] of fileReadGroups(spans)) {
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
      redundant.reduce((acc, span) => acc + safeNonNeg(span.durationMs), 0),
    );
    totalWastedTokens += wastedTokens;

    const severity: FindingSeverity =
      wastedTokens >= 5000 || uniqueAgents.length >= 3
        ? "high"
        : wastedTokens >= 1500
          ? "medium"
          : "low";

    const agentNoun = uniqueAgents.length === 1 ? "agent" : "agents";
    findings.push({
      kind: "DUPLICATE_READ",
      severity,
      title: `Duplicate reads of ${filePath} (${sorted.length}x across ${uniqueAgents.length} ${agentNoun})`,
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
    const errSig = normalizeErrorSignature(span.errorMessage?.trim() || span.name);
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
      sorted.reduce((acc, s) => acc + safeNonNeg(s.durationMs), 0),
    );
    const redundantTokens = redundant.reduce(
      (acc, s) => acc + safeNonNeg(s.inputTokens) + safeNonNeg(s.outputTokens),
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
  const safeWallMs = safeNonNeg(run.wallMs);
  if (lanes.length < 2 || safeWallMs <= 0) {
    return [];
  }

  const idleLanes = lanes.filter(
    (lane) =>
      lane.agentId !== criticalPath.bottleneckAgentId &&
      lane.utilizationPct < 55 &&
      lane.idleMs >= safeWallMs * 0.4,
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
  const idlePct = round2(Math.min(100, (avgIdleMs / safeWallMs) * 100));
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

function estimateSpanCostUsd(span: Span, sourceFormat?: AgentRun["sourceFormat"]): number {
  if (span.costUsd !== undefined && Number.isFinite(span.costUsd) && span.costUsd >= 0) {
    return span.costUsd;
  }
  const input = safeNonNeg(span.inputTokens);
  const output = safeNonNeg(span.outputTokens);
  const cached = safeNonNeg(span.cachedTokens);
  if (input === 0 && output === 0 && cached === 0) {
    return 0;
  }
  // Standard frontier coding model baseline ($3/M input, $15/M output, $0.30/M cached).
  // Anthropic / Claude Code reports input_tokens exclusive of cache_read_input_tokens;
  // OpenAI / Codex / OTLP typically report cached tokens as a subset of input_tokens.
  const isAnthropicExclusive =
    sourceFormat === "claude-code" ||
    (span.model ?? "").toLowerCase().includes("claude");
  const billableInput = isAnthropicExclusive ? input : Math.max(0, input - cached);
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
    const criticalSet = new Set(criticalPath.criticalSpanIds);
    const bottleneckSpans = run.spans
      .filter(
        (s) =>
          s.agentId === criticalPath.bottleneckAgentId &&
          criticalSet.has(s.id),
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
    inputTokens += safeNonNeg(span.inputTokens);
    outputTokens += safeNonNeg(span.outputTokens);
    cachedTokens += safeNonNeg(span.cachedTokens);
    estimatedCostUsd += estimateSpanCostUsd(span, run.sourceFormat);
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
