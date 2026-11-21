import { describe, expect, it } from "vitest";
import { analyzeRun } from "../src/analyze/autopsy.js";
import { createDemoRun } from "../src/demo/fixture.js";
import { buildChromeTrace, exportChromeTraceJson } from "../src/export/chrome-trace.js";
import { exportHtml, safeJsonForScript } from "../src/export/html.js";
import { parseChromeTrace } from "../src/ingest/parsers.js";

describe("exporters", () => {
  it("exports valid Perfetto / Chrome Trace JSON with ph:X events and round-trips cleanly", () => {
    const run = createDemoRun();
    const doc = buildChromeTrace(run);

    expect(doc.displayTimeUnit).toBe("ms");
    expect(doc.metadata.generator).toBe("swarmprof");
    expect(doc.metadata.spanCount).toBe(run.spans.length);

    const metaEvents = doc.traceEvents.filter((e) => e.ph === "M");
    const completeEvents = doc.traceEvents.filter((e) => e.ph === "X");
    expect(metaEvents.length).toBe(run.agents.length + 1);
    expect(completeEvents.length).toBe(run.spans.length);

    for (const ev of completeEvents) {
      expect(typeof ev.pid).toBe("number");
      expect(typeof ev.tid).toBe("number");
      expect(typeof ev.ts).toBe("number");
      expect(typeof ev.dur).toBe("number");
      expect(ev.dur).toBeGreaterThan(0);
      expect(ev.args).toBeDefined();
    }

    const rawJson = exportChromeTraceJson(run, true);
    const parsed = JSON.parse(rawJson) as unknown;
    const roundTrip = parseChromeTrace(parsed);
    expect(roundTrip.spans).toHaveLength(run.spans.length);
    expect(roundTrip.agents).toEqual(run.agents);
  });

  it("exports standalone HTML flamegraph with safe </script> escaping and zero em dashes", () => {
    const run = createDemoRun();
    // Inject a hostile </script> payload into a span name & errorMessage to prove XSS safety
    const poisonedRun = {
      ...run,
      spans: run.spans.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              name: "evil </script><script>alert('xss')</script>",
              errorMessage: "</script><!-- break -->",
            }
          : s,
      ),
    };
    const report = analyzeRun(poisonedRun);
    const html = exportHtml(poisonedRun, report);

    expect(html.startsWith("<!DOCTYPE html>")).toBe(true);
    expect(html).toContain('<canvas id="flame-canvas"></canvas>');
    expect(html).toContain("Export Chrome Trace (.json)");
    expect(html).toContain("Autopsy Findings");

    // Must never contain raw </script><script> from embedded JSON
    expect(html).not.toContain("evil </script>");
    expect(html).toContain("\\u003c/script\\u003e");
    expect(safeJsonForScript({ x: "</script>" })).toBe('{"x":"\\u003c/script\\u003e"}');

    // Verify zero em dashes in generated HTML
    expect(html.includes("\u2014")).toBe(false);
  });
});
