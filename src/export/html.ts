import type { AgentRun, AutopsyReport } from "../types.js";
import { buildChromeTrace } from "./chrome-trace.js";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeJsonForScript(data: unknown): string {
  return (JSON.stringify(data) ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function exportHtml(run: AgentRun, report: AutopsyReport): string {
  const payload = {
    run,
    report,
    chromeTrace: buildChromeTrace(run),
  };

  const title = `swarmprof | ${escapeHtml(run.traceId)}`;
  const embeddedJson = safeJsonForScript(payload);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-alt: #1c222b;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --critical: #f85149;
    --high: #f0883e;
    --medium: #d29922;
    --low: #3fb950;
    --gold: #f2cc60;
    --llm: #388bfd;
    --tool: #2ea043;
    --command: #a371f7;
    --agent: #56d364;
    --system: #6e7681;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 13px;
    line-height: 1.45;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
  }
  header.topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 18px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    letter-spacing: 0.02em;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--panel-alt);
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  button {
    background: var(--panel-alt);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 11px;
    font-size: 12px;
    cursor: pointer;
    transition: border-color 0.12s ease, background 0.12s ease;
  }
  button:hover {
    border-color: var(--accent);
    background: #212833;
  }
  button.primary {
    background: #1f6feb;
    border-color: #388bfd;
    color: #ffffff;
    font-weight: 600;
  }
  button.primary:hover {
    background: #388bfd;
  }
  button.active {
    border-color: var(--accent);
    background: rgba(88, 166, 255, 0.16);
    color: #ffffff;
  }
  main {
    padding: 14px 18px 24px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .banner {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
    gap: 10px;
  }
  .kpi {
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
  }
  .kpi-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
  }
  .kpi-value {
    font-size: 18px;
    font-weight: 700;
    margin-top: 3px;
  }
  .kpi-sub {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
  }
  .findings-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .findings-header h2 {
    margin: 0;
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
  }
  .findings-list {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(310px, 1fr));
    gap: 10px;
  }
  .finding-card {
    background: var(--panel-alt);
    border: 1px solid var(--border);
    border-left: 4px solid var(--accent);
    border-radius: 6px;
    padding: 10px 12px;
    cursor: pointer;
    transition: border-color 0.12s ease, background 0.12s ease;
  }
  .finding-card:hover {
    background: #232b36;
  }
  .finding-card.selected {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .finding-card.sev-critical { border-left-color: var(--critical); }
  .finding-card.sev-high { border-left-color: var(--high); }
  .finding-card.sev-medium { border-left-color: var(--medium); }
  .finding-card.sev-low { border-left-color: var(--low); }
  .finding-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 4px;
  }
  .badge {
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 4px;
    letter-spacing: 0.04em;
  }
  .badge.sev-critical { background: rgba(248, 81, 73, 0.2); color: #ff7b72; }
  .badge.sev-high { background: rgba(240, 136, 62, 0.2); color: #ffa657; }
  .badge.sev-medium { background: rgba(210, 153, 34, 0.2); color: #e3b341; }
  .badge.sev-low { background: rgba(63, 185, 80, 0.2); color: #7ee787; }
  .badge.kind { background: rgba(88, 166, 255, 0.15); color: #79c0ff; }
  .finding-title {
    font-weight: 600;
    margin-bottom: 4px;
  }
  .finding-summary {
    color: var(--muted);
    font-size: 12px;
    margin-bottom: 5px;
  }
  .finding-rec {
    font-size: 11px;
    color: #a5d6ff;
  }
  .toolbar {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .toolbar-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .toolbar input[type="text"] {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 12px;
    min-width: 210px;
  }
  .toolbar label.toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
  }
  .viewer-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--panel-alt);
    font-size: 11px;
    color: var(--muted);
  }
  .legend-items {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    align-items: center;
  }
  .swatch {
    display: inline-block;
    width: 10px;
    height: 10px;
    border-radius: 2px;
    margin-right: 4px;
    vertical-align: middle;
  }
  .canvas-wrap {
    position: relative;
    width: 100%;
    overflow: hidden;
    background: #0b0f14;
    cursor: grab;
  }
  .canvas-wrap.dragging {
    cursor: grabbing;
  }
  canvas {
    display: block;
    width: 100%;
  }
  .inspector {
    border-top: 1px solid var(--border);
    padding: 10px 12px;
    background: var(--panel-alt);
    font-size: 12px;
    color: var(--muted);
    min-height: 44px;
  }
  .inspector strong {
    color: var(--text);
  }
  .tooltip {
    position: fixed;
    pointer-events: none;
    z-index: 9999;
    display: none;
    max-width: 420px;
    background: rgba(13, 17, 23, 0.96);
    border: 1px solid var(--accent);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
  }
  .tooltip .tt-title {
    font-weight: 700;
    color: var(--text);
    margin-bottom: 4px;
    word-break: break-word;
  }
  .tooltip .tt-row {
    display: flex;
    justify-content: space-between;
    gap: 14px;
    color: var(--muted);
    font-size: 11px;
  }
  .tooltip .tt-row span:last-child {
    color: var(--text);
  }
  .tooltip .tt-err {
    margin-top: 5px;
    padding-top: 5px;
    border-top: 1px solid var(--border);
    color: #ff7b72;
    font-size: 11px;
    word-break: break-word;
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <h1>swarmprof</h1>
    <span class="pill mono" id="trace-meta"></span>
  </div>
  <div class="actions">
    <button id="btn-export-chrome" class="primary" type="button">Export Chrome Trace (.json)</button>
    <button id="btn-export-report" type="button">Export Autopsy (.json)</button>
  </div>
</header>

<main>
  <section class="banner" aria-label="Executive Autopsy">
    <div class="kpi-grid" id="kpi-grid"></div>
    <div class="findings-header">
      <h2>Autopsy Findings (click a finding to highlight spans)</h2>
      <button id="btn-clear-finding" type="button" style="display:none;">Clear Highlight</button>
    </div>
    <div class="findings-list" id="findings-list"></div>
  </section>

  <section class="toolbar" aria-label="Flamegraph Controls">
    <div class="toolbar-group" id="lane-filters"></div>
    <div class="toolbar-group">
      <input id="search-input" type="text" placeholder="Filter spans, files, commands, errors..." />
      <label class="toggle"><input id="chk-critical" type="checkbox" checked /> Critical Path</label>
      <label class="toggle"><input id="chk-errors" type="checkbox" /> Errors Only</label>
      <button id="btn-zoom-in" type="button">Zoom +</button>
      <button id="btn-zoom-out" type="button">Zoom -</button>
      <button id="btn-zoom-reset" type="button">Reset</button>
    </div>
  </section>

  <section class="viewer-card" aria-label="Multi-lane Concurrency Flamegraph">
    <div class="legend">
      <div class="legend-items">
        <span><span class="swatch" style="background:var(--llm)"></span>LLM</span>
        <span><span class="swatch" style="background:var(--tool)"></span>Tool</span>
        <span><span class="swatch" style="background:var(--command)"></span>Command</span>
        <span><span class="swatch" style="background:var(--agent)"></span>Agent</span>
        <span><span class="swatch" style="background:var(--critical)"></span>Error</span>
        <span><span class="swatch" style="background:transparent;border:2px solid var(--gold)"></span>Critical Path</span>
      </div>
      <div class="mono" id="zoom-readout">Wheel to zoom | Drag to pan | Click span to inspect</div>
    </div>
    <div class="canvas-wrap" id="canvas-wrap">
      <canvas id="flame-canvas"></canvas>
    </div>
    <div class="inspector mono" id="inspector">Click any span on the timeline to inspect attributes, tokens, and file paths.</div>
  </section>
</main>

<div class="tooltip" id="tooltip"></div>

<script id="swarmprof-data" type="application/json">${embeddedJson}</script>
<script>
(function () {
  const dataEl = document.getElementById("swarmprof-data");
  const PAYLOAD = JSON.parse(dataEl.textContent || "{}");
  const RUN = PAYLOAD.run;
  const REPORT = PAYLOAD.report;
  const CHROME_TRACE = PAYLOAD.chromeTrace;

  const KIND_COLORS = {
    llm: "#388bfd",
    tool: "#2ea043",
    command: "#a371f7",
    agent: "#56d364",
    system: "#6e7681"
  };

  const state = {
    enabledLanes: new Set(RUN.agents || []),
    search: "",
    showCritical: true,
    errorsOnly: false,
    selectedFindingIdx: -1,
    highlightedSpanIds: new Set(),
    selectedSpanId: null,
    viewStartMs: 0,
    viewEndMs: Math.max(1, RUN.wallMs || 1),
    dragging: false,
    dragStartX: 0,
    dragViewStart: 0,
    dragViewEnd: 0,
    renderedRects: []
  };

  const criticalSet = new Set((REPORT.criticalPath && REPORT.criticalPath.criticalSpanIds) || []);

  function fmtMs(ms) {
    if (ms >= 60000) {
      const m = Math.floor(ms / 60000);
      const s = ((ms % 60000) / 1000).toFixed(1);
      return m + "m " + s + "s";
    }
    if (ms >= 1000) return (ms / 1000).toFixed(2) + "s";
    return Math.round(ms) + "ms";
  }

  function fmtNum(n) {
    return Number(n || 0).toLocaleString("en-US");
  }

  function downloadJson(filename, obj) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  document.getElementById("trace-meta").textContent =
    RUN.traceId + " | " + RUN.sourceFormat + " | " + REPORT.spanCount + " spans";

  document.getElementById("btn-export-chrome").addEventListener("click", function () {
    downloadJson((RUN.traceId || "swarmprof") + "-chrome-trace.json", CHROME_TRACE);
  });

  document.getElementById("btn-export-report").addEventListener("click", function () {
    downloadJson((RUN.traceId || "swarmprof") + "-autopsy.json", REPORT);
  });

  // Render KPI cards
  const kpiGrid = document.getElementById("kpi-grid");
  const wastedTokensTotal =
    (REPORT.tokens.wastedDuplicateReadTokens || 0) + (REPORT.tokens.wastedRetryTokens || 0);
  const kpis = [
    {
      label: "Wall Time",
      value: fmtMs(REPORT.wallMs),
      sub: REPORT.lanes.length + " agents | " + REPORT.spanCount + " spans | " + REPORT.errorCount + " errors"
    },
    {
      label: "Concurrency",
      value: REPORT.concurrency.averageConcurrency + "x avg",
      sub: "Peak " + REPORT.concurrency.peakConcurrency + "x | " + REPORT.concurrency.parallelEfficiencyPct + "% parallel efficiency"
    },
    {
      label: "Critical Bottleneck",
      value: REPORT.criticalPath.bottleneckAgentId,
      sub: fmtMs(REPORT.criticalPath.bottleneckMs) + " (" + REPORT.criticalPath.bottleneckPct + "% of wall time)"
    },
    {
      label: "Wasted Tokens",
      value: fmtNum(wastedTokensTotal),
      sub: fmtNum(REPORT.tokens.wastedDuplicateReadTokens) + " dup reads | " + fmtNum(REPORT.tokens.wastedRetryTokens) + " retries"
    },
    {
      label: "Total Tokens & Est. Cost",
      value: fmtNum(REPORT.tokens.totalTokens),
      sub: "$" + Number(REPORT.tokens.estimatedCostUsd || 0).toFixed(4) + " est. | " + fmtNum(REPORT.tokens.cachedTokens) + " cached"
    }
  ];

  kpis.forEach(function (item) {
    const el = document.createElement("div");
    el.className = "kpi";
    const lbl = document.createElement("div");
    lbl.className = "kpi-label";
    lbl.textContent = item.label;
    const val = document.createElement("div");
    val.className = "kpi-value mono";
    val.textContent = item.value;
    const sub = document.createElement("div");
    sub.className = "kpi-sub";
    sub.textContent = item.sub;
    el.appendChild(lbl);
    el.appendChild(val);
    el.appendChild(sub);
    kpiGrid.appendChild(el);
  });

  // Render findings
  const findingsList = document.getElementById("findings-list");
  const clearFindingBtn = document.getElementById("btn-clear-finding");

  function renderFindings() {
    findingsList.innerHTML = "";
    clearFindingBtn.style.display = state.selectedFindingIdx >= 0 ? "inline-block" : "none";
    if (!REPORT.findings || REPORT.findings.length === 0) {
      const empty = document.createElement("div");
      empty.className = "kpi-sub";
      empty.textContent = "No bottlenecks, duplicate reads, or retry loops detected.";
      findingsList.appendChild(empty);
      return;
    }

    REPORT.findings.forEach(function (f, idx) {
      const card = document.createElement("div");
      card.className = "finding-card sev-" + f.severity + (state.selectedFindingIdx === idx ? " selected" : "");
      card.addEventListener("click", function () {
        if (state.selectedFindingIdx === idx) {
          state.selectedFindingIdx = -1;
          state.highlightedSpanIds = new Set();
        } else {
          state.selectedFindingIdx = idx;
          state.highlightedSpanIds = new Set(f.spanIds || []);
        }
        renderFindings();
        draw();
      });

      const meta = document.createElement("div");
      meta.className = "finding-meta";
      const sevBadge = document.createElement("span");
      sevBadge.className = "badge sev-" + f.severity;
      sevBadge.textContent = f.severity;
      const kindBadge = document.createElement("span");
      kindBadge.className = "badge kind mono";
      kindBadge.textContent = f.kind;
      meta.appendChild(sevBadge);
      meta.appendChild(kindBadge);

      const titleEl = document.createElement("div");
      titleEl.className = "finding-title";
      titleEl.textContent = f.title;

      const summaryEl = document.createElement("div");
      summaryEl.className = "finding-summary";
      summaryEl.textContent = f.summary;

      const recEl = document.createElement("div");
      recEl.className = "finding-rec";
      recEl.textContent = "Fix: " + f.recommendation;

      card.appendChild(meta);
      card.appendChild(titleEl);
      card.appendChild(summaryEl);
      card.appendChild(recEl);
      findingsList.appendChild(card);
    });
  }

  clearFindingBtn.addEventListener("click", function () {
    state.selectedFindingIdx = -1;
    state.highlightedSpanIds = new Set();
    renderFindings();
    draw();
  });

  // Lane filter controls
  const laneFiltersEl = document.getElementById("lane-filters");
  function renderLaneFilters() {
    laneFiltersEl.innerHTML = "";
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.textContent = "All Lanes";
    allBtn.className = state.enabledLanes.size === RUN.agents.length ? "active" : "";
    allBtn.addEventListener("click", function () {
      state.enabledLanes = new Set(RUN.agents);
      renderLaneFilters();
      draw();
    });
    laneFiltersEl.appendChild(allBtn);

    RUN.agents.forEach(function (agent) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mono" + (state.enabledLanes.has(agent) ? " active" : "");
      btn.textContent = agent;
      btn.addEventListener("click", function () {
        if (state.enabledLanes.has(agent)) {
          if (state.enabledLanes.size > 1) {
            state.enabledLanes.delete(agent);
          }
        } else {
          state.enabledLanes.add(agent);
        }
        renderLaneFilters();
        draw();
      });
      laneFiltersEl.appendChild(btn);
    });
  }

  document.getElementById("search-input").addEventListener("input", function (e) {
    state.search = String(e.target.value || "").trim().toLowerCase();
    draw();
  });
  document.getElementById("chk-critical").addEventListener("change", function (e) {
    state.showCritical = Boolean(e.target.checked);
    draw();
  });
  document.getElementById("chk-errors").addEventListener("change", function (e) {
    state.errorsOnly = Boolean(e.target.checked);
    draw();
  });

  function zoomBy(factor, anchorRatio) {
    const ratio = anchorRatio === undefined ? 0.5 : anchorRatio;
    const span = state.viewEndMs - state.viewStartMs;
    const anchor = state.viewStartMs + span * ratio;
    const maxWall = Math.max(1, RUN.wallMs || 1);
    const minWindow = Math.min(10, maxWall);
    const nextSpan = Math.max(minWindow, Math.min(maxWall, span * factor));
    let nextStart = anchor - nextSpan * ratio;
    let nextEnd = nextStart + nextSpan;
    if (nextStart < 0) {
      nextEnd -= nextStart;
      nextStart = 0;
    }
    if (nextEnd > maxWall) {
      nextStart = Math.max(0, nextStart - (nextEnd - maxWall));
      nextEnd = maxWall;
    }
    state.viewStartMs = nextStart;
    state.viewEndMs = nextEnd;
    draw();
  }

  document.getElementById("btn-zoom-in").addEventListener("click", function () { zoomBy(0.65); });
  document.getElementById("btn-zoom-out").addEventListener("click", function () { zoomBy(1.5); });
  document.getElementById("btn-zoom-reset").addEventListener("click", function () {
    state.viewStartMs = 0;
    state.viewEndMs = Math.max(1, RUN.wallMs || 1);
    draw();
  });

  // Layout helper: stack overlapping spans within each lane
  function computeLaneLayouts() {
    const layouts = [];
    const activeAgents = RUN.agents.filter(function (a) { return state.enabledLanes.has(a); });

    activeAgents.forEach(function (agent) {
      const spans = RUN.spans.filter(function (s) {
        if (s.agentId !== agent) return false;
        if (state.errorsOnly && s.status !== "error") return false;
        if (state.search) {
          const hay = [s.name, s.toolName, s.filePath, s.command, s.errorMessage, s.model, s.agentId]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (hay.indexOf(state.search) === -1) return false;
        }
        return true;
      });

      const rowEnds = [];
      const placed = [];
      spans.forEach(function (s) {
        const relStart = s.startMs - RUN.startMs;
        const relEnd = s.endMs - RUN.startMs;
        let row = 0;
        while (row < rowEnds.length && rowEnds[row] > relStart + 0.5) {
          row++;
        }
        rowEnds[row] = relEnd;
        placed.push({ span: s, relStart: relStart, relEnd: relEnd, row: row });
      });

      const laneStat = (REPORT.lanes || []).find(function (l) { return l.agentId === agent; });
      layouts.push({
        agentId: agent,
        rows: Math.max(1, rowEnds.length),
        placed: placed,
        utilizationPct: laneStat ? laneStat.utilizationPct : 0
      });
    });

    return layouts;
  }

  const canvas = document.getElementById("flame-canvas");
  const canvasWrap = document.getElementById("canvas-wrap");
  const tooltip = document.getElementById("tooltip");
  const inspector = document.getElementById("inspector");
  const zoomReadout = document.getElementById("zoom-readout");

  const LABEL_W = 170;
  const RULER_H = 26;
  const SPARK_H = 44;
  const ROW_H = 24;
  const ROW_GAP = 4;
  const LANE_PAD = 10;

  function draw() {
    const layouts = computeLaneLayouts();
    const totalLaneHeight = layouts.reduce(function (acc, l) {
      return acc + l.rows * (ROW_H + ROW_GAP) + LANE_PAD * 2;
    }, 0);
    const width = Math.max(640, canvasWrap.clientWidth || 960);
    const height = Math.max(220, RULER_H + SPARK_H + totalLaneHeight + 16);
    const dpr = window.devicePixelRatio || 1;

    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.height = height + "px";

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const chartW = Math.max(100, width - LABEL_W - 14);
    const viewSpan = Math.max(1, state.viewEndMs - state.viewStartMs);
    const xOf = function (ms) {
      return LABEL_W + ((ms - state.viewStartMs) / viewSpan) * chartW;
    };

    // Ruler
    ctx.fillStyle = "#12171f";
    ctx.fillRect(0, 0, width, RULER_H);
    ctx.strokeStyle = "#30363d";
    ctx.beginPath();
    ctx.moveTo(0, RULER_H);
    ctx.lineTo(width, RULER_H);
    ctx.stroke();

    const tickCount = Math.max(4, Math.floor(chartW / 120));
    ctx.fillStyle = "#8b949e";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let i = 0; i <= tickCount; i++) {
      const t = state.viewStartMs + (viewSpan * i) / tickCount;
      const x = xOf(t);
      ctx.strokeStyle = "#242b35";
      ctx.beginPath();
      ctx.moveTo(x, RULER_H);
      ctx.lineTo(x, height);
      ctx.stroke();
      ctx.fillText(fmtMs(t), Math.min(width - 48, x + 3), 17);
    }

    // Concurrency sparkline
    const sparkTop = RULER_H;
    ctx.fillStyle = "#0f141b";
    ctx.fillRect(0, sparkTop, width, SPARK_H);
    ctx.fillStyle = "#8b949e";
    ctx.font = "11px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctx.fillText("Concurrency", 12, sparkTop + 18);
    ctx.fillStyle = "#58a6ff";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(
      "avg " + REPORT.concurrency.averageConcurrency + "x / peak " + REPORT.concurrency.peakConcurrency + "x",
      12,
      sparkTop + 34
    );

    const timeline = (REPORT.concurrency && REPORT.concurrency.timeline) || [];
    const maxAgents = Math.max(1, REPORT.concurrency.agentCount || 1);
    if (timeline.length > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(LABEL_W, sparkTop + 4, chartW, SPARK_H - 8);
      ctx.clip();

      ctx.beginPath();
      const baseY = sparkTop + SPARK_H - 5;
      const usableH = SPARK_H - 12;
      let started = false;
      for (let i = 0; i < timeline.length; i++) {
        const pt = timeline[i];
        const nextPt = timeline[i + 1];
        const x1 = xOf(pt.offsetMs);
        const x2 = nextPt ? xOf(nextPt.offsetMs) : xOf(RUN.wallMs);
        const y = baseY - (pt.activeAgents / maxAgents) * usableH;
        if (!started) {
          ctx.moveTo(x1, baseY);
          ctx.lineTo(x1, y);
          started = true;
        } else {
          ctx.lineTo(x1, y);
        }
        ctx.lineTo(x2, y);
      }
      ctx.lineTo(xOf(RUN.wallMs), baseY);
      ctx.closePath();
      ctx.fillStyle = "rgba(88, 166, 255, 0.25)";
      ctx.fill();
      ctx.strokeStyle = "#58a6ff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    ctx.strokeStyle = "#30363d";
    ctx.beginPath();
    ctx.moveTo(0, sparkTop + SPARK_H);
    ctx.lineTo(width, sparkTop + SPARK_H);
    ctx.stroke();

    // Draw lanes
    state.renderedRects = [];
    let yCursor = sparkTop + SPARK_H;

    layouts.forEach(function (lane, laneIdx) {
      const laneH = lane.rows * (ROW_H + ROW_GAP) + LANE_PAD * 2;
      ctx.fillStyle = laneIdx % 2 === 0 ? "#0d1117" : "#10161e";
      ctx.fillRect(0, yCursor, width, laneH);

      // Lane label column
      ctx.fillStyle = "#161b22";
      ctx.fillRect(0, yCursor, LABEL_W, laneH);
      ctx.fillStyle = "#e6edf3";
      ctx.font = "600 12px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(lane.agentId.slice(0, 20), 12, yCursor + 20);
      ctx.fillStyle = "#8b949e";
      ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
      ctx.fillText(lane.utilizationPct + "% util", 12, yCursor + 35);

      ctx.strokeStyle = "#242b35";
      ctx.beginPath();
      ctx.moveTo(LABEL_W, yCursor);
      ctx.lineTo(LABEL_W, yCursor + laneH);
      ctx.moveTo(0, yCursor + laneH);
      ctx.lineTo(width, yCursor + laneH);
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.rect(LABEL_W, yCursor, chartW, laneH);
      ctx.clip();

      const hasFindingHighlight = state.highlightedSpanIds.size > 0;
      lane.placed.forEach(function (item) {
        const x1 = xOf(item.relStart);
        const x2 = xOf(item.relEnd);
        if (x2 < LABEL_W || x1 > LABEL_W + chartW) return;

        const rx = Math.max(LABEL_W, x1);
        const rw = Math.max(3, Math.min(LABEL_W + chartW, x2) - rx);
        const ry = yCursor + LANE_PAD + item.row * (ROW_H + ROW_GAP);
        const rh = ROW_H;

        const s = item.span;
        const isErr = s.status === "error";
        const isCrit = state.showCritical && criticalSet.has(s.id);
        const isHighlighted = state.highlightedSpanIds.has(s.id);
        const isSelected = state.selectedSpanId === s.id;

        ctx.globalAlpha = hasFindingHighlight && !isHighlighted ? 0.28 : 1;
        ctx.fillStyle = isErr ? "#da3633" : (KIND_COLORS[s.kind] || "#6e7681");
        ctx.fillRect(rx, ry, rw, rh);

        if (isHighlighted || isSelected) {
          ctx.strokeStyle = "#79c0ff";
          ctx.lineWidth = 2.2;
          ctx.strokeRect(rx + 1, ry + 1, Math.max(1, rw - 2), rh - 2);
        } else if (isCrit) {
          ctx.strokeStyle = "#f2cc60";
          ctx.lineWidth = 1.8;
          ctx.strokeRect(rx + 0.9, ry + 0.9, Math.max(1, rw - 1.8), rh - 1.8);
        }

        if (rw >= 36) {
          ctx.fillStyle = "#ffffff";
          ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
          const maxChars = Math.max(3, Math.floor((rw - 8) / 6.7));
          const label = s.name.length > maxChars ? s.name.slice(0, maxChars - 1) + "~" : s.name;
          ctx.fillText(label, rx + 4, ry + 15);
        }
        ctx.globalAlpha = 1;

        state.renderedRects.push({
          x: rx,
          y: ry,
          w: rw,
          h: rh,
          span: s
        });
      });

      ctx.restore();
      yCursor += laneH;
    });

    zoomReadout.textContent =
      "Window: " + fmtMs(state.viewStartMs) + " to " + fmtMs(state.viewEndMs) +
      " | Wheel to zoom | Drag to pan";
  }

  function findRectAt(x, y) {
    for (let i = state.renderedRects.length - 1; i >= 0; i--) {
      const r = state.renderedRects[i];
      if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
        return r;
      }
    }
    return null;
  }

  function renderTooltip(span, clientX, clientY) {
    tooltip.innerHTML = "";
    const title = document.createElement("div");
    title.className = "tt-title mono";
    title.textContent = span.name;
    tooltip.appendChild(title);

    const rows = [
      ["Agent", span.agentId],
      ["Kind / Status", span.kind + " / " + span.status],
      ["Duration", fmtMs(span.durationMs)],
      ["Offset", fmtMs(span.startMs - RUN.startMs) + " to " + fmtMs(span.endMs - RUN.startMs)],
      ["Critical Path", criticalSet.has(span.id) ? "YES" : "no"]
    ];
    if (span.filePath) rows.push(["File", span.filePath]);
    if (span.command) rows.push(["Command", span.command]);
    if (span.model) rows.push(["Model", span.model]);
    if (span.inputTokens || span.outputTokens) {
      rows.push(["Tokens", fmtNum(span.inputTokens || 0) + " in / " + fmtNum(span.outputTokens || 0) + " out"]);
    }

    rows.forEach(function (pair) {
      const row = document.createElement("div");
      row.className = "tt-row";
      const k = document.createElement("span");
      k.textContent = pair[0];
      const v = document.createElement("span");
      v.className = "mono";
      v.textContent = pair[1];
      row.appendChild(k);
      row.appendChild(v);
      tooltip.appendChild(row);
    });

    if (span.errorMessage) {
      const err = document.createElement("div");
      err.className = "tt-err mono";
      err.textContent = span.errorMessage;
      tooltip.appendChild(err);
    }

    tooltip.style.display = "block";
    const pad = 14;
    const left = Math.min(window.innerWidth - tooltip.offsetWidth - pad, clientX + pad);
    const top = Math.min(window.innerHeight - tooltip.offsetHeight - pad, clientY + pad);
    tooltip.style.left = Math.max(8, left) + "px";
    tooltip.style.top = Math.max(8, top) + "px";
  }

  canvas.addEventListener("mousemove", function (e) {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (state.dragging) {
      const chartW = Math.max(100, rect.width - LABEL_W - 14);
      const dx = e.clientX - state.dragStartX;
      const span = state.dragViewEnd - state.dragViewStart;
      const dt = -(dx / chartW) * span;
      const maxWall = Math.max(1, RUN.wallMs || 1);
      let nextStart = state.dragViewStart + dt;
      let nextEnd = state.dragViewEnd + dt;
      if (nextStart < 0) {
        nextEnd -= nextStart;
        nextStart = 0;
      }
      if (nextEnd > maxWall) {
        nextStart = Math.max(0, nextStart - (nextEnd - maxWall));
        nextEnd = maxWall;
      }
      state.viewStartMs = nextStart;
      state.viewEndMs = nextEnd;
      tooltip.style.display = "none";
      draw();
      return;
    }

    const hit = findRectAt(x, y);
    if (hit) {
      renderTooltip(hit.span, e.clientX, e.clientY);
    } else {
      tooltip.style.display = "none";
    }
  });

  canvas.addEventListener("mouseleave", function () {
    tooltip.style.display = "none";
    state.dragging = false;
    canvasWrap.classList.remove("dragging");
  });

  canvas.addEventListener("mousedown", function (e) {
    state.dragging = true;
    state.dragStartX = e.clientX;
    state.dragViewStart = state.viewStartMs;
    state.dragViewEnd = state.viewEndMs;
    canvasWrap.classList.add("dragging");
  });

  window.addEventListener("mouseup", function () {
    if (state.dragging) {
      state.dragging = false;
      canvasWrap.classList.remove("dragging");
    }
  });

  canvas.addEventListener("click", function (e) {
    const rect = canvas.getBoundingClientRect();
    const hit = findRectAt(e.clientX - rect.left, e.clientY - rect.top);
    if (!hit) return;
    const s = hit.span;
    state.selectedSpanId = s.id;
    const parts = [
      "span=" + s.id,
      "agent=" + s.agentId,
      "kind=" + s.kind,
      "status=" + s.status,
      "dur=" + fmtMs(s.durationMs),
      "critical=" + (criticalSet.has(s.id) ? "yes" : "no")
    ];
    if (s.filePath) parts.push("file=" + s.filePath);
    if (s.command) parts.push("cmd=" + s.command);
    if (s.inputTokens || s.outputTokens) {
      parts.push("tokens=" + (s.inputTokens || 0) + "in/" + (s.outputTokens || 0) + "out");
    }
    if (s.errorMessage) parts.push("error=" + s.errorMessage);
    inspector.textContent = s.name + " | " + parts.join(" | ");
    draw();
  });

  canvas.addEventListener("wheel", function (e) {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const chartW = Math.max(100, rect.width - LABEL_W - 14);
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - LABEL_W) / chartW));
    zoomBy(e.deltaY > 0 ? 1.25 : 0.78, ratio);
  }, { passive: false });

  window.addEventListener("resize", draw);

  renderFindings();
  renderLaneFilters();
  draw();
})();
</script>
</body>
</html>
`;
}
