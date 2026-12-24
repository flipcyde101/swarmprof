export type SpanKind = "agent" | "llm" | "tool" | "command" | "system";

export type SpanStatus = "ok" | "error" | "cancelled";

export type TraceFormat =
  | "otlp"
  | "claude-code"
  | "codex"
  | "chrome-trace"
  | "jsonl"
  | "demo";

export type AttributeValue = string | number | boolean;

export interface Span {
  id: string;
  traceId: string;
  parentId?: string;
  agentId: string;
  name: string;
  kind: SpanKind;
  startMs: number;
  endMs: number;
  durationMs: number;
  status: SpanStatus;
  toolName?: string;
  filePath?: string;
  /** File targets of a single multi-file patch, excluding unsuccessful changes. */
  changedFiles?: string[];
  command?: string;
  errorMessage?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  model?: string;
  attributes?: Record<string, AttributeValue>;
}

export interface AgentRun {
  traceId: string;
  sourceFormat: TraceFormat;
  schemaVersion: string;
  startMs: number;
  endMs: number;
  wallMs: number;
  spans: Span[];
  agents: string[];
  metadata?: Record<string, AttributeValue>;
}

export type FindingKind =
  | "CRITICAL_PATH"
  | "DUPLICATE_READ"
  | "RETRY_LOOP"
  | "IDLE_WAIT";

export type FindingSeverity = "critical" | "high" | "medium" | "low";

export interface AutopsyFinding {
  kind: FindingKind;
  severity: FindingSeverity;
  title: string;
  summary: string;
  agentIds: string[];
  spanIds: string[];
  impactMs?: number;
  impactPct?: number;
  wastedTokens?: number;
  occurrences?: number;
  filePath?: string;
  errorSignature?: string;
  recommendation: string;
}

export interface AgentLane {
  agentId: string;
  spanCount: number;
  activeMs: number;
  wallMs: number;
  idleMs: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  costUsd: number;
  utilizationPct: number;
}

export interface CriticalPathAgentShare {
  agentId: string;
  criticalMs: number;
  sharePct: number;
}

export interface CriticalPathSummary {
  totalWallMs: number;
  criticalDurationMs: number;
  criticalSpanIds: string[];
  bottleneckAgentId: string;
  bottleneckMs: number;
  bottleneckPct: number;
  agentBreakdown: CriticalPathAgentShare[];
}

export interface ConcurrencyPoint {
  offsetMs: number;
  activeAgents: number;
}

export interface ConcurrencySummary {
  wallMs: number;
  totalActiveMs: number;
  averageConcurrency: number;
  peakConcurrency: number;
  parallelEfficiencyPct: number;
  agentCount: number;
  timeline: ConcurrencyPoint[];
}

export interface TokenSummary {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
  wastedDuplicateReadTokens: number;
  wastedRetryTokens: number;
  estimatedCostUsd: number;
}

export interface AutopsyReport {
  version: string;
  traceId: string;
  sourceFormat: TraceFormat;
  schemaVersion: string;
  generatedAt: string;
  wallMs: number;
  spanCount: number;
  errorCount: number;
  concurrency: ConcurrencySummary;
  criticalPath: CriticalPathSummary;
  tokens: TokenSummary;
  lanes: AgentLane[];
  findings: AutopsyFinding[];
}

export interface ChromeTraceEvent {
  name: string;
  cat?: string;
  ph: "X" | "M" | "B" | "E" | "i";
  pid: number;
  tid: number;
  ts?: number;
  dur?: number;
  args?: Record<string, unknown>;
}

export interface ChromeTraceDocument {
  displayTimeUnit: "ms" | "ns";
  metadata: {
    generator: string;
    version: string;
    traceId: string;
    sourceFormat: TraceFormat;
    wallMs: number;
    spanCount: number;
  };
  traceEvents: ChromeTraceEvent[];
}
