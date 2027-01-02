import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { editorMutations } from "../editor-tools.js";
import type {
  AgentRun,
  AttributeValue,
  Span,
  SpanKind,
  SpanStatus,
  TraceFormat,
} from "../types.js";

export const PARSER_VERSIONS = {
  otlp: "otlp-genai/v1",
  "claude-code": "claude-code/v1",
  codex: "codex-opencode/v1",
  "chrome-trace": "chrome-trace/v1",
  jsonl: "generic-jsonl/v1",
  demo: "demo/v1",
} as const;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function spanOutcome(status: unknown, attrs?: unknown): Pick<Span, "status" | "attributes"> {
  const value = typeof status === "string" ? status.trim().toLowerCase() : status;
  switch (value) {
    case "error":
    case "failed":
      return { status: "error" };
    case "cancelled":
    case "canceled":
    case "declined":
    case "rejected":
      return { status: "cancelled" };
    case undefined: // A paired result or a complete span may omit status.
    case "ok":
    case "success":
    case "succeeded":
    case "completed":
      if (!isRecord(attrs) || attrs["swarm.incomplete"] !== true) return { status: "ok" };
  }
  // Pending, running, in_progress and unrecognized outcomes cannot confirm a write.
  return { status: "ok", attributes: { "swarm.incomplete": true } };
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

export function normalizeFilePath(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  let normalized = raw.trim().replace(/\\/g, "/");
  normalized = normalized.replace(/^(?:\.\/)+/, "");
  normalized = normalized.replace(/\/+/g, "/");
  return normalized.length > 0 ? normalized : undefined;
}

function toolPath(input: UnknownRecord | undefined): string | undefined {
  return normalizeFilePath(
    asString(input?.filePath) ??
      asString(input?.file_path) ??
      asString(input?.path) ??
      asString(input?.target_file) ??
      asString(input?.notebook_path),
  );
}

// Keep a single timed span (and a single token charge) for the entire patch.
function patchFiles(tool: string | undefined, changes: unknown): string[] | undefined {
  if (tool?.toLowerCase() !== "file_change" || changes === undefined) return undefined;
  if (!Array.isArray(changes)) return [];
  const paths = new Set<string>();
  for (const change of changes) {
    // Chrome exports store normalized paths. Codex emits { path, kind } entries.
    if (isRecord(change)) {
      const { kind } = change;
      if (kind !== undefined && kind !== "add" && kind !== "update" && kind !== "delete") continue;
      if (change.error || change.is_error === true) continue;
      const outcome = spanOutcome(change.status, change.attributes);
      if (outcome.status !== "ok" || outcome.attributes?.["swarm.incomplete"]) continue;
    }
    const path = isRecord(change) ? toolPath(change) : normalizeFilePath(asString(change));
    if (path) paths.add(path);
  }
  return [...paths];
}

function normalizeEpochNumberToMs(value: number): number | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  const abs = Math.abs(value);
  if (abs >= 1e17) {
    return value / 1e6; // nanoseconds -> ms
  }
  if (abs >= 1e14) {
    return value / 1e3; // microseconds -> ms
  }
  if (abs >= 1e11) {
    return value; // milliseconds
  }
  if (abs >= 1e9) {
    return value * 1000; // seconds -> ms
  }
  return value;
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return normalizeEpochNumberToMs(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      try {
        const big = BigInt(trimmed);
        if (big >= 100_000_000_000_000_000n) {
          // nanoseconds
          const ms = Number(big / 1_000n) / 1000;
          return Number.isFinite(ms) ? ms : undefined;
        }
        if (big >= 100_000_000_000_000n) {
          // microseconds
          const ms = Number(big) / 1000;
          return Number.isFinite(ms) ? ms : undefined;
        }
        if (big >= 100_000_000_000n) {
          // milliseconds
          const ms = Number(big);
          return Number.isFinite(ms) ? ms : undefined;
        }
        if (big >= 1_000_000_000n) {
          // seconds
          const ms = Number(big) * 1000;
          return Number.isFinite(ms) ? ms : undefined;
        }
        const ms = Number(big);
        return Number.isFinite(ms) ? ms : undefined;
      } catch {
        return undefined;
      }
    }
    if (/^\d+\.\d+$/.test(trimmed)) {
      return normalizeEpochNumberToMs(Number(trimmed));
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return parsedDate;
    }
  }
  return undefined;
}

function nanoToMs(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    try {
      const ns = BigInt(value.trim());
      const ms = Number(ns / 1_000n) / 1000;
      return Number.isFinite(ms) ? ms : undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value / 1_000_000;
  }
  return undefined;
}

function inferKind(
  toolName?: string,
  command?: string,
  model?: string,
  name?: string,
  explicitKind?: string,
): SpanKind {
  if (
    explicitKind === "agent" ||
    explicitKind === "llm" ||
    explicitKind === "tool" ||
    explicitKind === "command" ||
    explicitKind === "system"
  ) {
    return explicitKind;
  }
  const lowerTool = (toolName ?? "").toLowerCase();
  const lowerName = (name ?? "").toLowerCase();
  if (editorMutations(toolName)) return "tool";
  if (
    command ||
    lowerTool === "bash" ||
    lowerTool === "shell" ||
    lowerTool === "run_command" ||
    lowerTool === "command_execution" ||
    lowerName.startsWith("bash:") ||
    lowerName.startsWith("cmd:")
  ) {
    return "command";
  }
  if (toolName || lowerName.startsWith("tool:") || lowerName.includes("read_file")) {
    return "tool";
  }
  if (
    model ||
    lowerName.startsWith("llm") ||
    lowerName.includes("chat") ||
    lowerName.includes("completion") ||
    lowerName.includes("generate")
  ) {
    return "llm";
  }
  if (
    lowerName.includes("agent") ||
    lowerName.includes("subagent") ||
    lowerName.includes("task")
  ) {
    return "agent";
  }
  return "system";
}

