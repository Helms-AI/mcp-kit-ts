import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isReadOnlyRequest, REQUEST_ID_HEADER, resolveRequestId } from "../guards/index.js";

export interface ReadinessCheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface ReadinessCheck {
  readonly name: string;
  check(): Promise<boolean | string> | boolean | string;
}

export interface ReadinessReport {
  readonly ready: boolean;
  readonly checks: readonly ReadinessCheckResult[];
}

export class ReadinessRegistry {
  private readonly checks: ReadinessCheck[] = [];

  public register(check: ReadinessCheck): this {
    this.checks.push(check);
    return this;
  }

  public async evaluate(): Promise<ReadinessReport> {
    const results: ReadinessCheckResult[] = [];
    let ready = true;
    for (const item of this.checks) {
      try {
        const outcome = await item.check();
        if (outcome === true) {
          results.push({ name: item.name, ok: true });
        } else if (outcome === false) {
          ready = false;
          results.push({ name: item.name, ok: false });
        } else {
          ready = false;
          results.push({ name: item.name, ok: false, detail: outcome });
        }
      } catch (err) {
        ready = false;
        results.push({
          name: item.name,
          ok: false,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ready, checks: results };
  }
}

export interface StdioHandle {
  readonly transport: StdioServerTransport;
  close(): Promise<void>;
}

export async function runStdio(server: McpServer): Promise<StdioHandle> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return {
    transport,
    close: async () => {
      await server.close();
    },
  };
}

export interface HttpRequestContext {
  readonly readOnly: boolean;
  readonly requestId: string;
  readonly headers: IncomingMessage["headers"];
}

export interface HttpServerOptions {
  readonly serviceName: string;
  readonly version: string;
  readonly host?: string;
  readonly port?: number;
  readonly mcpPath?: string;
  readonly readiness?: ReadinessRegistry;
  readonly createServer: (ctx: HttpRequestContext) => McpServer | Promise<McpServer>;
}

export interface HttpServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown, requestId: string): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    [REQUEST_ID_HEADER]: requestId,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return undefined;
  }
  return JSON.parse(raw) as unknown;
}

export async function runHttp(options: HttpServerOptions): Promise<HttpServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const mcpPath = options.mcpPath ?? "/mcp";
  const readiness = options.readiness ?? new ReadinessRegistry();

  const server = createServer((req, res) => {
    void (async () => {
      const requestId = resolveRequestId(req.headers);
      const url = new URL(req.url ?? "/", `http://${host}`);

      if (url.pathname === "/healthz" && req.method === "GET") {
        writeJson(
          res,
          200,
          { status: "ok", service: options.serviceName, version: options.version },
          requestId,
        );
        return;
      }

      if (url.pathname === "/readyz" && req.method === "GET") {
        const report = await readiness.evaluate();
        writeJson(
          res,
          report.ready ? 200 : 503,
          {
            status: report.ready ? "ready" : "not_ready",
            service: options.serviceName,
            checks: report.checks,
          },
          requestId,
        );
        return;
      }

      if (url.pathname === mcpPath) {
        const reqCtx: HttpRequestContext = {
          readOnly: isReadOnlyRequest(req.headers),
          requestId,
          headers: req.headers,
        };
        res.setHeader(REQUEST_ID_HEADER, requestId);

        let parsedBody: unknown;
        if (req.method === "POST") {
          try {
            parsedBody = await readJsonBody(req);
          } catch {
            writeJson(res, 400, { error: "Invalid JSON body" }, requestId);
            return;
          }
        }

        const mcpServer = await options.createServer(reqCtx);
        const transport = new StreamableHTTPServerTransport();
        await mcpServer.connect(transport);
        try {
          await transport.handleRequest(req, res, parsedBody);
        } finally {
          await transport.close();
          await mcpServer.close();
        }
        return;
      }

      writeJson(res, 404, { error: "Not Found", path: url.pathname }, requestId);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    url: `http://${host}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined && err !== null) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
  };
}
