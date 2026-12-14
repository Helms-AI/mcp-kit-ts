import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { AnySchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { AuditAccessLevel, AuditEvent, AuditSink, AuditSurface } from "../audit/index.js";
import { KitError, toKitError, type KitErrorPayload } from "../errors/index.js";
import {
  assertAccessAllowed,
  assertWriteDescription,
  isWriteAccess,
  WRITE_DESCRIPTION_PREFIX,
} from "../guards/index.js";

export type CommandAccess = AuditAccessLevel;

export interface CommandContext {
  readonly readOnly?: boolean;
  readonly requestId?: string;
  readonly principal?: string;
  readonly auditSink?: AuditSink;
}

export interface SchemaParseSuccess<T> {
  readonly success: true;
  readonly data: T;
}

export interface SchemaParseFailure {
  readonly success: false;
  readonly error: unknown;
}

export type SchemaParseResult<T> = SchemaParseSuccess<T> | SchemaParseFailure;

export interface SchemaParser<T> {
  safeParse(input: unknown): SchemaParseResult<T>;
}

export interface CommandSpec<TIn, TOut, TCtx extends CommandContext = CommandContext> {
  readonly id: string;
  readonly cliPath: readonly string[];
  readonly mcpName: string;
  readonly title: string;
  readonly description: string;
  readonly readOnlyDescription?: string;
  readonly access: CommandAccess;
  readonly audit?: boolean;
  readonly inputSchema: SchemaParser<TIn>;
  readonly outputSchema?: SchemaParser<TOut>;
  readonly handler: (ctx: TCtx, input: TIn) => Promise<TOut> | TOut;
}

export interface CommandInvocation<TCtx extends CommandContext = CommandContext> {
  readonly commandId: string;
  readonly surface: AuditSurface;
  readonly access: CommandAccess;
  readonly requestId: string;
  readonly ctx: TCtx;
  readonly input: unknown;
}

export type CommandMiddleware<TCtx extends CommandContext = CommandContext> = (
  invocation: CommandInvocation<TCtx>,
  next: () => Promise<unknown>,
) => Promise<unknown>;

export interface CommandRegistryOptions<TCtx extends CommandContext = CommandContext> {
  readonly toolPrefix: string;
  readonly middleware?: readonly CommandMiddleware<TCtx>[];
  readonly auditSink?: AuditSink;
}

export interface ParityIssue {
  readonly commandId: string;
  readonly field: "id" | "mcpName" | "cliPath" | "description";
  readonly message: string;
}

export interface ParityReport {
  readonly ok: boolean;
  readonly commandCount: number;
  readonly issues: readonly ParityIssue[];
}

export interface McpRegistrationReport {
  readonly registered: readonly string[];
  readonly stripped: readonly string[];
  readonly readOnly: boolean;
}

export interface DispatchSuccess<TOut> {
  readonly ok: true;
  readonly commandId: string;
  readonly data: TOut;
  readonly requestId: string;
}

export interface DispatchFailure {
  readonly ok: false;
  readonly commandId?: string;
  readonly error: KitErrorPayload;
  readonly requestId: string;
}

export type DispatchResult<TOut> = DispatchSuccess<TOut> | DispatchFailure;

interface ErasedCommand<TCtx extends CommandContext> {
  readonly id: string;
  readonly cliPath: readonly string[];
  readonly mcpName: string;
  readonly title: string;
  readonly description: string;
  readonly readOnlyDescription?: string;
  readonly access: CommandAccess;
  readonly audit?: boolean;
  readonly inputSchema: SchemaParser<unknown>;
  readonly outputSchema?: SchemaParser<unknown>;
  readonly execute: (ctx: TCtx, rawInput: unknown) => Promise<unknown>;
}

const CLI_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;
const TOOL_PREFIX_RE = /^[a-z][a-z0-9_]*$/;

function isZodSchema(schema: SchemaParser<unknown>): schema is SchemaParser<unknown> & AnySchema {
  return typeof schema === "object" && schema !== null && ("_zod" in schema || "_def" in schema);
}

function formatSchemaError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "object" && err !== null && "issues" in err) {
    const issues = (err as { readonly issues: unknown }).issues;
    if (Array.isArray(issues)) {
      return issues
        .map((issue) => {
          if (typeof issue === "object" && issue !== null && "message" in issue) {
            return String((issue as { readonly message: unknown }).message);
          }
          return String(issue);
        })
        .join("; ");
    }
  }
  return String(err);
}

function coerceCliScalar(raw: string): unknown {
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (raw === "null") {
    return null;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (Number.isSafeInteger(num) || raw.includes(".")) {
      return num;
    }
  }
  return raw;
}