function tryParseJsonRecord(raw: string | undefined): UnknownRecord | undefined {
  if (!raw || (!raw.startsWith("{") && !raw.startsWith("["))) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function buildRun(
  spans: Span[],
  sourceFormat: TraceFormat,
  schemaVersion: string,
  traceIdHint?: string,
  metadata?: Record<string, AttributeValue>,
  preferredAgents?: string[],
): AgentRun {
  const normalizedSpans = spans
    .map((span, idx) => {
      const startMs = Number.isFinite(span.startMs) ? span.startMs : 0;
      const rawEnd = Number.isFinite(span.endMs) ? span.endMs : startMs;
      const clampedEnd = rawEnd >= startMs ? rawEnd : startMs;
      const explicitDur =
        Number.isFinite(span.durationMs) && span.durationMs >= 0
          ? span.durationMs
          : Math.max(0, clampedEnd - startMs);
      const finalEnd = Math.max(clampedEnd, startMs + explicitDur);
      return {
        ...span,
        id: span.id || `span-${idx + 1}`,
        traceId: span.traceId || traceIdHint || "trace-unknown",
        agentId: span.agentId || "main",
        startMs,
        endMs: finalEnd,
        durationMs: Math.max(0, finalEnd - startMs),
        filePath: normalizeFilePath(span.filePath),
      };
    })
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id));

  let startMs = 0;
  let endMs = 0;
  if (normalizedSpans.length > 0) {
    startMs = normalizedSpans[0]!.startMs;
    endMs = normalizedSpans[0]!.endMs;
    for (let i = 1; i < normalizedSpans.length; i++) {
      const s = normalizedSpans[i]!;
      if (s.startMs < startMs) startMs = s.startMs;
      if (s.endMs > endMs) endMs = s.endMs;
    }
  }
  const seenSpanAgents = new Set(normalizedSpans.map((s) => s.agentId));
  const orderedAgents: string[] = [];
  if (preferredAgents) {
    for (const agent of preferredAgents) {
      if (seenSpanAgents.has(agent) && !orderedAgents.includes(agent)) {
        orderedAgents.push(agent);
      }
    }
  }
  for (const agent of seenSpanAgents) {
    if (!orderedAgents.includes(agent)) {
      orderedAgents.push(agent);
    }
  }
  const agents = orderedAgents;
  const traceId =
    traceIdHint ||
    normalizedSpans.find((s) => s.traceId && s.traceId !== "trace-unknown")?.traceId ||
    "trace-unknown";

  return {
    traceId,
    sourceFormat,
    schemaVersion,
    startMs,
    endMs,
    wallMs: Math.max(0, endMs - startMs),
    spans: normalizedSpans,
    agents,
    metadata,
  };
}

function extractOtlpAttributes(rawAttrs: unknown): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  if (!Array.isArray(rawAttrs)) {
    return out;
  }
  for (const item of rawAttrs) {
    if (!isRecord(item)) {
      continue;
    }
    const key = asString(item.key);
    if (!key) {
      continue;
    }
    const val = item.value;
    if (!isRecord(val)) {
      continue;
    }
    if (typeof val.stringValue === "string") {
      out[key] = val.stringValue;
    } else if (typeof val.intValue === "number" || typeof val.intValue === "string") {
      const num = asNumber(val.intValue);
      if (num !== undefined) {
        out[key] = num;
      }
    } else if (typeof val.doubleValue === "number") {
      out[key] = val.doubleValue;
    } else if (typeof val.boolValue === "boolean") {
      out[key] = val.boolValue;
    }
  }
  return out;
}

