import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolResultSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike } from "../client/index.js";

export type ToolTarget = McpServer | Client;

export interface ToolCallOutcome {
  readonly result: CallToolResult;
  readonly text: string;
  readonly structuredContent?: Readonly<Record<string, unknown>>;
  readonly isError: boolean;
  readonly tool: Tool;
}

const serverClients = new WeakMap<McpServer, Promise<Client>>();

async function connectClient(target: ToolTarget): Promise<Client> {
  if (target instanceof Client) {
    return target;
  }
  let pending = serverClients.get(target);
  if (pending === undefined) {
    pending = (async () => {
      const client = new Client({ name: "mcp-kit-ts-testing", version: "0.1.0" });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await Promise.all([target.connect(serverSide), client.connect(clientSide)]);
      return client;
    })();
    serverClients.set(target, pending);
  }
  return pending;
}

export async function listTools(target: ToolTarget): Promise<readonly Tool[]> {
  const client = await connectClient(target);
  const listed = await client.listTools();
  return listed.tools;
}

export async function callTool(
  target: ToolTarget,
  name: string,
  args: Readonly<Record<string, unknown>> = {},
): Promise<ToolCallOutcome> {
  const client = await connectClient(target);
  const tools = (await client.listTools()).tools;
  const tool = tools.find((item) => item.name === name);
  if (tool === undefined) {
    throw new Error(`Tool "${name}" is not listed by the MCP server.`);
  }

  const result = (await client.request(
    { method: "tools/call", params: { name, arguments: { ...args } } },
    CallToolResultSchema,
  )) as CallToolResult;

  const text = result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n");

  const structured =
    result.structuredContent !== undefined &&
    typeof result.structuredContent === "object" &&
    result.structuredContent !== null
      ? (result.structuredContent as Readonly<Record<string, unknown>>)
      : undefined;

  return {
    result,
    text,
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    isError: result.isError === true,
    tool,
  };
}

export interface FakeFetchRecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export interface FakeRouteResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface FakeRoute {
  readonly method?: string;
  readonly match: string | RegExp;
  readonly respond:
    | FakeRouteResponse
    | ((call: FakeFetchRecordedCall, index: number) => FakeRouteResponse | Promise<FakeRouteResponse>);
}

export interface FakeFetchController {
  readonly fetch: FetchLike;
  readonly calls: readonly FakeFetchRecordedCall[];
}

function normalizeHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (init?.headers === undefined) {
    return out;
  }
  if (init.headers instanceof Headers) {
    init.headers.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(init.headers)) {
    for (const pair of init.headers) {
      const key = pair[0];
      const value = pair[1];
      if (key !== undefined && value !== undefined) {
        out[key.toLowerCase()] = value;
      }
    }
    return out;
  }
  for (const [key, value] of Object.entries(init.headers)) {
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

export function fakeFetch(routes: readonly FakeRoute[]): FakeFetchController {
  const recorded: FakeFetchRecordedCall[] = [];

  const fetchImpl: FetchLike = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const call: FakeFetchRecordedCall = {
      url,
      method,
      headers: normalizeHeaders(init),
      ...(typeof init?.body === "string" ? { body: init.body } : {}),
    };
    const index = recorded.length;
    recorded.push(call);

    for (const route of routes) {
      if (route.method !== undefined && route.method.toUpperCase() !== method) {
        continue;
      }
      const matched =
        typeof route.match === "string" ? url.includes(route.match) : route.match.test(url);
      if (!matched) {
        continue;
      }

      const spec =
        typeof route.respond === "function" ? await route.respond(call, index) : route.respond;
      const bodyStr =
        spec.body === undefined
          ? ""
          : typeof spec.body === "string"
            ? spec.body
            : JSON.stringify(spec.body);
      return new Response(bodyStr, {
        status: spec.status,
        headers: {
          "content-type": "application/json",
          ...(spec.headers ?? {}),
        },
      });
    }

    return new Response(JSON.stringify({ error: `No fake route matched ${method} ${url}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };

  return {
    fetch: fetchImpl,
    calls: recorded,
  };
}
