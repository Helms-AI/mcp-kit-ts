import { randomUUID } from "node:crypto";
import type { AuditAccessLevel } from "../audit/index.js";
import { KitError } from "../errors/index.js";

export const READ_ONLY_HEADER = "x-mcp-read-only";
export const REQUEST_ID_HEADER = "x-request-id";
export const WRITE_DESCRIPTION_PREFIX = "[WRITE]";

export type HeaderValue = string | readonly string[] | undefined;
export type HeaderBag = Readonly<Record<string, HeaderValue>> | Headers;
export type TokenStoreKind = "file" | "memory" | "redis" | "external";

export function readHeader(headers: HeaderBag, name: string): string | undefined {
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    const val = headers.get(target);
    return val === null ? undefined : val;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(value)) {
        return value[0];
      }
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

export function isReadOnlyRequest(headers: HeaderBag): boolean {
  const raw = readHeader(headers, READ_ONLY_HEADER);
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function resolveRequestId(
  headers: HeaderBag,
  idGenerator: () => string = randomUUID,
): string {
  const raw = readHeader(headers, REQUEST_ID_HEADER)?.trim();
  if (raw !== undefined && raw.length > 0) {
    return raw;
  }
  return idGenerator();
}

export function isWriteAccess(access: AuditAccessLevel): boolean {
  return access === "write" || access === "destructive";
}

export function assertWriteDescription(
  access: AuditAccessLevel,
  description: string,
  commandId: string,
): void {
  if (isWriteAccess(access) && !description.startsWith(WRITE_DESCRIPTION_PREFIX)) {
    throw new KitError(
      "CONFIG_ERROR",
      `Command "${commandId}" has access "${access}" and must start its description with "${WRITE_DESCRIPTION_PREFIX}".`,
      { details: { commandId, access } },
    );
  }
}

export function assertAccessAllowed(
  access: AuditAccessLevel,
  readOnly: boolean,
  commandId: string,
): void {
  if (readOnly && isWriteAccess(access)) {
    throw new KitError(
      "READ_ONLY_VIOLATION",
      `Command "${commandId}" requires "${access}" access and is blocked in read-only mode.`,
      { details: { commandId, access, readOnly } },
    );
  }
}

export function assertNotKubernetesFileStore(
  env: Readonly<Record<string, string | undefined>>,
  storeKind: TokenStoreKind,
): void {
  const inK8s = (env.KUBERNETES_SERVICE_HOST ?? "").trim().length > 0;
  if (inK8s && storeKind === "file") {
    throw new KitError(
      "CONFIG_ERROR",
      "File-backed token/session store is forbidden inside Kubernetes (KUBERNETES_SERVICE_HOST is set). Use a shared store such as redis or external.",
      { details: { storeKind, kubernetesServiceHost: env.KUBERNETES_SERVICE_HOST } },
    );
  }
}