export function extractOtlpSpans(payload: unknown): Span[] {
  const payloads = Array.isArray(payload) ? payload : [payload];
  const spans: Span[] = [];

  for (const entry of payloads) {
    if (!isRecord(entry) || !Array.isArray(entry.resourceSpans)) {
      continue;
    }
    for (const resourceSpan of entry.resourceSpans) {
      if (!isRecord(resourceSpan)) {
        continue;
      }
      const resource = isRecord(resourceSpan.resource) ? resourceSpan.resource : undefined;
      const resourceAttrs = extractOtlpAttributes(resource?.attributes);
      const defaultAgent =
        asString(resourceAttrs["gen_ai.agent.name"]) ??
        asString(resourceAttrs["gen_ai.agent.id"]) ??
        asString(resourceAttrs["swarm.agent"]) ??
        asString(resourceAttrs["service.name"]) ??
        "main";

      const scopeSpansRaw = Array.isArray(resourceSpan.scopeSpans)
        ? resourceSpan.scopeSpans
        : Array.isArray(resourceSpan.instrumentationLibrarySpans)
          ? resourceSpan.instrumentationLibrarySpans
          : [];

      for (const scopeSpan of scopeSpansRaw) {
        if (!isRecord(scopeSpan) || !Array.isArray(scopeSpan.spans)) {
          continue;
        }
        for (const rawSpan of scopeSpan.spans) {
          if (!isRecord(rawSpan)) {
            continue;
          }
          const spanAttrs = {
            ...resourceAttrs,
            ...extractOtlpAttributes(rawSpan.attributes),
          };

          const parsedStart = nanoToMs(rawSpan.startTimeUnixNano);
          const parsedEnd = nanoToMs(rawSpan.endTimeUnixNano);
          if (parsedStart === undefined && parsedEnd === undefined) {
            continue;
          }
          if (parsedEnd === undefined) spanAttrs["swarm.incomplete"] = true;
          const startMs = parsedStart ?? parsedEnd ?? 0;
          const endMs = Math.max(startMs, parsedEnd ?? startMs);
          const durationMs = Math.max(0, endMs - startMs);

          const agentId =
            asString(spanAttrs["gen_ai.agent.name"]) ??
            asString(spanAttrs["gen_ai.agent.id"]) ??
            asString(spanAttrs["swarm.agent"]) ??
            defaultAgent;

          const toolName =
            asString(spanAttrs["gen_ai.tool.name"]) ??
            asString(spanAttrs["tool.name"]);

          const rawToolArgs =
            asString(spanAttrs["gen_ai.tool.arguments"]) ??
            asString(spanAttrs["tool.arguments"]);
          const parsedToolArgs = tryParseJsonRecord(rawToolArgs);

          const filePath = normalizeFilePath(
            asString(spanAttrs["file.path"]) ??
              asString(spanAttrs["tool.file_path"]) ??
              asString(spanAttrs["code.filepath"]) ??
              toolPath(parsedToolArgs),
          );

          const command =
            asString(spanAttrs["process.command_line"]) ??
            asString(spanAttrs["tool.command"]) ??
            asString(parsedToolArgs?.command);

          const model =
            asString(spanAttrs["gen_ai.response.model"]) ??
            asString(spanAttrs["gen_ai.request.model"]);

          const inputTokens =
            asNumber(spanAttrs["gen_ai.usage.input_tokens"]) ??
            asNumber(spanAttrs["gen_ai.usage.prompt_tokens"]) ??
            asNumber(spanAttrs["swarm.tokens.input"]);

          const outputTokens =
            asNumber(spanAttrs["gen_ai.usage.output_tokens"]) ??
            asNumber(spanAttrs["gen_ai.usage.completion_tokens"]) ??
            asNumber(spanAttrs["swarm.tokens.output"]);

          const cachedTokens =
            asNumber(spanAttrs["gen_ai.usage.cache_read_input_tokens"]) ??
            asNumber(spanAttrs["gen_ai.usage.cached_tokens"]);

          const costUsd =
            asNumber(spanAttrs["gen_ai.usage.cost_usd"]) ??
            asNumber(spanAttrs["swarm.cost_usd"]);

          const statusObj = isRecord(rawSpan.status) ? rawSpan.status : undefined;
          const statusCode = statusObj?.code;
          const isError =
            statusCode === 2 ||
            statusCode === "STATUS_CODE_ERROR" ||
            statusCode === "ERROR" ||
            spanAttrs["error.type"] !== undefined ||
            spanAttrs["error.message"] !== undefined;

          const status: SpanStatus = isError ? "error" : "ok";
          const errorMessage = isError
            ? asString(statusObj?.message) ??
              asString(spanAttrs["error.message"]) ??
              asString(spanAttrs["exception.message"]) ??
              asString(spanAttrs["error.type"]) ??
              "OTLP span error"
            : undefined;

          const name = asString(rawSpan.name) ?? toolName ?? "otlp.span";
          const opName = asString(spanAttrs["gen_ai.operation.name"]);
          const explicitKind = asString(spanAttrs["swarm.kind"]);
          let kind = inferKind(toolName, command, model, name, explicitKind);
          if (opName === "execute_tool") {
            kind = command && !editorMutations(toolName) ? "command" : "tool";
          } else if (opName === "chat" || opName === "text_completion") {
            kind = "llm";
          } else if (opName === "invoke_agent") {
            kind = "agent";
          }

          spans.push({
            id: asString(rawSpan.spanId) ?? `otlp-${randomUUID()}`,
            traceId: asString(rawSpan.traceId) ?? "otlp-trace",
            parentId: asString(rawSpan.parentSpanId),
            agentId,
            name,
            kind,
            startMs,
            endMs,
            durationMs,
            status,
            toolName,
            filePath,
            command,
            errorMessage,
            inputTokens,
            outputTokens,
            cachedTokens,
            costUsd,
            model,
            attributes: spanAttrs,
          });
        }
      }
    }
  }

  return spans;
}

export function parseOtlpJson(payload: unknown): AgentRun {
  const spans = extractOtlpSpans(payload);
  return buildRun(spans, "otlp", PARSER_VERSIONS.otlp);
}

function estimateTokensFromContent(content: unknown): number | undefined {
  if (typeof content === "string" && content.length > 0) {
    return Math.max(1, Math.round(content.length / 4));
  }
  if (Array.isArray(content)) {
    let chars = 0;
    for (const part of content) {
      if (typeof part === "string") {
        chars += part.length;
      } else if (isRecord(part) && typeof part.text === "string") {
        chars += part.text.length;
      }
    }
    if (chars > 0) {
      return Math.max(1, Math.round(chars / 4));
    }
  }
  return undefined;
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === "string") {
        parts.push(item.text);
      }
    }
    return parts.join("\n");
  }
  return undefined;
}

// Call IDs can be local to an agent. Some result records omit the agent entirely.
class PendingTools<T extends { agentId: string }> {
  private readonly byId = new Map<string, Map<string, T>>();

  set(id: string, call: T) {
    const calls = this.byId.get(id) ?? new Map<string, T>();
    calls.set(call.agentId, call);
    this.byId.set(id, calls);
  }

  take(id: string, agentId: string | undefined): T | undefined {
    const calls = this.byId.get(id);
    if (!calls) return undefined;
    if (agentId === undefined && calls.size === 1) agentId = calls.keys().next().value;
    if (agentId === undefined) return undefined;
    const call = calls.get(agentId);
    calls.delete(agentId);
    if (!calls.size) this.byId.delete(id);
    return call;
  }

  *values() {
    for (const calls of this.byId.values()) yield* calls.values();
  }
}

interface ClaudeEvent {
  index: number;
  explicitAgent?: string;
  isSidechain: boolean;
}

interface ClaudeCall extends ClaudeEvent {
  span: Span;
}

interface ClaudeResult extends ClaudeEvent {
  receiptId?: string;
  ts: number;
  block: UnknownRecord;
}

interface ClaudeTools {
  sessionId?: string;
  calls: ClaudeCall[];
  results: ClaudeResult[];
}

