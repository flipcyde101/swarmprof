import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AutopsyReport, ChromeTraceDocument } from "../src/types.js";

const CLI_PATH = resolve(process.cwd(), "dist/cli.js");

function runBuiltCli(args: string[]): { stdout: string; stderr: string; exitCode: number } {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { stdout, stderr: "", exitCode: 0 };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      exitCode: e.status ?? 1,
    };
  }
}

describe("CLI end-to-end (built dist/cli.js)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs dist/cli.js --demo --json and returns verified autopsy metrics", () => {
    expect(existsSync(CLI_PATH)).toBe(true);
    const res = runBuiltCli(["--demo", "--json"]);
    expect(res.exitCode).toBe(0);

    const report = JSON.parse(res.stdout) as AutopsyReport;
    expect(report.traceId).toBe("swarm-demo-oauth2-refresh");
    expect(report.wallMs).toBe(120000);
    expect(report.lanes).toHaveLength(4);
    expect(report.criticalPath.bottleneckAgentId).toBe("subagent-tester");
    expect(report.criticalPath.bottleneckPct).toBeGreaterThan(50);

    const retry = report.findings.find((f) => f.kind === "RETRY_LOOP");
    expect(retry?.occurrences).toBe(5);
    const dupSchema = report.findings.find(
      (f) => f.kind === "DUPLICATE_READ" && f.filePath === "src/schema.ts",
    );
    expect(dupSchema?.wastedTokens).toBe(8400);
  });

  it("writes standalone HTML flamegraph and Chrome Trace JSON, then re-analyzes the exported trace", () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmprof-cli-e2e-"));
    tempDirs.push(dir);
    const htmlPath = join(dir, "flamegraph.html");
    const tracePath = join(dir, "trace.json");

    const demoRes = runBuiltCli([
      "--demo",
      "--out",
      htmlPath,
      "--chrome-trace",
      tracePath,
    ]);
    expect(demoRes.exitCode).toBe(0);
    expect(demoRes.stdout).toContain("subagent-tester");
    expect(demoRes.stdout).toContain("DUPLICATE_READ");
    expect(demoRes.stdout).toContain("RETRY_LOOP");
    expect(demoRes.stdout.includes("\u2014")).toBe(false);

    expect(existsSync(htmlPath)).toBe(true);
    expect(existsSync(tracePath)).toBe(true);

    const html = readFileSync(htmlPath, "utf8");
    expect(html).toContain("<canvas id=\"flame-canvas\">");
    expect(html).toContain("swarm-demo-oauth2-refresh");

    const chromeDoc = JSON.parse(readFileSync(tracePath, "utf8")) as ChromeTraceDocument;
    expect(chromeDoc.traceEvents.length).toBeGreaterThan(30);

    // Re-analyze the exported Chrome Trace JSON via `analyze` command
    const analyzeRes = runBuiltCli(["analyze", tracePath, "--json"]);
    expect(analyzeRes.exitCode).toBe(0);
    const reReport = JSON.parse(analyzeRes.stdout) as AutopsyReport;
    expect(reReport.sourceFormat).toBe("chrome-trace");
    expect(reReport.criticalPath.bottleneckAgentId).toBe("subagent-tester");
    expect(reReport.findings.some((f) => f.kind === "RETRY_LOOP")).toBe(true);
    expect(reReport.findings.some((f) => f.kind === "DUPLICATE_READ")).toBe(true);
  });

  it("handles --help, --version, and unknown flags cleanly", () => {
    const helpRes = runBuiltCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("swarmprof analyze");
    expect(helpRes.stdout).toContain("swarmprof receive");

    const verRes = runBuiltCli(["--version"]);
    expect(verRes.exitCode).toBe(0);
    expect(verRes.stdout.trim()).toBe("0.1.0");

    const errRes = runBuiltCli(["--not-a-real-flag"]);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.stderr).toContain("Unknown option");
  });
});
