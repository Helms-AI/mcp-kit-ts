import { describe, expect, it } from "vitest";
import {
  CompositeAuditSink,
  JsonlStreamAuditSink,
  KitError,
  MemoryAuditSink,
  READ_ONLY_HEADER,
  REQUEST_ID_HEADER,
  assertAccessAllowed,
  assertNotKubernetesFileStore,
  assertWriteDescription,
  isKitError,
  isReadOnlyRequest,
  readHeader,
  resolveRequestId,
  toKitError,
  type AuditEvent,
} from "../src/index.js";

describe("guards, audit, and errors", () => {
  it("parses x-mcp-read-only and x-request-id from Headers and plain objects", () => {
    const headers = new Headers({
      "X-MCP-Read-Only": "true",
      "X-Request-Id": "req-abc",
    });
    expect(isReadOnlyRequest(headers)).toBe(true);
    expect(resolveRequestId(headers)).toBe("req-abc");

    expect(isReadOnlyRequest({ [READ_ONLY_HEADER]: "1" })).toBe(true);
    expect(isReadOnlyRequest({ [READ_ONLY_HEADER]: ["yes"] })).toBe(true);
    expect(isReadOnlyRequest({ [READ_ONLY_HEADER]: "false" })).toBe(false);
    expect(isReadOnlyRequest({})).toBe(false);

    expect(readHeader({ [REQUEST_ID_HEADER]: undefined }, REQUEST_ID_HEADER)).toBeUndefined();
    expect(resolveRequestId({}, () => "generated-id")).toBe("generated-id");
    expect(resolveRequestId({ [REQUEST_ID_HEADER]: "  " }, () => "fallback")).toBe("fallback");
  });

  it("enforces write description, read-only access, and Kubernetes file-store guard", () => {
    expect(() => assertWriteDescription("read", "Read only", "r1")).not.toThrow();
    expect(() => assertWriteDescription("write", "[WRITE] Mutate", "w1")).not.toThrow();
    expect(() => assertWriteDescription("destructive", "Missing prefix", "d1")).toThrow(KitError);

    expect(() => assertAccessAllowed("read", true, "r1")).not.toThrow();
    expect(() => assertAccessAllowed("write", false, "w1")).not.toThrow();
    expect(() => assertAccessAllowed("write", true, "w1")).toThrow(/read-only mode/);

    expect(() => assertNotKubernetesFileStore({}, "file")).not.toThrow();
    expect(() =>
      assertNotKubernetesFileStore({ KUBERNETES_SERVICE_HOST: "10.0.0.1" }, "redis"),
    ).not.toThrow();
    expect(() =>
      assertNotKubernetesFileStore({ KUBERNETES_SERVICE_HOST: "10.0.0.1" }, "file"),
    ).toThrow(/Kubernetes/);
  });

  it("records audit events across MemoryAuditSink, JsonlStreamAuditSink, and CompositeAuditSink", async () => {
    const memory = new MemoryAuditSink();
    const lines: string[] = [];
    const jsonl = new JsonlStreamAuditSink({
      write(chunk: string) {
        lines.push(chunk);
      },
    });
    const composite = new CompositeAuditSink([memory, jsonl]);

    const event: AuditEvent = {
      timestamp: "2026-12-14T00:00:00.000Z",
      requestId: "req-1",
      surface: "mcp",
      commandId: "items.create",
      access: "write",
      outcome: "success",
      durationMs: 12,
      principal: "ryan",
    };

    await composite.record(event);
    expect(memory.events()).toEqual([event]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toEqual(event);

    memory.clear();
    expect(memory.events()).toEqual([]);
  });

  it("normalizes unknown errors to KitError and serializes payloads", () => {
    const err = new KitError("CONFLICT", "Already exists", { details: { id: "1" } });
    expect(isKitError(err)).toBe(true);
    expect(toKitError(err)).toBe(err);
    expect(err.toPayload()).toEqual({
      code: "CONFLICT",
      message: "Already exists",
      details: { id: "1" },
    });

    const plain = new KitError("NOT_FOUND", "Missing");
    expect(plain.toPayload()).toEqual({ code: "NOT_FOUND", message: "Missing" });

    expect(toKitError(new Error("boom")).code).toBe("INTERNAL_ERROR");
    expect(toKitError("raw string").message).toBe("raw string");
    expect(toKitError(42).message).toBe("Unknown error");
  });
});
