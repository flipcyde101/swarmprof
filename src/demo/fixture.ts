import type { AgentRun, Span } from "../types.js";

const DEMO_TRACE_ID = "swarm-demo-oauth2-refresh";
const BASE_MS = 1_763_750_000_000;

const TSC_ERROR =
  "TS2345: Argument of type 'RefreshToken | undefined' is not assignable to parameter of type 'string' in tests/session-refresh.test.ts(42,19)";

function span(
  id: string,
  agentId: string,
  name: string,
  kind: Span["kind"],
  offsetStartMs: number,
  offsetEndMs: number,
  extra: Partial<Omit<Span, "id" | "traceId" | "agentId" | "name" | "kind" | "startMs" | "endMs" | "durationMs">> = {},
): Span {
  const startMs = BASE_MS + offsetStartMs;
  const endMs = BASE_MS + offsetEndMs;
  return {
    id,
    traceId: DEMO_TRACE_ID,
    agentId,
    name,
    kind,
    startMs,
    endMs,
    durationMs: endMs - startMs,
    status: extra.status ?? "ok",
    ...extra,
  };
}

export function createDemoRun(): AgentRun {
  const spans: Span[] = [
    // Coordinator lane: plans, dispatches, then synthesizes at the end
    span("sp-coord-1", "coordinator", "llm:claude-sonnet-4 (plan task)", "llm", 0, 6000, {
      model: "claude-sonnet-4",
      inputTokens: 3400,
      outputTokens: 950,
      cachedTokens: 1200,
    }),
    span("sp-coord-2", "coordinator", "dispatch_subagents (3 workers)", "tool", 6000, 8000, {
      parentId: "sp-coord-1",
      toolName: "dispatch_subagents",
    }),
    span("sp-coord-3", "coordinator", "llm:claude-sonnet-4 (merge summary)", "llm", 112000, 117500, {
      parentId: "sp-coord-2",
      model: "claude-sonnet-4",
      inputTokens: 6200,
      outputTokens: 1100,
      cachedTokens: 2800,
    }),
    span("sp-coord-4", "coordinator", "bash: git diff --stat", "command", 117500, 120000, {
      parentId: "sp-coord-3",
      toolName: "bash",
      command: "git diff --stat",
    }),

    // Backend developer lane
    span("sp-be-1", "backend-dev", "read_file src/schema.ts", "tool", 8000, 10200, {
      parentId: "sp-coord-2",
      toolName: "read_file",
      filePath: "src/schema.ts",
      inputTokens: 4200,
    }),
    span("sp-be-2", "backend-dev", "read_file src/auth/tokens.ts", "tool", 10200, 11800, {
      parentId: "sp-be-1",
      toolName: "read_file",
      filePath: "src/auth/tokens.ts",
      inputTokens: 2600,
    }),
    span("sp-be-3", "backend-dev", "llm:claude-sonnet-4 (token rotation)", "llm", 11800, 22000, {
      parentId: "sp-be-2",
      model: "claude-sonnet-4",
      inputTokens: 8100,
      outputTokens: 1900,
      cachedTokens: 3200,
    }),
    span("sp-be-4", "backend-dev", "edit_file src/auth/tokens.ts", "tool", 22000, 25500, {
      parentId: "sp-be-3",
      toolName: "edit_file",
      filePath: "src/auth/tokens.ts",
    }),
    span("sp-be-5", "backend-dev", "llm:claude-sonnet-4 (session route)", "llm", 25500, 31000, {
      parentId: "sp-be-4",
      model: "claude-sonnet-4",
      inputTokens: 7400,
      outputTokens: 1400,
      cachedTokens: 4100,
    }),
    span("sp-be-6", "backend-dev", "edit_file src/routes/session.ts", "tool", 31000, 33500, {
      parentId: "sp-be-5",
      toolName: "edit_file",
      filePath: "src/routes/session.ts",
    }),
    span("sp-be-7", "backend-dev", "bash: vitest run tests/auth.test.ts", "command", 33500, 40000, {
      parentId: "sp-be-6",
      toolName: "bash",
      command: "vitest run tests/auth.test.ts",
      inputTokens: 650,
    }),

    // Frontend developer lane
    span("sp-fe-1", "frontend-dev", "read_file src/schema.ts", "tool", 8500, 10700, {
      parentId: "sp-coord-2",
      toolName: "read_file",
      filePath: "src/schema.ts",
      inputTokens: 4200,
    }),
    span("sp-fe-2", "frontend-dev", "read_file src/ui/useSession.ts", "tool", 10700, 12500, {
      parentId: "sp-fe-1",
      toolName: "read_file",
      filePath: "src/ui/useSession.ts",
      inputTokens: 3100,
    }),
    span("sp-fe-3", "frontend-dev", "llm:claude-sonnet-4 (refresh hook)", "llm", 12500, 24000, {
      parentId: "sp-fe-2",
      model: "claude-sonnet-4",
      inputTokens: 9200,
      outputTokens: 2100,
      cachedTokens: 3800,
    }),
    span("sp-fe-4", "frontend-dev", "edit_file src/ui/useSession.ts", "tool", 24000, 27500, {
      parentId: "sp-fe-3",
      toolName: "edit_file",
      filePath: "src/ui/useSession.ts",
    }),
    span("sp-fe-5", "frontend-dev", "llm:claude-sonnet-4 (retry client)", "llm", 27500, 34000, {
      parentId: "sp-fe-4",
      model: "claude-sonnet-4",
      inputTokens: 6800,
      outputTokens: 1350,
      cachedTokens: 3500,
    }),
    span("sp-fe-6", "frontend-dev", "edit_file src/ui/apiClient.ts", "tool", 34000, 36500, {
      parentId: "sp-fe-5",
      toolName: "edit_file",
      filePath: "src/ui/apiClient.ts",
    }),
    span("sp-fe-7", "frontend-dev", "bash: npm run build", "command", 36500, 44000, {
      parentId: "sp-fe-6",
      toolName: "bash",
      command: "npm run build",
      inputTokens: 480,
    }),

    // Subagent tester lane: critical path bottleneck + duplicate reads + 5x identical tsc failure loop
    span("sp-test-1", "subagent-tester", "read_file src/schema.ts", "tool", 8200, 10400, {
      parentId: "sp-coord-2",
      toolName: "read_file",
      filePath: "src/schema.ts",
      inputTokens: 4200,
    }),
    span("sp-test-2", "subagent-tester", "read_file src/auth/tokens.ts", "tool", 10400, 12000, {
      parentId: "sp-test-1",
      toolName: "read_file",
      filePath: "src/auth/tokens.ts",
      inputTokens: 2600,
    }),
    span("sp-test-3", "subagent-tester", "llm:claude-sonnet-4 (write tests)", "llm", 12000, 19000, {
      parentId: "sp-test-2",
      model: "claude-sonnet-4",
      inputTokens: 7900,
      outputTokens: 1800,
      cachedTokens: 2400,
    }),
    span("sp-test-4", "subagent-tester", "write_file tests/session-refresh.test.ts", "tool", 19000, 21500, {
      parentId: "sp-test-3",
      toolName: "write_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Retry attempt 1
    span("sp-test-5", "subagent-tester", "bash: tsc --noEmit", "command", 21500, 30500, {
      parentId: "sp-test-4",
      toolName: "bash",
      command: "tsc --noEmit",
      status: "error",
      errorMessage: TSC_ERROR,
      inputTokens: 1800,
      outputTokens: 120,
    }),
    span("sp-test-6", "subagent-tester", "llm:claude-sonnet-4 (diagnose #1)", "llm", 30500, 36000, {
      parentId: "sp-test-5",
      model: "claude-sonnet-4",
      inputTokens: 8600,
      outputTokens: 850,
      cachedTokens: 5200,
    }),
    span("sp-test-7", "subagent-tester", "edit_file tests/session-refresh.test.ts", "tool", 36000, 38000, {
      parentId: "sp-test-6",
      toolName: "edit_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Retry attempt 2
    span("sp-test-8", "subagent-tester", "bash: tsc --noEmit", "command", 38000, 47000, {
      parentId: "sp-test-7",
      toolName: "bash",
      command: "tsc --noEmit",
      status: "error",
      errorMessage: TSC_ERROR,
      inputTokens: 1800,
      outputTokens: 120,
    }),
    span("sp-test-9", "subagent-tester", "llm:claude-sonnet-4 (diagnose #2)", "llm", 47000, 52500, {
      parentId: "sp-test-8",
      model: "claude-sonnet-4",
      inputTokens: 9100,
      outputTokens: 900,
      cachedTokens: 5600,
    }),
    span("sp-test-10", "subagent-tester", "edit_file tests/session-refresh.test.ts", "tool", 52500, 54500, {
      parentId: "sp-test-9",
      toolName: "edit_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Retry attempt 3
    span("sp-test-11", "subagent-tester", "bash: tsc --noEmit", "command", 54500, 63500, {
      parentId: "sp-test-10",
      toolName: "bash",
      command: "tsc --noEmit",
      status: "error",
      errorMessage: TSC_ERROR,
      inputTokens: 1800,
      outputTokens: 120,
    }),
    span("sp-test-12", "subagent-tester", "llm:claude-sonnet-4 (diagnose #3)", "llm", 63500, 69000, {
      parentId: "sp-test-11",
      model: "claude-sonnet-4",
      inputTokens: 9400,
      outputTokens: 920,
      cachedTokens: 5900,
    }),
    span("sp-test-13", "subagent-tester", "edit_file tests/session-refresh.test.ts", "tool", 69000, 71000, {
      parentId: "sp-test-12",
      toolName: "edit_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Retry attempt 4
    span("sp-test-14", "subagent-tester", "bash: tsc --noEmit", "command", 71000, 80000, {
      parentId: "sp-test-13",
      toolName: "bash",
      command: "tsc --noEmit",
      status: "error",
      errorMessage: TSC_ERROR,
      inputTokens: 1800,
      outputTokens: 120,
    }),
    span("sp-test-15", "subagent-tester", "llm:claude-sonnet-4 (diagnose #4)", "llm", 80000, 85500, {
      parentId: "sp-test-14",
      model: "claude-sonnet-4",
      inputTokens: 9700,
      outputTokens: 960,
      cachedTokens: 6100,
    }),
    span("sp-test-16", "subagent-tester", "edit_file tests/session-refresh.test.ts", "tool", 85500, 87500, {
      parentId: "sp-test-15",
      toolName: "edit_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Retry attempt 5
    span("sp-test-17", "subagent-tester", "bash: tsc --noEmit", "command", 87500, 96500, {
      parentId: "sp-test-16",
      toolName: "bash",
      command: "tsc --noEmit",
      status: "error",
      errorMessage: TSC_ERROR,
      inputTokens: 1800,
      outputTokens: 120,
    }),
    span("sp-test-18", "subagent-tester", "llm:claude-sonnet-4 (fix mock type)", "llm", 96500, 101500, {
      parentId: "sp-test-17",
      model: "claude-sonnet-4",
      inputTokens: 10200,
      outputTokens: 1100,
      cachedTokens: 6400,
    }),
    span("sp-test-19", "subagent-tester", "edit_file tests/session-refresh.test.ts", "tool", 101500, 103500, {
      parentId: "sp-test-18",
      toolName: "edit_file",
      filePath: "tests/session-refresh.test.ts",
    }),

    // Finally passes
    span("sp-test-20", "subagent-tester", "bash: tsc --noEmit", "command", 103500, 107500, {
      parentId: "sp-test-19",
      toolName: "bash",
      command: "tsc --noEmit",
      inputTokens: 420,
    }),
    span("sp-test-21", "subagent-tester", "bash: vitest run tests/session-refresh.test.ts", "command", 107500, 112000, {
      parentId: "sp-test-20",
      toolName: "bash",
      command: "vitest run tests/session-refresh.test.ts",
      inputTokens: 590,
    }),
  ];

  const sorted = spans.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  return {
    traceId: DEMO_TRACE_ID,
    sourceFormat: "demo",
    schemaVersion: "demo/v1",
    startMs: BASE_MS,
    endMs: BASE_MS + 120000,
    wallMs: 120000,
    spans: sorted,
    agents: ["coordinator", "backend-dev", "frontend-dev", "subagent-tester"],
    metadata: {
      scenario: "OAuth2 session refresh across API and web app",
      agentCount: 4,
    },
  };
}