function indexClaudeResults(results: ClaudeResult[]) {
  // null marks conflicting copies. Neither a status nor a token count is
  // trustworthy if a receipt changes content or is replayed under another name.
  const byAgent = new Map<string | undefined, ClaudeResult | null>();
  const receipts = new Map<string, ClaudeResult>();
  for (const result of results) {
    const { explicitAgent, receiptId } = result;
    if (receiptId) {
      const replay = receipts.get(receiptId);
      if (replay && replay.explicitAgent !== explicitAgent) {
        byAgent.set(replay.explicitAgent, null);
        byAgent.set(explicitAgent, null);
        continue;
      }
      receipts.set(receiptId, result);
    }
    const previous = byAgent.get(explicitAgent);
    if (previous === undefined) {
      byAgent.set(explicitAgent, result);
    } else if (previous && (
      previous.isSidechain !== result.isSidechain || !isDeepStrictEqual(previous.block, result.block)
    )) {
      byAgent.set(explicitAgent, null);
    }
  }
  return byAgent;
}

// Resolve a whole (session, tool_use_id) group before accepting a fallback.
// A display lane such as "main" is not evidence of an explicit caller.
function pairClaudeTools({ calls, results }: ClaudeTools) {
  if (!calls.length || !results.length) return;
  const counts = new Map<string | undefined, number>();
  for (const call of calls) {
    counts.set(call.explicitAgent, (counts.get(call.explicitAgent) ?? 0) + 1);
  }

  const byAgent = indexClaudeResults(results);
  const [onlyResult] = byAgent.size === 1 ? byAgent.values() : [];
  for (const call of calls) {
    const { span, explicitAgent } = call;
    if (counts.get(explicitAgent) !== 1) continue;
    let result = explicitAgent !== undefined ? byAgent.get(explicitAgent) : undefined;
    if (result === undefined && onlyResult && call.isSidechain === onlyResult.isSidechain) {
      // Never assign a leftover receipt by elimination. An unnamed result
      // can still refer to the sole call preceding it before later ID reuse.
      const beforeReuse = onlyResult.explicitAgent === undefined && call === calls[0] &&
        calls[1] && onlyResult.index < calls[1].index;
      if ((calls.length === 1 || beforeReuse) &&
          (explicitAgent === undefined || onlyResult.explicitAgent === undefined)) {
        result = onlyResult;
      }
    }
    if (!result || result.index <= call.index || result.ts < span.startMs) continue;

    const { block } = result;
    const outcome = spanOutcome(block.is_error === true ? "error" : block.status);
    span.status = outcome.status;
    span.attributes = outcome.attributes;
    if (explicitAgent === undefined && result.explicitAgent !== undefined) {
      span.attributes = { ...span.attributes, "swarm.result_agent_id": result.explicitAgent };
    }
    span.endMs = Math.max(span.startMs + 1, result.ts);
    span.durationMs = span.endMs - span.startMs;
    span.inputTokens ??= asNumber(block.tokens) ?? estimateTokensFromContent(block.content);
    if (span.status === "error") {
      const text = extractToolResultText(block.content) ?? "Tool execution error";
      span.errorMessage = text.split("\n")[0]?.slice(0, 200);
    }
  }
}

export function parseClaudeCodeJsonl(records: UnknownRecord[]): AgentRun {
  const spans: Span[] = [];
  const groups = new Map<string, ClaudeTools>();
  function group(sessionId: string | undefined, id: string) {
    const key = JSON.stringify([sessionId, id]);
    let tools = groups.get(key);
    if (!tools) {
      tools = { sessionId, calls: [], results: [] };
      groups.set(key, tools);
    }
    return tools;
  }

  let sessionTraceId: string | undefined;
  const lastTimestampByAgent = new Map<string, number>();
  let firstRealTs: number | undefined;
  for (const r of records) {
    const candidate = parseTimestampMs(r?.timestamp) ?? parseTimestampMs(r?.createdAt);
    if (candidate !== undefined) {
      firstRealTs = candidate;
      break;
    }
  }
  let fallbackClock = firstRealTs ?? 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) {
      continue;
    }
    const sessionId = asString(rec.sessionId);
    sessionTraceId ??= sessionId;
    const traceId = sessionId ?? "claude-session";

    const explicitAgent =
      asString(rec.agentId) ??
      asString(rec.subagentName) ??
      asString(rec.agent_name);
    const isSidechain = rec.isSidechain === true;
    const agentId =
      explicitAgent ??
      (isSidechain
        ? `subagent-${(sessionId ?? String(i)).slice(0, 8)}`
        : "main");

    const message = isRecord(rec.message) ? rec.message : undefined;
    const role = asString(message?.role) ?? asString(rec.type);
    const content = message?.content;
    const isActionableRecord =
      (role === "assistant" && Boolean(message)) ||
      ((role === "user" || rec.type === "user") && Array.isArray(content));

    const explicitTs =
      parseTimestampMs(rec.timestamp) ?? parseTimestampMs(rec.createdAt);
    if (!isActionableRecord) {
      if (explicitTs !== undefined) {
        fallbackClock = Math.max(fallbackClock, explicitTs);
      }
      continue;
    }

    const ts = explicitTs !== undefined ? explicitTs : (fallbackClock += 1000);
    if (explicitTs !== undefined) {
      fallbackClock = Math.max(fallbackClock, explicitTs);
    }

    const lane = JSON.stringify([sessionId, agentId]);
    const prevAgentTs = lastTimestampByAgent.get(lane);
    lastTimestampByAgent.set(lane, ts);

    const uuid = asString(rec.uuid) ?? `cc-${i + 1}`;
    const parentUuid = asString(rec.parentUuid);

    if (role === "assistant" && message) {
      const usage = isRecord(message.usage) ? message.usage : undefined;
      const inputTokens = asNumber(usage?.input_tokens);
      const outputTokens = asNumber(usage?.output_tokens);
      const cachedTokens = asNumber(usage?.cache_read_input_tokens);
      const model = asString(message.model);

      const rawDuration = asNumber(rec.durationMs);
      const requestedDuration =
        rawDuration !== undefined
          ? Math.max(0, rawDuration)
          : prevAgentTs !== undefined && ts > prevAgentTs
            ? Math.min(ts - prevAgentTs, 60_000)
            : 1000;
      const startMs = Math.max(0, ts - requestedDuration);
      const durationMs = Math.max(0, ts - startMs);

      spans.push({
        id: uuid,
        traceId,
        parentId: parentUuid,
        agentId,
        name: model ? `llm:${model}` : "llm:claude",
        kind: "llm",
        startMs,
        endMs: ts,
        durationMs,
        status: "ok",
        model,
        inputTokens,
        outputTokens,
        cachedTokens,
      });

      if (Array.isArray(content)) {
        for (const [index, block] of content.entries()) {
          if (!isRecord(block) || block.type !== "tool_use") {
            continue;
          }
          const toolUseId = asString(block.id);
          const toolName = asString(block.name) ?? "tool";
          const input = isRecord(block.input) ? block.input : undefined;
          const filePath = toolPath(input);
          const command = asString(input?.command) ?? asString(input?.cmd);
          const label = filePath ? `${toolName} ${filePath}` : command ? `${toolName}: ${command}` : toolName;
          const span: Span = {
            id: toolUseId ?? `${uuid}-tool-${index + 1}`,
            parentId: uuid, traceId, agentId, name: label,
            kind: inferKind(toolName, command, undefined, label),
            startMs: ts, endMs: ts + 250, durationMs: 250,
            ...spanOutcome("pending"),
            toolName, filePath, command, inputTokens: asNumber(input?.tokens),
          };
          spans.push(span);
          // Generated span IDs are for display only.
          if (toolUseId) {
            group(sessionId, toolUseId).calls.push({ index: i, explicitAgent, isSidechain, span });
          }
        }
      }
    } else if ((role === "user" || rec.type === "user") && Array.isArray(content)) {
      for (const [index, block] of content.entries()) {
        if (!isRecord(block) || block.type !== "tool_result") continue;
        const id = asString(block.tool_use_id);
        if (!id) continue;
        const receiptId = asString(rec.uuid) ? `${uuid}:${index}` : undefined;
        group(sessionId, id).results.push({ index: i, explicitAgent, isSidechain, ts, block, receiptId });
      }
    }
  }

  for (const tools of groups.values()) {
    // Only use file-local IDs when the entire transcript omits session IDs.
    if (tools.sessionId || !sessionTraceId) pairClaudeTools(tools);
  }
  return buildRun(spans, "claude-code", PARSER_VERSIONS["claude-code"], sessionTraceId ?? "claude-session");
}

