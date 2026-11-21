import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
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
  getSpanCount(): number;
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

class RequestAbortedError extends Error {
  constructor() {
    super("Client disconnected before completing request body");
    this.name = "RequestAbortedError";
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  closeConnection = false,
): void {
  if (res.writableEnded || res.destroyed || res.headersSent) {
    return;
  }
  const payload = JSON.stringify(body);
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  };
  if (closeConnection) {
    headers.Connection = "close";
  }
  res.writeHead(statusCode, headers);
  if (closeConnection) {
    res.end(payload, () => {
      res.socket?.destroy();
    });
  } else {
    res.end(payload);
  }
}

function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
    };

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      chunks.length = 0;
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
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
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    };

    const onError = (err: Error) => {
      fail(err instanceof Error ? err : new Error(String(err)));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new RequestAbortedError());
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.once("close", onClose);
  });
}

function initSqliteStore(sqlitePath: string): DatabaseSync {
  if (sqlitePath !== ":memory:") {
    mkdirSync(dirname(resolve(sqlitePath)), { recursive: true });
  }
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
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
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
    throw err;
  }
}

export async function startOtlpServer(
  options: OtlpServerOptions = {},
): Promise<OtlpReceiver> {
  const port = options.port ?? OTLP_DEFAULT_PORT;
  const maxBodyBytes = options.maxBodyBytes ?? OTLP_MAX_BODY_BYTES;
  const memorySpans: Span[] = [];
  let db: DatabaseSync | undefined;
  let closed = false;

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
  const countStmt = db
    ? db.prepare("SELECT COUNT(*) AS cnt FROM spans")
    : undefined;

  const storeSpans = (spans: Span[]): void => {
    if (closed) {
      return;
    }
    if (insertStmt && db) {
      db.exec("BEGIN IMMEDIATE");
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
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore if SQLite already rolled back
        }
        throw err;
      }
    } else {
      memorySpans.push(...spans);
    }
    options.onSpans?.(spans);
  };

  const getSpanCount = (): number => {
    if (countStmt && !closed) {
      const row = countStmt.get() as { cnt?: number } | undefined;
      return typeof row?.cnt === "number" ? row.cnt : 0;
    }
    return memorySpans.length;
  };

  const getSpans = (): Span[] => {
    if (selectAllStmt && !closed) {
      const rows = selectAllStmt.all() as Array<{ payload_json: string }>;
      return rows.map((row) => JSON.parse(row.payload_json) as Span);
    }
    return [...memorySpans];
  };

  const getRun = (): AgentRun => {
    const spans = getSpans().sort(
      (a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id),
    );
    let startMs = 0;
    let endMs = 0;
    if (spans.length > 0) {
      startMs = spans[0]!.startMs;
      endMs = spans[0]!.endMs;
      for (let i = 1; i < spans.length; i++) {
        const s = spans[i]!;
        if (s.startMs < startMs) startMs = s.startMs;
        if (s.endMs > endMs) endMs = s.endMs;
      }
    }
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
            spanCount: getSpanCount(),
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
          const contentEncoding = String(req.headers["content-encoding"] ?? "").trim().toLowerCase();
          if (contentEncoding && contentEncoding !== "identity") {
            sendJson(
              res,
              415,
              {
                error: `Unsupported Content-Encoding "${contentEncoding}". Configure your exporter with OTEL_EXPORTER_OTLP_COMPRESSION=none (uncompressed application/json).`,
              },
              true,
            );
            return;
          }

          const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
          if (contentType.includes("application/x-protobuf")) {
            sendJson(
              res,
              415,
              {
                error: "Unsupported Media Type: swarmprof OTLP receiver accepts application/json (OTLP/HTTP JSON).",
              },
              true,
            );
            return;
          }

          let rawBody: string;
          try {
            rawBody = await readBoundedBody(req, maxBodyBytes);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              sendJson(res, 413, { error: err.message }, true);
              return;
            }
            if (err instanceof RequestAbortedError) {
              return;
            }
            throw err;
          }

          if (closed) {
            sendJson(res, 503, { error: "OTLP receiver is shutting down." }, true);
            return;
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

  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(port, OTLP_DEFAULT_HOST, () => {
        server.off("error", reject);
        resolveListen();
      });
    });
  } catch (err) {
    closed = true;
    if (db) {
      try {
        db.close();
      } catch {
        // ignore close failure
      }
    }
    throw err;
  }

  const actualPort = (server.address() as AddressInfo).port;

  return {
    host: OTLP_DEFAULT_HOST,
    port: actualPort,
    storage: db ? "sqlite" : "memory",
    getSpanCount,
    getSpans,
    getRun,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      try {
        await new Promise<void>((resolveClose, reject) => {
          server.close((err) => {
            if (err) {
              reject(err);
            } else {
              resolveClose();
            }
          });
          server.closeAllConnections?.();
        });
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore close failure
          }
        }
      }
    },
  };
}