function camelCaseFlag(flag: string): string {
  return flag.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

export interface ParsedCliArgs {
  readonly payload: Record<string, unknown>;
}

export function parseCliFlags(tokens: readonly string[]): ParsedCliArgs {
  let jsonPayload: Record<string, unknown> = {};
  const flagValues: Record<string, unknown> = {};

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      continue;
    }
    if (!token.startsWith("--") || token.length <= 2) {
      throw new KitError("VALIDATION_ERROR", `Unexpected positional argument "${token}".`);
    }

    const eqIdx = token.indexOf("=");
    const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (rawName === "json") {
      const rawJson = eqIdx >= 0 ? token.slice(eqIdx + 1) : tokens[++i];
      if (rawJson === undefined) {
        throw new KitError("VALIDATION_ERROR", "Missing value for --json flag.");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        throw new KitError("VALIDATION_ERROR", "Invalid JSON payload passed to --json.", {
          cause: err,
        });
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new KitError("VALIDATION_ERROR", "--json payload must be a JSON object.");
      }
      jsonPayload = { ...jsonPayload, ...(parsed as Record<string, unknown>) };
      continue;
    }

    if (eqIdx >= 0) {
      const key = camelCaseFlag(rawName);
      flagValues[key] = coerceCliScalar(token.slice(eqIdx + 1));
      continue;
    }

    if (rawName.startsWith("no-") && rawName.length > 3) {
      flagValues[camelCaseFlag(rawName.slice(3))] = false;
      continue;
    }

    const nextToken = tokens[i + 1];
    const key = camelCaseFlag(rawName);
    if (nextToken === undefined || nextToken.startsWith("--")) {
      flagValues[key] = true;
    } else {
      flagValues[key] = coerceCliScalar(nextToken);
      i += 1;
    }
  }

  return { payload: { ...jsonPayload, ...flagValues } };
}

/**
 * GoF Registry + Chain of Responsibility command engine backing both MCP and CLI surfaces.
 */
export class CommandRegistry<TCtx extends CommandContext = CommandContext> {
  public readonly toolPrefix: string;
  private readonly commands = new Map<string, ErasedCommand<TCtx>>();
  private readonly mcpNames = new Set<string>();
  private readonly cliPaths = new Set<string>();
  private readonly middleware: readonly CommandMiddleware<TCtx>[];
  private readonly auditSink?: AuditSink;

  public constructor(options: CommandRegistryOptions<TCtx>) {
    if (!TOOL_PREFIX_RE.test(options.toolPrefix)) {
      throw new KitError(
        "CONFIG_ERROR",
        `Invalid toolPrefix "${options.toolPrefix}". Must match ${TOOL_PREFIX_RE.source}.`,
      );
    }
    this.toolPrefix = options.toolPrefix;
    this.middleware = [...(options.middleware ?? [])];
    if (options.auditSink !== undefined) {
      this.auditSink = options.auditSink;
    }
  }