export function parseCodexOrOpenCodeJsonl(records: UnknownRecord[]): AgentRun {
  const spans: Span[] = [];
  const pendingCalls = new PendingTools<
    {
      id: string;
      agentId: string;
      toolName: string;
      filePath?: string;
      command?: string;
      startMs: number;
      parentId?: string;
    }
  >();

  let traceId = "codex-session";
  const turnStartByAgent = new Map<string, number>();
  let firstRealTs: number | undefined;
  for (const r of records) {
    const candidate = parseTimestampMs(r?.timestamp) ?? parseTimestampMs(r?.ts);
    if (candidate !== undefined) {
      firstRealTs = candidate;
      break;
    }
  }
  let clock = firstRealTs ?? 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) {
      continue;
    }
    const threadId = asString(rec.thread_id) ?? asString(rec.sessionID) ?? asString(rec.session_id);
    if (threadId && traceId === "codex-session") {
      traceId = threadId;
    }

    const explicitAgent =
      asString(rec.agent_id) ??
      asString(rec.agentId) ??
      asString(rec.agent);
    const agentId = explicitAgent ?? "codex";
    const explicitTs = parseTimestampMs(rec.timestamp) ?? parseTimestampMs(rec.ts);
    const ts = explicitTs !== undefined ? explicitTs : (clock += 500);
    if (explicitTs !== undefined) {
      clock = Math.max(clock, explicitTs);
    }
    const type = asString(rec.type) ?? "";

    // OpenCode part records
    if (isRecord(rec.part)) {
      const part = rec.part;
      const partType = asString(part.type);
      const state = isRecord(part.state) ? part.state : undefined;
      const time = isRecord(state?.time) ? state.time : undefined;
      const startMs = parseTimestampMs(time?.start) ?? ts;
      const explicitEnd = parseTimestampMs(time?.end);
      const endMs = explicitEnd ?? startMs + 100;

      if (partType === "tool") {
        const toolName = asString(part.tool) ?? "tool";
        const input = isRecord(state?.input) ? state.input : undefined;
        const filePath = toolPath(input);
        const command = asString(input?.command);
        const status = state?.status ?? (explicitEnd === undefined ? "pending" : undefined);
        const outcome = spanOutcome(state?.error !== undefined ? "error" : status);
        const tokensObj = isRecord(rec.tokens) ? rec.tokens : undefined;
        const inputTokens =
          asNumber(tokensObj?.input) ??
          estimateTokensFromContent(state?.output);

        spans.push({
          id: asString(part.callID) ?? asString(part.id) ?? `oc-${i + 1}`,
          traceId,
          agentId,
          name: filePath
            ? `${toolName} ${filePath}`
            : command
              ? `${toolName}: ${command}`
              : toolName,
          kind: inferKind(toolName, command),
          startMs,
          endMs: Math.max(endMs, startMs),
          durationMs: Math.max(0, endMs - startMs),
          ...outcome,
          toolName,
          filePath,
          command,
          errorMessage: outcome.status === "error"
            ? asString(state?.error) ?? "OpenCode tool error"
            : undefined,
          inputTokens,
        });
        continue;
      }
    }

    // Codex CLI JSONL events
    if (type === "turn.started") {
      turnStartByAgent.set(agentId, ts);
      continue;
    }

    if (type === "turn.completed") {
      const usage = isRecord(rec.usage) ? rec.usage : undefined;
      const startMs = turnStartByAgent.get(agentId) ?? Math.max(0, ts - 1000);
      const endMs = Math.max(startMs, ts);
      const durationMs = Math.max(1, endMs - startMs);
      spans.push({
        id: asString(rec.id) ?? `turn-${i + 1}`,
        traceId,
        agentId,
        name: asString(rec.model) ? `llm:${asString(rec.model)}` : "llm:codex-turn",
        kind: "llm",
        startMs,
        endMs,
        durationMs,
        status: "ok",
        model: asString(rec.model),
        inputTokens: asNumber(usage?.input_tokens),
        outputTokens: asNumber(usage?.output_tokens),
        cachedTokens: asNumber(usage?.cached_input_tokens),
      });
      turnStartByAgent.delete(agentId);
      continue;
    }

    if (type === "item.started" || type === "item.completed") {
      const item = isRecord(rec.item) ? rec.item : undefined;
      if (!item) {
        continue;
      }
      const itemId = asString(item.id) ?? `item-${i + 1}`;
      const itemType = asString(item.type) ?? "tool";

      if (type === "item.started") {
        pendingCalls.set(`item:${itemId}`, {
          id: itemId,
          agentId,
          toolName: itemType,
          command: asString(item.command),
          filePath: toolPath(item),
          startMs: ts,
        });
        continue;
      }

      const pending = pendingCalls.take(`item:${itemId}`, explicitAgent);
      const startMs = pending?.startMs ?? Math.max(0, ts - (asNumber(item.duration_ms) ?? 200));
      const endMs = Math.max(startMs, ts);
      const command = asString(item.command) ?? pending?.command;
      const filePath = toolPath(item) ?? pending?.filePath;
      const exitCode = asNumber(item.exit_code);
      const failed = (exitCode !== undefined && exitCode !== 0) || Boolean(item.error);
      const outcome = spanOutcome(failed ? "error" : item.status);
      const errorMessage = outcome.status === "error"
        ? asString(item.stderr) ??
          asString(item.aggregated_output) ??
          asString(item.error) ??
          `Command failed with exit code ${exitCode ?? 1}`
        : undefined;

      spans.push({
        id: itemId,
        traceId,
        agentId: pending?.agentId ?? agentId,
        name: command
          ? `bash: ${command}`
          : filePath
            ? `${itemType} ${filePath}`
            : itemType,
        kind: inferKind(itemType, command),
        startMs,
        endMs,
        durationMs: endMs - startMs,
        ...outcome,
        toolName: itemType,
        command,
        filePath,
        changedFiles: patchFiles(itemType, item.changes),
        errorMessage: errorMessage?.split("\n")[0]?.slice(0, 200),
        inputTokens:
          asNumber(item.tokens) ?? estimateTokensFromContent(item.aggregated_output),
      });
      continue;
    }

    if (type === "response_item" && isRecord(rec.payload)) {
      const payload = rec.payload;
      const payloadType = asString(payload.type);
      if (payloadType === "function_call") {
        const callId = asString(payload.call_id) ?? `call-${i + 1}`;
        const toolName = asString(payload.name) ?? "tool";
        const args = tryParseJsonRecord(asString(payload.arguments));
        pendingCalls.set(`call:${callId}`, {
          id: callId,
          agentId,
          toolName,
          filePath: toolPath(args),
          command: asString(args?.command) ?? asString(args?.cmd),
          startMs: ts,
        });
      } else if (payloadType === "function_call_output") {
        const callId = asString(payload.call_id);
        const pending = callId ? pendingCalls.take(`call:${callId}`, explicitAgent) : undefined;
        if (callId && pending) {
          const endMs = Math.max(pending.startMs + 1, ts);
          const outputStr = asString(payload.output) ?? "";
          const inferredKind = inferKind(pending.toolName, pending.command);
          const isCommandSpan = inferredKind === "command";
          const isError =
            payload.is_error === true ||
            (isCommandSpan &&
              (/exit code:\s*[1-9]/i.test(outputStr) ||
                /\berror\s+TS\d+/.test(outputStr) ||
                /\bFAIL\b/.test(outputStr)));
          const outcome = spanOutcome(isError ? "error" : payload.status);
          spans.push({
            id: pending.id,
            traceId,
            agentId: pending.agentId,
            name: pending.filePath
              ? `${pending.toolName} ${pending.filePath}`
              : pending.command
                ? `${pending.toolName}: ${pending.command}`
                : pending.toolName,
            kind: inferredKind,
            startMs: pending.startMs,
            endMs,
            durationMs: endMs - pending.startMs,
            ...outcome,
            toolName: pending.toolName,
            filePath: pending.filePath,
            command: pending.command,
            errorMessage: outcome.status === "error" ? outputStr.split("\n")[0]?.slice(0, 200) : undefined,
            inputTokens: estimateTokensFromContent(outputStr),
          });
        }
      }
    }
  }

  for (const pending of pendingCalls.values()) {
    const endMs = pending.startMs + 250;
    spans.push({
      id: pending.id,
      traceId,
      parentId: pending.parentId,
      agentId: pending.agentId,
      name: pending.filePath
        ? `${pending.toolName} ${pending.filePath}`
        : pending.command
          ? `${pending.toolName}: ${pending.command}`
          : pending.toolName,
      kind: inferKind(pending.toolName, pending.command),
      startMs: pending.startMs,
      endMs,
      durationMs: 250,
      ...spanOutcome("pending"),
      toolName: pending.toolName,
      filePath: pending.filePath,
      command: pending.command,
    });
  }

  return buildRun(spans, "codex", PARSER_VERSIONS.codex, traceId);
}

