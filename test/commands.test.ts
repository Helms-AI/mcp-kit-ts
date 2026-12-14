import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CommandRegistry,
  MemoryAuditSink,
  callTool,
  listTools,
  parseCliFlags,
  type CommandContext,
  type CommandMiddleware,
  type SchemaParser,
} from "../src/index.js";

interface AppContext extends CommandContext {
  readonly tenantId: string;
}

function createSampleRegistry(
  auditSink = new MemoryAuditSink(),
  middleware: readonly CommandMiddleware<AppContext>[] = [],
): CommandRegistry<AppContext> {
  const registry = new CommandRegistry<AppContext>({
    toolPrefix: "acme",
    auditSink,
    middleware,
  });

  registry
    .register({
      id: "items.list",
      cliPath: ["items", "list"],
      mcpName: "acme_items_list",
      title: "List Items",
      description: "List items in the workspace.",
      readOnlyDescription: "List items in the workspace (read-only session).",
      access: "read",
      inputSchema: z.object({
        limit: z.number().int().positive().default(10),
        includeArchived: z.boolean().default(false),
      }),
      outputSchema: z.object({
        tenantId: z.string(),
        items: z.array(z.string()),
        includeArchived: z.boolean(),
      }),
      handler: (ctx, input) => ({
        tenantId: ctx.tenantId,
        items: Array.from({ length: input.limit }, (_, i) => `item-${i + 1}`),
        includeArchived: input.includeArchived,
      }),
    })
    .register({
      id: "items.create",
      cliPath: ["items", "create"],
      mcpName: "acme_items_create",
      title: "Create Item",
      description: "[WRITE] Create a new item in the workspace.",
      access: "write",
      inputSchema: z.object({
        name: z.string().min(1),
        priority: z.number().int().min(1).max(5).default(3),
      }),
      handler: (ctx, input) => ({
        created: true,
        tenantId: ctx.tenantId,
        name: input.name,
        priority: input.priority,
      }),
    })
    .register({
      id: "items.purge",
      cliPath: ["items", "purge"],
      mcpName: "acme_items_purge",
      title: "Purge Item",
      description: "[WRITE] Permanently delete an item.",
      access: "destructive",
      inputSchema: z.object({
        itemId: z.string().min(1),
      }),
      handler: (_ctx, input) => `purged:${input.itemId}`,
    });

  return registry;
}

