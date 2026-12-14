import type { KitErrorCode } from "../errors/index.js";

export type AuditSurface = "mcp" | "cli";
export type AuditOutcome = "success" | "denied" | "error";
export type AuditAccessLevel = "read" | "write" | "destructive";

export interface AuditEvent {
  readonly timestamp: string;
  readonly requestId: string;
  readonly surface: AuditSurface;
  readonly commandId: string;
  readonly access: AuditAccessLevel;
  readonly outcome: AuditOutcome;
  readonly durationMs: number;
  readonly principal?: string;
  readonly errorCode?: KitErrorCode;
}

export interface AuditSink {
  record(event: AuditEvent): void | Promise<void>;
}

export interface WritableTextStream {
  write(chunk: string): unknown;
}

export class MemoryAuditSink implements AuditSink {
  private readonly items: AuditEvent[] = [];

  public record(event: AuditEvent): void {
    this.items.push(event);
  }

  public events(): readonly AuditEvent[] {
    return [...this.items];
  }

  public clear(): void {
    this.items.length = 0;
  }
}

export class JsonlStreamAuditSink implements AuditSink {
  private readonly stream: WritableTextStream;

  public constructor(stream: WritableTextStream) {
    this.stream = stream;
  }

  public record(event: AuditEvent): void {
    this.stream.write(`${JSON.stringify(event)}\n`);
  }
}

/** GoF Composite AuditSink fanning out events to multiple downstream sinks. */
export class CompositeAuditSink implements AuditSink {
  private readonly sinks: readonly AuditSink[];

  public constructor(sinks: readonly AuditSink[]) {
    this.sinks = [...sinks];
  }

  public async record(event: AuditEvent): Promise<void> {
    for (const sink of this.sinks) {
      await sink.record(event);
    }
  }
}