function chromeOutcome(args?: UnknownRecord) {
  const outcome = spanOutcome(args?.status, args);
  const resultAgent = asString(args?.["swarm.result_agent_id"]);
  if (resultAgent) outcome.attributes = { ...outcome.attributes, "swarm.result_agent_id": resultAgent };
  return outcome;
}

export function parseChromeTrace(payload: unknown): AgentRun {
  const events: unknown[] = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.traceEvents)
      ? payload.traceEvents
      : [];

  const threadNames = new Map<string, string>();
  const threadOrder: Array<{ tid: number; name: string }> = [];
  for (const ev of events) {
    if (!isRecord(ev) || ev.ph !== "M" || ev.name !== "thread_name") {
      continue;
    }
    const key = `${String(ev.pid ?? 1)}:${String(ev.tid ?? 1)}`;
    const args = isRecord(ev.args) ? ev.args : undefined;
    const tName = asString(args?.name);
    if (tName) {
      threadNames.set(key, tName);
      threadOrder.push({ tid: asNumber(ev.tid) ?? 0, name: tName });
    }
  }
  const preferredAgents = threadOrder
    .sort((a, b) => a.tid - b.tid)
    .map((entry) => entry.name);

  const spans: Span[] = [];
  const openStack = new Map<string, Array<{ name: string; cat?: string; startMs: number; args?: UnknownRecord }>>();

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!isRecord(ev)) {
      continue;
    }
    const ph = asString(ev.ph);
    if (!ph || ph === "M") {
      continue;
    }
    const pid = String(ev.pid ?? 1);
    const tid = String(ev.tid ?? 1);
    const key = `${pid}:${tid}`;
    const args = isRecord(ev.args) ? ev.args : undefined;
    const agentId =
      asString(args?.agentId) ??
      threadNames.get(key) ??
      `lane-${tid}`;

    const tsUs = asNumber(ev.ts) ?? 0;
    const tsMs = tsUs / 1000;

    if (ph === "X") {
      const durUs = asNumber(ev.dur) ?? 0;
      const durMs = Math.max(0, durUs / 1000);
      const name = asString(ev.name) ?? `event-${i + 1}`;
      const toolName = asString(args?.toolName);
      const filePath = toolPath(args);
      const command = asString(args?.command);
      const model = asString(args?.model);

      spans.push({
        id: asString(args?.spanId) ?? `ct-${i + 1}`,
        traceId: asString(args?.traceId) ?? "chrome-trace",
        parentId: asString(args?.parentId),
        agentId,
        name,
        kind: inferKind(toolName, command, model, name, asString(args?.kind) ?? asString(ev.cat)),
        startMs: tsMs,
        endMs: tsMs + durMs,
        durationMs: durMs,
        ...chromeOutcome(args),
        toolName,
        filePath,
        changedFiles: patchFiles(toolName, args?.changedFiles ?? args?.changes),
        command,
        errorMessage: asString(args?.errorMessage),
        inputTokens: asNumber(args?.inputTokens),
        outputTokens: asNumber(args?.outputTokens),
        cachedTokens: asNumber(args?.cachedTokens),
        costUsd: asNumber(args?.costUsd),
        model,
      });
    } else if (ph === "B") {
      const stack = openStack.get(key) ?? [];
      stack.push({
        name: asString(ev.name) ?? `event-${i + 1}`,
        cat: asString(ev.cat),
        startMs: tsMs,
        args,
      });
      openStack.set(key, stack);
    } else if (ph === "E") {
      const stack = openStack.get(key);
      const open = stack?.pop();
      if (open) {
        const mergedArgs: UnknownRecord = {
          ...(open.args ?? {}),
          ...(args ?? {}),
        };
        const endMs = Math.max(open.startMs, tsMs);
        const durMs = endMs - open.startMs;
        const toolName = asString(mergedArgs.toolName);
        const command = asString(mergedArgs.command);
        const model = asString(mergedArgs.model);
        spans.push({
          id: asString(mergedArgs.spanId) ?? `ct-${i + 1}`,
          traceId: asString(mergedArgs.traceId) ?? "chrome-trace",
          parentId: asString(mergedArgs.parentId),
          agentId,
          name: open.name,
          kind: inferKind(
            toolName,
            command,
            model,
            open.name,
            asString(mergedArgs.kind) ?? open.cat,
          ),
          startMs: open.startMs,
          endMs,
          durationMs: durMs,
          ...chromeOutcome(mergedArgs),
          toolName,
          filePath: toolPath(mergedArgs),
          changedFiles: patchFiles(toolName, mergedArgs.changedFiles ?? mergedArgs.changes),
          command,
          errorMessage: asString(mergedArgs.errorMessage),
          inputTokens: asNumber(mergedArgs.inputTokens),
          outputTokens: asNumber(mergedArgs.outputTokens),
          cachedTokens: asNumber(mergedArgs.cachedTokens),
          costUsd: asNumber(mergedArgs.costUsd),
          model,
        });
      }
    }
  }

  const meta =
    isRecord(payload) && isRecord(payload.metadata) ? payload.metadata : undefined;
  return buildRun(
    spans,
    "chrome-trace",
    PARSER_VERSIONS["chrome-trace"],
    asString(meta?.traceId),
    undefined,
    preferredAgents,
  );
}