describe("CommandRegistry & dual-surface dispatch", () => {
  it("enforces prefix, uniqueness, and [WRITE] description invariants", () => {
    expect(() => new CommandRegistry({ toolPrefix: "Invalid-Prefix" })).toThrow(/Invalid toolPrefix/);

    const reg = new CommandRegistry({ toolPrefix: "demo" });
    const schema = z.object({});

    expect(() =>
      reg.register({
        id: "   ",
        cliPath: ["a"],
        mcpName: "demo_a",
        title: "A",
        description: "desc",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/non-empty/);

    expect(() =>
      reg.register({
        id: "bad-prefix",
        cliPath: ["a"],
        mcpName: "other_a",
        title: "A",
        description: "desc",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/must start with "demo_"/);

    expect(() =>
      reg.register({
        id: "empty-cli",
        cliPath: [],
        mcpName: "demo_a",
        title: "A",
        description: "desc",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/non-empty cliPath/);

    expect(() =>
      reg.register({
        id: "bad-seg",
        cliPath: ["Bad Segment"],
        mcpName: "demo_a",
        title: "A",
        description: "desc",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/invalid cliPath segment/);

    expect(() =>
      reg.register({
        id: "missing-write-prefix",
        cliPath: ["write-op"],
        mcpName: "demo_write_op",
        title: "Write",
        description: "Mutates state without prefix",
        access: "write",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/\[WRITE\]/);

    reg.register({
      id: "ok",
      cliPath: ["ok"],
      mcpName: "demo_ok",
      title: "OK",
      description: "Read op",
      access: "read",
      inputSchema: schema,
      handler: () => ({}),
    });

    expect(() =>
      reg.register({
        id: "ok",
        cliPath: ["ok2"],
        mcpName: "demo_ok2",
        title: "OK2",
        description: "Read op",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/Duplicate command id/);

    expect(() =>
      reg.register({
        id: "ok2",
        cliPath: ["ok2"],
        mcpName: "demo_ok",
        title: "OK2",
        description: "Read op",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/Duplicate mcpName/);

    expect(() =>
      reg.register({
        id: "ok3",
        cliPath: ["ok"],
        mcpName: "demo_ok3",
        title: "OK3",
        description: "Read op",
        access: "read",
        inputSchema: schema,
        handler: () => ({}),
      }),
    ).toThrow(/Duplicate cliPath/);
  });

  it("verifies parity, lists commands, and looks up by id", () => {
    const reg = createSampleRegistry();
    const parity = reg.verifyParity();
    expect(parity.ok).toBe(true);
    expect(parity.commandCount).toBe(3);
    expect(parity.issues).toEqual([]);
    expect(reg.list().map((c) => c.id)).toEqual(["items.list", "items.create", "items.purge"]);
    expect(reg.getById("items.list")?.mcpName).toBe("acme_items_list");
    expect(reg.getById("missing")).toBeUndefined();
  });

  it("registers MCP tools, strips write tools in readOnly mode, and applies readOnlyDescription", async () => {
    const audit = new MemoryAuditSink();
    const reg = createSampleRegistry(audit);

    const rwServer = new McpServer({ name: "rw", version: "0.1.0" });
    const rwReport = reg.registerMcp(rwServer, {
      tenantId: "t-1",
      requestId: "req-rw",
      principal: "alice",
    });
    expect(rwReport.readOnly).toBe(false);
    expect(rwReport.registered).toEqual(["acme_items_list", "acme_items_create", "acme_items_purge"]);
    expect(rwReport.stripped).toEqual([]);

    const createOutcome = await callTool(rwServer, "acme_items_create", { name: "Widget", priority: 2 });
    expect(createOutcome.isError).toBe(false);
    expect(createOutcome.structuredContent).toEqual({
      created: true,
      tenantId: "t-1",
      name: "Widget",
      priority: 2,
    });

    const purgeOutcome = await callTool(rwServer, "acme_items_purge", { itemId: "item-9" });
    expect(purgeOutcome.isError).toBe(false);
    expect(purgeOutcome.text).toBe("purged:item-9");
    expect(purgeOutcome.structuredContent).toBeUndefined();

    expect(audit.events()).toHaveLength(2);
    expect(audit.events()[0]?.surface).toBe("mcp");
    expect(audit.events()[0]?.principal).toBe("alice");
    expect(audit.events()[0]?.outcome).toBe("success");

    const roServer = new McpServer({ name: "ro", version: "0.1.0" });
    const roReport = reg.registerMcp(roServer, {
      tenantId: "t-1",
      readOnly: true,
    });
    expect(roReport.readOnly).toBe(true);
    expect(roReport.registered).toEqual(["acme_items_list"]);
    expect(roReport.stripped).toEqual(["acme_items_create", "acme_items_purge"]);

    const tools = await listTools(roServer);
    expect(tools).toHaveLength(1);
    expect(tools[0]?.description).toBe("List items in the workspace (read-only session).");
  });

  it("dispatches CLI commands through the exact same validation, middleware, read-only guard, and audit pipeline", async () => {
    const audit = new MemoryAuditSink();
    const trace: string[] = [];
    const mw: CommandMiddleware<AppContext> = async (inv, next) => {
      trace.push(`before:${inv.surface}:${inv.commandId}`);
      const out = await next();
      trace.push(`after:${inv.surface}:${inv.commandId}`);
      return out;
    };
    const reg = createSampleRegistry(audit, [mw]);

    const listRes = await reg.dispatchCli<{ readonly items: readonly string[]; readonly includeArchived: boolean }>(
      ["items", "list", "--limit", "2", "--include-archived"],
      { tenantId: "t-cli", requestId: "req-1" },
    );
    expect(listRes.ok).toBe(true);
    if (listRes.ok) {
      expect(listRes.data.items).toEqual(["item-1", "item-2"]);
      expect(listRes.data.includeArchived).toBe(true);
      expect(listRes.requestId).toBe("req-1");
    }
    expect(trace).toEqual(["before:cli:items.list", "after:cli:items.list"]);

    const jsonRes = await reg.dispatchCli<{ readonly name: string; readonly priority: number }>(
      ["items", "create", "--json", '{"name":"FromJson","priority":1}', "--priority=4"],
      { tenantId: "t-cli", requestId: "req-2", principal: "bob" },
    );
    expect(jsonRes.ok).toBe(true);
    if (jsonRes.ok) {
      expect(jsonRes.data.name).toBe("FromJson");
      expect(jsonRes.data.priority).toBe(4);
    }

    const deniedRes = await reg.dispatchCli(["items", "create", "--name", "Blocked"], {
      tenantId: "t-cli",
      readOnly: true,
      requestId: "req-3",
    });
    expect(deniedRes.ok).toBe(false);
    if (!deniedRes.ok) {
      expect(deniedRes.error.code).toBe("READ_ONLY_VIOLATION");
    }

    const invalidRes = await reg.dispatchCli(["items", "create", "--name", ""], {
      tenantId: "t-cli",
      requestId: "req-4",
    });
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) {
      expect(invalidRes.error.code).toBe("VALIDATION_ERROR");
    }

    const missingRes = await reg.dispatchCli(["unknown", "cmd"], {
      tenantId: "t-cli",
      requestId: "req-5",
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe("NOT_FOUND");
    }

    expect(audit.events().map((e) => e.outcome)).toEqual(["success", "denied", "error"]);
  });

  it("supports custom non-Zod SchemaParser and validates outputSchema failures", async () => {
    const customInput: SchemaParser<{ readonly value: string }> = {
      safeParse(input: unknown) {
        if (
          typeof input === "object" &&
          input !== null &&
          "value" in input &&
          typeof (input as { readonly value: unknown }).value === "string"
        ) {
          return { success: true, data: { value: (input as { readonly value: string }).value } };
        }
        return { success: false, error: new Error("value must be a string") };
      },
    };
    const strictOut: SchemaParser<{ readonly count: number }> = {
      safeParse(input: unknown) {
        if (
          typeof input === "object" &&
          input !== null &&
          "count" in input &&
          typeof (input as { readonly count: unknown }).count === "number"
        ) {
          return { success: true, data: { count: (input as { readonly count: number }).count } };
        }
        return { success: false, error: { issues: [{ message: "count must be number" }] } };
      },
    };

    const reg = new CommandRegistry({ toolPrefix: "custom" });
    reg.register({
      id: "echo",
      cliPath: ["echo"],
      mcpName: "custom_echo",
      title: "Echo",
      description: "Echoes value",
      access: "read",
      inputSchema: customInput,
      outputSchema: strictOut,
      handler: (_ctx, input) =>
        input.value === "bad"
          ? ({ count: "not-a-number" } as unknown as { readonly count: number })
          : { count: input.value.length },
    });

    const ok = await reg.dispatchCli<{ readonly count: number }>(["echo", "--value", "hello"], {});
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.count).toBe(5);
    }

    const badOut = await reg.dispatchCli(["echo", "--value", "bad"], {});
    expect(badOut.ok).toBe(false);
    if (!badOut.ok) {
      expect(badOut.error.code).toBe("VALIDATION_ERROR");
      expect(badOut.error.message).toContain("count must be number");
    }

    const server = new McpServer({ name: "custom", version: "0.1.0" });
    reg.registerMcp(server, {});
    const mcpErr = await callTool(server, "custom_echo", {});
    expect(mcpErr.isError).toBe(true);
    expect(mcpErr.text).toContain("value must be a string");
  });

  it("parses CLI flags cleanly and rejects malformed flags", () => {
    const parsed = parseCliFlags([
      "--flag-one",
      "true",
      "--flag-two=false",
      "--empty=null",
      "--float=3.14",
      "--no-verbose",
      "--json={\"a\":1}",
    ]);
    expect(parsed.payload).toEqual({
      a: 1,
      flagOne: true,
      flagTwo: false,
      empty: null,
      float: 3.14,
      verbose: false,
    });

    expect(() => parseCliFlags(["positional"])).toThrow(/Unexpected positional argument/);
    expect(() => parseCliFlags(["--json"])).toThrow(/Missing value for --json/);
    expect(() => parseCliFlags(["--json", "{bad"])).toThrow(/Invalid JSON payload/);
    expect(() => parseCliFlags(["--json", "[1,2]"])).toThrow(/must be a JSON object/);
  });
});
