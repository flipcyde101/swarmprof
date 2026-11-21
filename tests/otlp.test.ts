import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OTLP_DEFAULT_HOST,
  startOtlpServer,
  type OtlpReceiver,
} from "../src/ingest/otlp-server.js";

const SAMPLE_OTLP = {
  resourceSpans: [
    {
      resource: {
        attributes: [{ key: "gen_ai.agent.name", value: { stringValue: "agent-1" } }],
      },
      scopeSpans: [
        {
          spans: [
            {
              traceId: "live-trace-1",
              spanId: "sp-1",
              name: "read_file src/schema.ts",
              startTimeUnixNano: "1763750000000000000",
              endTimeUnixNano: "1763750002000000000",
              attributes: [
                { key: "gen_ai.tool.name", value: { stringValue: "read_file" } },
                { key: "file.path", value: { stringValue: "src/schema.ts" } },
                { key: "gen_ai.usage.input_tokens", value: { intValue: 3500 } },
              ],
              status: { code: 1 },
            },
          ],
        },
      ],
    },
  ],
};

describe("OTLP HTTP JSON receiver", () => {
  const receivers: OtlpReceiver[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (receivers.length > 0) {
      const r = receivers.pop()!;
      await r.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds strictly to 127.0.0.1, accepts OTLP/JSON spans, and serves live autopsy report", async () => {
    const receiver = await startOtlpServer({ port: 0 });
    receivers.push(receiver);

    expect(receiver.host).toBe(OTLP_DEFAULT_HOST);
    expect(receiver.host).toBe("127.0.0.1");
    expect(receiver.storage).toBe("memory");

    const baseUrl = `http://${receiver.host}:${receiver.port}`;

    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { ok: boolean; spanCount: number };
    expect(health.ok).toBe(true);
    expect(health.spanCount).toBe(0);

    const postRes = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(SAMPLE_OTLP),
    });
    expect(postRes.status).toBe(200);
    const postBody = (await postRes.json()) as { acceptedSpans: number };
    expect(postBody.acceptedSpans).toBe(1);
    expect(receiver.getSpans()).toHaveLength(1);

    const reportRes = await fetch(`${baseUrl}/v1/report`);
    expect(reportRes.status).toBe(200);
    const report = (await reportRes.json()) as { traceId: string; spanCount: number };
    expect(report.traceId).toBe("live-trace-1");
    expect(report.spanCount).toBe(1);
  });

  it("enforces max body cap (413) and handles invalid payloads without crashing", async () => {
    const receiver = await startOtlpServer({ port: 0, maxBodyBytes: 1024 });
    receivers.push(receiver);
    const baseUrl = `http://${receiver.host}:${receiver.port}`;

    // Oversized payload
    const bigBody = JSON.stringify({ resourceSpans: [{ pad: "a".repeat(2048) }] });
    const tooBigRes = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bigBody,
    });
    expect(tooBigRes.status).toBe(413);

    // Invalid JSON
    const badJsonRes = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad json",
    });
    expect(badJsonRes.status).toBe(400);

    // Missing resourceSpans
    const badShapeRes = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(badShapeRes.status).toBe(400);

    // Protobuf rejected cleanly
    const protoRes = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/x-protobuf" },
      body: "binary",
    });
    expect(protoRes.status).toBe(415);

    // Server remains healthy after error responses
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
  });

  it("persists incoming spans in node:sqlite WAL mode when sqlitePath is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "swarmprof-sqlite-"));
    tempDirs.push(dir);
    const sqlitePath = join(dir, "spans.sqlite");

    const receiver = await startOtlpServer({ port: 0, sqlitePath });
    receivers.push(receiver);
    expect(receiver.storage).toBe("sqlite");

    const baseUrl = `http://${receiver.host}:${receiver.port}`;
    const res = await fetch(`${baseUrl}/v1/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(SAMPLE_OTLP),
    });
    expect(res.status).toBe(200);

    const spans = receiver.getSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.filePath).toBe("src/schema.ts");

    await receiver.close();
  });
});