function parseGenericRecord(rec: UnknownRecord, idx: number, fallbackTraceId: string): Span {
  const startMs =
    parseTimestampMs(rec.startMs ?? rec.start_ms ?? rec.start ?? rec.timestamp ?? rec.ts) ?? 0;
  const durationExplicit = asNumber(rec.durationMs ?? rec.duration_ms ?? rec.duration ?? rec.dur);
  const endExplicit = parseTimestampMs(rec.endMs ?? rec.end_ms ?? rec.end);
  const endMs =
    endExplicit !== undefined
      ? Math.max(startMs, endExplicit)
      : startMs + Math.max(0, durationExplicit ?? 0);
  const durationMs = durationExplicit ?? Math.max(0, endMs - startMs);

  const toolName = asString(rec.toolName ?? rec.tool_name ?? rec.tool);
  const input = isRecord(rec.input) ? rec.input : undefined;
  const filePath = toolPath(rec) ?? normalizeFilePath(asString(rec.file)) ?? toolPath(input);
  const command = asString(rec.command ?? rec.cmd ?? input?.command);
  const model = asString(rec.model);
  const name =
    asString(rec.name) ??
    (filePath ? `${toolName ?? "read"} ${filePath}` : command ? `cmd: ${command}` : `span-${idx + 1}`);
  const errorMessage = asString(rec.errorMessage ?? rec.error_message ?? rec.error);
  const hasEnd = endExplicit !== undefined || durationExplicit !== undefined;
  const status = rec.status ?? (hasEnd ? undefined : "pending");

  return {
    id: asString(rec.id ?? rec.spanId ?? rec.span_id) ?? `span-${idx + 1}`,
    traceId: asString(rec.traceId ?? rec.trace_id) ?? fallbackTraceId,
    parentId: asString(rec.parentId ?? rec.parent_id),
    agentId: asString(rec.agentId ?? rec.agent_id ?? rec.agent ?? rec.lane) ?? "main",
    name,
    kind: inferKind(toolName, command, model, name, asString(rec.kind)),
    startMs,
    endMs,
    durationMs,
    ...spanOutcome(errorMessage ? "error" : status, rec.attributes),
    toolName,
    filePath,
    changedFiles: patchFiles(toolName, rec.changes ?? rec.changedFiles),
    command,
    errorMessage,
    inputTokens: asNumber(rec.inputTokens ?? rec.input_tokens),
    outputTokens: asNumber(rec.outputTokens ?? rec.output_tokens),
    cachedTokens: asNumber(rec.cachedTokens ?? rec.cached_tokens),
    costUsd: asNumber(rec.costUsd ?? rec.cost_usd),
    model,
  };
}

