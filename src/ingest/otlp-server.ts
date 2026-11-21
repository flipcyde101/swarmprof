import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { analyzeRun } from "../analyze/autopsy.js";
import type { AgentRun, Span } from "../types.js";
import { extractOtlpSpans, PARSER_VERSIONS } from "./parsers.js";

export const OTLP_DEFAULT_HOST = "127.0.0.1" as const;
export const OTLP_DEFAULT_PORT = 4319;
export const OTLP_MAX_BODY_BYTES = 8 * 1024 * 1024; // 8 MB

export interface OtlpServerOptions {
  port?: number;
  maxBodyBytes?: number;
  sqlitePath?: string;
  onSpans?: (spans: Span[]) => void;
}

export interface OtlpReceiver {
  readonly host: typeof OTLP_DEFAULT_HOST;
  readonly port: number;
  readonly storage: "memory" | "sqlite";
  getSpans(): Span[];
  getRun(): AgentRun;
  close(): Promise<void>;
}

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeded maximum limit of ${limit} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

function initSqliteStore(sqlitePath: string): DatabaseSync {
  const db = new DatabaseSync(sqlitePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS spans (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      start_ms REAL NOT NULL,
      end_ms REAL NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_spans_trace_id ON spans(trace_id);
    CREATE INDEX IF NOT EXISTS idx_spans_start_ms ON spans(start_ms);
  `);
  return db;
}

export async function startOtlpServer(
  options: OtlpServerOptions = {},
): Promise<OtlpReceiver> {
  const port = options.port ?? OTLP_DEFAULT_PORT;
  const maxBodyBytes = options.maxBodyBytes ?? OTLP_MAX_BODY_BYTES;
  const memorySpans: Span[] = [];
  let db: DatabaseSync | undefined;

  if (options.sqlitePath) {
    db = initSqliteStore(options.sqlitePath);
  }

  const insertStmt = db
    ? db.prepare(
        "INSERT INTO spans (id, trace_id, agent_id, start_ms, end_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
      )
    : undefined;
  const selectAllStmt = db
    ? db.prepare("SELECT payload_json FROM spans ORDER BY start_ms ASC, seq ASC")
    : undefined;

  const storeSpans = (spans: Span[]): void => {
    if (insertStmt && db) {
      db.exec("BEGIN");
      try {
        for (const span of spans) {
          insertStmt.run(
            span.id,
            span.traceId,
            span.agentId,
            span.startMs,
            span.endMs,
            JSON.stringify(span),
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } else {
      memorySpans.push(...spans);
    }
    options.onSpans?.(spans);
  };

  const getSpans = (): Span[] => {
    if (selectAllStmt) {
      const rows = selectAllStmt.all() as Array<{ payload_json: string }>;
      return rows.map((row) => JSON.parse(row.payload_json) as Span);
    }
    return [...memorySpans];
  };

  const getRun = (): AgentRun => {
    const spans = getSpans().sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id),
    );
    const startMs = spans.length > 0 ? Math.min(...spans.map((s) => s.startMs)) : 0;
    const endMs = spans.length > 0 ? Math.max(...spans.map((s) => s.endMs)) : 0;
    const agents = Array.from(new Set(spans.map((s) => s.agentId)));
    const traceId = spans[0]?.traceId ?? "otlp-live";
    return {
      traceId,
      sourceFormat: "otlp",
      schemaVersion: PARSER_VERSIONS.otlp,
      startMs,
      endMs,
      wallMs: Math.max(0, endMs - startMs),
      spans,
      agents,
    };
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const method = (req.method ?? "GET").toUpperCase();
        const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

        if (method === "GET" && urlPath === "/health") {
          const address = server.address() as AddressInfo | null;
          sendJson(res, 200, {
            ok: true,
            host: OTLP_DEFAULT_HOST,
            port: address?.port ?? port,
            spanCount: getSpans().length,
            storage: db ? "sqlite" : "memory",
          });
          return;
        }

        if (method === "GET" && urlPath === "/v1/report") {
          const report = analyzeRun(getRun());
          sendJson(res, 200, report);
          return;
        }

        if (method === "POST" && urlPath === "/v1/traces") {
          const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
          if (contentType.includes("application/x-protobuf")) {
            sendJson(res, 415, {
              error: "Unsupported Media Type: swarmprof OTLP receiver accepts application/json (OTLP/HTTP JSON).",
            });
            return;
          }

          let rawBody: string;
          try {
            rawBody = await readBoundedBody(req, maxBodyBytes);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              sendJson(res, 413, { error: err.message });
              return;
            }
            throw err;
          }

          if (!rawBody.trim()) {
            sendJson(res, 400, { error: "Empty OTLP trace payload." });
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            sendJson(res, 400, { error: "Invalid JSON payload." });
            return;
          }

          if (
            typeof parsed !== "object" ||
            parsed === null ||
            !("resourceSpans" in parsed) ||
            !Array.isArray((parsed as { resourceSpans?: unknown }).resourceSpans)
          ) {
            sendJson(res, 400, {
              error: "Invalid OTLP payload: expected top-level resourceSpans array.",
            });
            return;
          }

          const spans = extractOtlpSpans(parsed);
          storeSpans(spans);

          sendJson(res, 200, {
            partialSuccess: {},
            acceptedSpans: spans.length,
          });
          return;
        }

        sendJson(res, 404, {
          error: `Not found: ${method} ${urlPath}. Expected POST /v1/traces, GET /v1/report, or GET /health.`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Internal receiver error";
        sendJson(res, 500, { error: message });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, OTLP_DEFAULT_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const actualPort = (server.address() as AddressInfo).port;
  let closed = false;

  return {
    host: OTLP_DEFAULT_HOST,
    port: actualPort,
    storage: db ? "sqlite" : "memory",
    getSpans,
    getRun,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
        server.closeAllConnections?.();
      });
      if (db) {
        db.close();
      }
    },
  };
}
