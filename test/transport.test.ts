import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommandRegistry,
  READ_ONLY_HEADER,
  REQUEST_ID_HEADER,
  ReadinessRegistry,
  runHttp,
  runStdio,
  type CommandContext,
} from "../src/index.js";

describe("transport: ReadinessRegistry, runHttp, and runStdio", () => {
  it("evaluates ReadinessRegistry checks including false, string, and thrown errors", async () => {
    const reg = new ReadinessRegistry();
    reg
      .register({ name: "db", check: () => true })
      .register({ name: "cache", check: async () => "warming up" })
      .register({ name: "queue", check: () => false })
      .register({
        name: "vault",
        check: () => {
          throw new Error("timeout");
        },
      });

    const report = await reg.evaluate();
    expect(report.ready).toBe(false);
    expect(report.checks).toEqual([
      { name: "db", ok: true },
      { name: "cache", ok: false, detail: "warming up" },
      { name: "queue", ok: false },
      { name: "vault", ok: false, detail: "timeout" },
    ]);
  });

  it("serves /healthz, /readyz, /mcp with x-mcp-read-only propagation, 400 invalid JSON, and 404", async () => {
    let readyFlag = true;
    const readiness = new ReadinessRegistry().register({
      name: "upstream",
      check: () => readyFlag,
    });

    const registry = new CommandRegistry<CommandContext>({ toolPrefix: "srv" });
    registry
      .register({
        id: "ping",
        cliPath: ["ping"],
        mcpName: "srv_ping",
        title: "Ping",
        description: "Health ping.",
        access: "read",
        inputSchema: z.object({}),
        handler: (ctx) => ({ pong: true, requestId: ctx.requestId }),
      })
      .register({
        id: "mutate",
        cliPath: ["mutate"],
        mcpName: "srv_mutate",
        title: "Mutate",
        description: "[WRITE] Mutate state.",
        access: "write",
        inputSchema: z.object({}),
        handler: () => ({ mutated: true }),
      });

    const handle = await runHttp({
      serviceName: "test-mcp",
      version: "0.1.0",
      readiness,
      createServer: (reqCtx) => {
        const server = new McpServer({ name: "test-mcp", version: "0.1.0" });
        registry.registerMcp(server, {
          readOnly: reqCtx.readOnly,
          requestId: reqCtx.requestId,
        });
        return server;
      },
    });

    try {
      const health = await fetch(`${handle.url}/healthz`, {
        headers: { [REQUEST_ID_HEADER]: "req-health" },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get(REQUEST_ID_HEADER)).toBe("req-health");
      expect(await health.json()).toEqual({
        status: "ok",
        service: "test-mcp",
        version: "0.1.0",
      });

      const readyOk = await fetch(`${handle.url}/readyz`);
      expect(readyOk.status).toBe(200);

      readyFlag = false;
      const readyFail = await fetch(`${handle.url}/readyz`);
      expect(readyFail.status).toBe(503);

      const notFound = await fetch(`${handle.url}/nope`);
      expect(notFound.status).toBe(404);

      const badJson = await fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{invalid",
      });
      expect(badJson.status).toBe(400);

      const mcpResp = await fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          [READ_ONLY_HEADER]: "true",
          [REQUEST_ID_HEADER]: "req-ro-list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(mcpResp.status).toBe(200);
      expect(mcpResp.headers.get(REQUEST_ID_HEADER)).toBe("req-ro-list");
      const rawBody = await mcpResp.text();
      expect(rawBody).toContain("srv_ping");
      expect(rawBody).not.toContain("srv_mutate");
    } finally {
      await handle.close();
    }
  });

  it("connects and closes a stdio server handle", async () => {
    const server = new McpServer({ name: "stdio-test", version: "0.1.0" });
    const handle = await runStdio(server);
    expect(handle.transport).toBeDefined();
    await handle.close();
  });
});