export function parseGenericJsonl(records: UnknownRecord[], traceIdHint?: string): AgentRun {
  const traceId = traceIdHint ?? "jsonl-trace";
  const spans = records.map((rec, idx) => parseGenericRecord(rec, idx, traceId));
  return buildRun(spans, "jsonl", PARSER_VERSIONS.jsonl, traceId);
}

function parseJsonlLines(raw: string): UnknownRecord[] {
  const records: UnknownRecord[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed)) {
        records.push(parsed);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSONL on line ${i + 1}: ${message}`);
    }
  }
  return records;
}

function isClaudeCodeRecords(records: UnknownRecord[]): boolean {
  return records.some(
    (rec) =>
      (rec.type === "assistant" || rec.type === "user") &&
      isRecord(rec.message) &&
      ("sessionId" in rec || "uuid" in rec || Array.isArray(rec.message.content)),
  );
}

function isCodexOrOpenCodeRecords(records: UnknownRecord[]): boolean {
  return records.some((rec) => {
    const t = asString(rec.type);
    return (
      t === "turn.started" ||
      t === "turn.completed" ||
      t === "item.started" ||
      t === "item.completed" ||
      t === "response_item" ||
      isRecord(rec.part)
    );
  });
}

export function detectTraceFormat(raw: string): TraceFormat {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "jsonl";
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        if (Array.isArray(parsed.resourceSpans)) {
          return "otlp";
        }
        if (Array.isArray(parsed.traceEvents)) {
          return "chrome-trace";
        }
        if (Array.isArray(parsed.spans)) {
          return "jsonl";
        }
      }
      if (Array.isArray(parsed) && parsed.length > 0 && isRecord(parsed[0])) {
        if ("resourceSpans" in parsed[0]) {
          return "otlp";
        }
        if ("ph" in parsed[0] && "ts" in parsed[0]) {
          return "chrome-trace";
        }
        const recs = parsed.filter(isRecord);
        if (isClaudeCodeRecords(recs)) {
          return "claude-code";
        }
        if (isCodexOrOpenCodeRecords(recs)) {
          return "codex";
        }
        return "jsonl";
      }
    } catch {
      // Fall through to JSONL detection
    }
  }

  const records = parseJsonlLines(trimmed);
  if (records.some((r) => Array.isArray(r.resourceSpans))) {
    return "otlp";
  }
  if (isClaudeCodeRecords(records)) {
    return "claude-code";
  }
  if (isCodexOrOpenCodeRecords(records)) {
    return "codex";
  }
  if (records.some((r) => "ph" in r && "ts" in r)) {
    return "chrome-trace";
  }
  return "jsonl";
}

export function parseTrace(raw: string, formatHint?: TraceFormat): AgentRun {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Trace input is empty.");
  }

  const format = formatHint ?? detectTraceFormat(trimmed);

  if (format === "otlp") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parseOtlpJson(parsed);
    } catch {
      const records = parseJsonlLines(trimmed);
      return parseOtlpJson(records);
    }
  }

  if (format === "chrome-trace") {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parseChromeTrace(parsed);
    } catch {
      const records = parseJsonlLines(trimmed);
      return parseChromeTrace(records);
    }
  }

  if (format === "claude-code") {
    const records = parseJsonlLines(trimmed);
    return parseClaudeCodeJsonl(records);
  }

  if (format === "codex") {
    const records = parseJsonlLines(trimmed);
    return parseCodexOrOpenCodeJsonl(records);
  }

  // Generic JSON or JSONL fallback
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && Array.isArray(parsed.spans)) {
      const spanRecs = parsed.spans.filter(isRecord);
      return parseGenericJsonl(spanRecs, asString(parsed.traceId));
    }
    if (Array.isArray(parsed)) {
      return parseGenericJsonl(parsed.filter(isRecord));
    }
    if (isRecord(parsed)) {
      return parseGenericJsonl([parsed]);
    }
  } catch {
    // Parse as JSONL
  }

  const records = parseJsonlLines(trimmed);
  return parseGenericJsonl(records);
}

export function parseTraceFile(filePath: string, formatHint?: TraceFormat): AgentRun {
  const raw = readFileSync(filePath, "utf8");
  return parseTrace(raw, formatHint);
}
