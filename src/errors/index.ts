export type KitErrorCode =
  | "VALIDATION_ERROR"
  | "READ_ONLY_VIOLATION"
  | "NOT_FOUND"
  | "CONFLICT"
  | "ORIGIN_VIOLATION"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "CONFIG_ERROR"
  | "INTERNAL_ERROR";

export interface KitErrorPayload {
  readonly code: KitErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface KitErrorOptions {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class KitError extends Error {
  public readonly code: KitErrorCode;
  public readonly details?: Readonly<Record<string, unknown>>;

  public constructor(code: KitErrorCode, message: string, options?: KitErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "KitError";
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }

  public toPayload(): KitErrorPayload {
    if (this.details !== undefined) {
      return {
        code: this.code,
        message: this.message,
        details: this.details,
      };
    }
    return {
      code: this.code,
      message: this.message,
    };
  }
}

export function isKitError(value: unknown): value is KitError {
  return value instanceof KitError;
}

export function toKitError(value: unknown): KitError {
  if (isKitError(value)) {
    return value;
  }
  if (value instanceof Error) {
    return new KitError("INTERNAL_ERROR", value.message, { cause: value });
  }
  return new KitError("INTERNAL_ERROR", typeof value === "string" ? value : "Unknown error", {
    cause: value,
  });
}