  public register<TIn, TOut>(spec: CommandSpec<TIn, TOut, TCtx>): this {
    const id = spec.id.trim();
    if (id.length === 0) {
      throw new KitError("CONFIG_ERROR", "Command id must be non-empty.");
    }
    if (this.commands.has(id)) {
      throw new KitError("CONFLICT", `Duplicate command id "${id}".`);
    }

    const expectedPrefix = `${this.toolPrefix}_`;
    if (!spec.mcpName.startsWith(expectedPrefix) || spec.mcpName.length <= expectedPrefix.length) {
      throw new KitError(
        "CONFIG_ERROR",
        `Command "${id}" mcpName "${spec.mcpName}" must start with "${expectedPrefix}".`,
      );
    }
    if (this.mcpNames.has(spec.mcpName)) {
      throw new KitError("CONFLICT", `Duplicate mcpName "${spec.mcpName}".`);
    }

    if (spec.cliPath.length === 0) {
      throw new KitError("CONFIG_ERROR", `Command "${id}" must define a non-empty cliPath.`);
    }
    for (const seg of spec.cliPath) {
      if (!CLI_SEGMENT_RE.test(seg)) {
        throw new KitError(
          "CONFIG_ERROR",
          `Command "${id}" has invalid cliPath segment "${seg}".`,
        );
      }
    }
    const cliKey = spec.cliPath.join(" ");
    if (this.cliPaths.has(cliKey)) {
      throw new KitError("CONFLICT", `Duplicate cliPath "${cliKey}".`);
    }

    assertWriteDescription(spec.access, spec.description, id);

    const erased: ErasedCommand<TCtx> = {
      id,
      cliPath: [...spec.cliPath],
      mcpName: spec.mcpName,
      title: spec.title,
      description: spec.description,
      ...(spec.readOnlyDescription !== undefined
        ? { readOnlyDescription: spec.readOnlyDescription }
        : {}),
      access: spec.access,
      ...(spec.audit !== undefined ? { audit: spec.audit } : {}),
      inputSchema: spec.inputSchema,
      ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}),
      execute: async (ctx: TCtx, rawInput: unknown): Promise<unknown> => {
        const parsedIn = spec.inputSchema.safeParse(rawInput);
        if (!parsedIn.success) {
          throw new KitError(
            "VALIDATION_ERROR",
            `Invalid input for "${id}": ${formatSchemaError(parsedIn.error)}`,
          );
        }
        const result = await spec.handler(ctx, parsedIn.data);
        if (spec.outputSchema !== undefined) {
          const parsedOut = spec.outputSchema.safeParse(result);
          if (!parsedOut.success) {
            throw new KitError(
              "VALIDATION_ERROR",
              `Invalid output from "${id}": ${formatSchemaError(parsedOut.error)}`,
            );
          }
          return parsedOut.data;
        }
        return result;
      },
    };

    this.commands.set(id, erased);
    this.mcpNames.add(spec.mcpName);
    this.cliPaths.add(cliKey);
    return this;
  }

  public list(): readonly CommandSpec<unknown, unknown, TCtx>[] {
    return Array.from(this.commands.values()).map((cmd) => ({
      id: cmd.id,
      cliPath: cmd.cliPath,
      mcpName: cmd.mcpName,
      title: cmd.title,
      description: cmd.description,
      ...(cmd.readOnlyDescription !== undefined
        ? { readOnlyDescription: cmd.readOnlyDescription }
        : {}),
      access: cmd.access,
      ...(cmd.audit !== undefined ? { audit: cmd.audit } : {}),
      inputSchema: cmd.inputSchema,
      ...(cmd.outputSchema !== undefined ? { outputSchema: cmd.outputSchema } : {}),
      handler: cmd.execute,
    }));
  }

  public getById(id: string): CommandSpec<unknown, unknown, TCtx> | undefined {
    const cmd = this.commands.get(id);
    if (cmd === undefined) {
      return undefined;
    }
    return {
      id: cmd.id,
      cliPath: cmd.cliPath,
      mcpName: cmd.mcpName,
      title: cmd.title,
      description: cmd.description,
      ...(cmd.readOnlyDescription !== undefined
        ? { readOnlyDescription: cmd.readOnlyDescription }
        : {}),
      access: cmd.access,
      ...(cmd.audit !== undefined ? { audit: cmd.audit } : {}),
      inputSchema: cmd.inputSchema,
      ...(cmd.outputSchema !== undefined ? { outputSchema: cmd.outputSchema } : {}),
      handler: cmd.execute,
    };
  }

  public verifyParity(): ParityReport {
    const issues: ParityIssue[] = [];
    const expectedPrefix = `${this.toolPrefix}_`;
    for (const cmd of this.commands.values()) {
      if (!cmd.mcpName.startsWith(expectedPrefix)) {
        issues.push({
          commandId: cmd.id,
          field: "mcpName",
          message: `mcpName "${cmd.mcpName}" must start with "${expectedPrefix}".`,
        });
      }
      if (cmd.cliPath.length === 0 || cmd.cliPath.some((seg) => !CLI_SEGMENT_RE.test(seg))) {
        issues.push({
          commandId: cmd.id,
          field: "cliPath",
          message: `cliPath "${cmd.cliPath.join(" ")}" is invalid.`,
        });
      }
      if (isWriteAccess(cmd.access) && !cmd.description.startsWith(WRITE_DESCRIPTION_PREFIX)) {
        issues.push({
          commandId: cmd.id,
          field: "description",
          message: `Write/destructive command must start with "${WRITE_DESCRIPTION_PREFIX}".`,
        });
      }
    }
    return {
      ok: issues.length === 0,
      commandCount: this.commands.size,
      issues,
    };
  }

  public registerMcp(server: McpServer, ctx: TCtx): McpRegistrationReport {
    const readOnly = ctx.readOnly === true;
    const registered: string[] = [];
    const stripped: string[] = [];

    for (const cmd of this.commands.values()) {
      if (readOnly && isWriteAccess(cmd.access)) {
        stripped.push(cmd.mcpName);
        continue;
      }

      const description =
        readOnly && cmd.readOnlyDescription !== undefined
          ? cmd.readOnlyDescription
          : cmd.description;

      const annotations: ToolAnnotations = {
        title: cmd.title,
        readOnlyHint: cmd.access === "read",
        destructiveHint: cmd.access === "destructive",
      };

      const config: {
        title: string;
        description: string;
        inputSchema?: AnySchema;
        annotations: ToolAnnotations;
      } = {
        title: cmd.title,
        description,
        annotations,
      };

      if (isZodSchema(cmd.inputSchema)) {
        config.inputSchema = cmd.inputSchema;
      }

      server.registerTool(cmd.mcpName, config, async (args: unknown): Promise<CallToolResult> => {
        const requestId = ctx.requestId ?? randomUUID();
        try {
          const data = await this.runPipeline(cmd, "mcp", ctx, args ?? {}, requestId);
          const text = typeof data === "string" ? data : JSON.stringify(data);
          const isStructured =
            typeof data === "object" && data !== null && !Array.isArray(data);
          if (isStructured) {
            return {
              content: [{ type: "text", text }],
              structuredContent: data as Record<string, unknown>,
            };
          }
          return {
            content: [{ type: "text", text }],
          };
        } catch (err) {
          const kitErr = toKitError(err);
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(kitErr.toPayload()) }],
          };
        }
      });

      registered.push(cmd.mcpName);
    }

    return {
      registered,
      stripped,
      readOnly,
    };
  }

  public async dispatchCli<TOut = unknown>(
    argv: readonly string[],
    ctx: TCtx,
  ): Promise<DispatchResult<TOut>> {
    const requestId = ctx.requestId ?? randomUUID();
    const matched = this.matchCliCommand(argv);
    if (matched === undefined) {
      return {
        ok: false,
        error: new KitError(
          "NOT_FOUND",
          `No command matched CLI path "${argv.join(" ")}".`,
        ).toPayload(),
        requestId,
      };
    }

    const { command, remainingArgs } = matched;
    try {
      const { payload } = parseCliFlags(remainingArgs);
      const data = (await this.runPipeline(command, "cli", ctx, payload, requestId)) as TOut;
      return {
        ok: true,
        commandId: command.id,
        data,
        requestId,
      };
    } catch (err) {
      const kitErr = toKitError(err);
      return {
        ok: false,
        commandId: command.id,
        error: kitErr.toPayload(),
        requestId,
      };
    }
  }

  private matchCliCommand(
    argv: readonly string[],
  ): { readonly command: ErasedCommand<TCtx>; readonly remainingArgs: readonly string[] } | undefined {
    let best: ErasedCommand<TCtx> | undefined;
    for (const cmd of this.commands.values()) {
      if (argv.length < cmd.cliPath.length) {
        continue;
      }
      let matches = true;
      for (let i = 0; i < cmd.cliPath.length; i += 1) {
        if (argv[i] !== cmd.cliPath[i]) {
          matches = false;
          break;
        }
      }
      if (matches && (best === undefined || cmd.cliPath.length > best.cliPath.length)) {
        best = cmd;
      }
    }
    if (best === undefined) {
      return undefined;
    }
    return {
      command: best,
      remainingArgs: argv.slice(best.cliPath.length),
    };
  }

  private async runPipeline(
    command: ErasedCommand<TCtx>,
    surface: AuditSurface,
    ctx: TCtx,
    rawInput: unknown,
    requestId: string,
  ): Promise<unknown> {
    const startedAt = Date.now();
    const sink = ctx.auditSink ?? this.auditSink;
    const shouldAudit = command.audit ?? isWriteAccess(command.access);

    const recordAudit = async (
      outcome: AuditEvent["outcome"],
      errorCode?: AuditEvent["errorCode"],
    ): Promise<void> => {
      if (!shouldAudit || sink === undefined) {
        return;
      }
      const event: AuditEvent = {
        timestamp: new Date().toISOString(),
        requestId,
        surface,
        commandId: command.id,
        access: command.access,
        outcome,
        durationMs: Math.max(0, Date.now() - startedAt),
        ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
      };
      await sink.record(event);
    };

    try {
      assertAccessAllowed(command.access, ctx.readOnly === true, command.id);
      const invocation: CommandInvocation<TCtx> = {
        commandId: command.id,
        surface,
        access: command.access,
        requestId,
        ctx,
        input: rawInput,
      };
      const result = await this.executeChain(0, invocation, () => command.execute(ctx, rawInput));
      await recordAudit("success");
      return result;
    } catch (err) {
      const kitErr = toKitError(err);
      const outcome: AuditEvent["outcome"] =
        kitErr.code === "READ_ONLY_VIOLATION" ? "denied" : "error";
      await recordAudit(outcome, kitErr.code);
      throw kitErr;
    }
  }

  private executeChain(
    index: number,
    invocation: CommandInvocation<TCtx>,
    terminal: () => Promise<unknown>,
  ): Promise<unknown> {
    const mw = this.middleware[index];
    if (mw === undefined) {
      return terminal();
    }
    return mw(invocation, () => this.executeChain(index + 1, invocation, terminal));
  }
}
