import { KitError } from "../errors/index.js";
import { REQUEST_ID_HEADER } from "../guards/index.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryStatuses?: readonly number[];
}

export interface RateLimitPolicy {
  readonly capacity: number;
  readonly refillPerSecond: number;
}

export interface VendorClientOptions {
  readonly baseUrl: string;
  readonly allowedOrigins: readonly string[];
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly retry?: RetryPolicy;
  readonly rateLimit?: RateLimitPolicy;
  readonly fetch?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export interface VendorRequest {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly requestId?: string;
}

export interface VendorResponse<T> {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly data: T;
  readonly attempts: number;
}

const DEFAULT_RETRY_STATUSES: readonly number[] = [408, 429, 500, 502, 503, 504];

export class TokenBucketLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly now: () => number;
  private tokens: number;
  private lastRefillMs: number;

  public constructor(policy: RateLimitPolicy, now: () => number = () => Date.now()) {
    if (policy.capacity <= 0 || policy.refillPerSecond <= 0) {
      throw new KitError(
        "CONFIG_ERROR",
        "RateLimitPolicy capacity and refillPerSecond must be positive numbers.",
      );
    }
    this.capacity = policy.capacity;
    this.refillPerSecond = policy.refillPerSecond;
    this.now = now;
    this.tokens = policy.capacity;
    this.lastRefillMs = now();
  }

  public tryAcquire(cost = 1): boolean {
    const current = this.now();
    const elapsedSec = Math.max(0, (current - this.lastRefillMs) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSecond);
      this.lastRefillMs = current;
    }
    if (this.tokens < cost) {
      return false;
    }
    this.tokens -= cost;
    return true;
  }
}

export class VendorClient {
  private readonly baseUrl: URL;
  private readonly allowedOrigins: ReadonlySet<string>;
  private readonly defaultHeaders: Readonly<Record<string, string>>;
  private readonly retry: RetryPolicy;
  private readonly limiter?: TokenBucketLimiter;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  public constructor(options: VendorClientOptions) {
    let parsedBase: URL;
    try {
      parsedBase = new URL(options.baseUrl);
    } catch (err) {
      throw new KitError("CONFIG_ERROR", `Invalid baseUrl "${options.baseUrl}".`, { cause: err });
    }
    const normalizedOrigins = new Set<string>();
    for (const origin of options.allowedOrigins) {
      try {
        normalizedOrigins.add(new URL(origin).origin);
      } catch (err) {
        throw new KitError("CONFIG_ERROR", `Invalid allowed origin "${origin}".`, { cause: err });
      }
    }
    if (!normalizedOrigins.has(parsedBase.origin)) {
      throw new KitError(
        "ORIGIN_VIOLATION",
        `Base URL origin "${parsedBase.origin}" is not in allowedOrigins.`,
      );
    }

    this.baseUrl = parsedBase;
    this.allowedOrigins = normalizedOrigins;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };
    this.retry = options.retry ?? {
      maxAttempts: 1,
      baseDelayMs: 50,
      maxDelayMs: 500,
    };
    if (options.rateLimit !== undefined) {
      this.limiter = new TokenBucketLimiter(options.rateLimit, options.now);
    }
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.sleep =
      options.sleep ??
      ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  public resolveUrl(path: string): URL {
    const resolved = new URL(path, this.baseUrl);
    if (!this.allowedOrigins.has(resolved.origin)) {
      throw new KitError(
        "ORIGIN_VIOLATION",
        `Request target origin "${resolved.origin}" is outside allowedOrigins.`,
        { details: { origin: resolved.origin, path } },
      );
    }
    return resolved;
  }

  public async requestJson<T>(req: VendorRequest): Promise<VendorResponse<T>> {
    const targetUrl = this.resolveUrl(req.path);
    const retryStatuses = new Set(this.retry.retryStatuses ?? DEFAULT_RETRY_STATUSES);
    const maxAttempts = Math.max(1, this.retry.maxAttempts);

    const headers: Record<string, string> = {
      accept: "application/json",
      ...this.defaultHeaders,
      ...(req.headers ?? {}),
    };
    if (req.requestId !== undefined) {
      headers[REQUEST_ID_HEADER] = req.requestId;
    }
    let serializedBody: string | undefined;
    if (req.body !== undefined) {
      headers["content-type"] = headers["content-type"] ?? "application/json";
      serializedBody = JSON.stringify(req.body);
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.limiter !== undefined && !this.limiter.tryAcquire()) {
        throw new KitError("RATE_LIMITED", `Rate limit exceeded for "${targetUrl.origin}".`);
      }

      try {
        const init: RequestInit = {
          method: req.method,
          headers,
          redirect: "manual",
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        };
        const response = await this.fetchImpl(targetUrl, init);

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          if (location !== null) {
            this.resolveUrl(location);
          }
        }

        if (retryStatuses.has(response.status) && attempt < maxAttempts) {
          const delay = Math.min(
            this.retry.maxDelayMs,
            this.retry.baseDelayMs * Math.pow(2, attempt - 1),
          );
          await this.sleep(delay);
          continue;
        }

        const respHeaders: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          respHeaders[key.toLowerCase()] = value;
        });

        const text = await response.text();
        const data = (text.length === 0 ? undefined : JSON.parse(text)) as T;
        if (!response.ok) {
          throw new KitError(
            "UPSTREAM_ERROR",
            `Upstream request failed with HTTP ${response.status}.`,
            { details: { status: response.status, url: targetUrl.toString(), body: data } },
          );
        }

        return {
          status: response.status,
          ok: response.ok,
          headers: respHeaders,
          data,
          attempts: attempt,
        };
      } catch (err) {
        if (err instanceof KitError && err.code !== "UPSTREAM_ERROR") {
          throw err;
        }
        lastError = err;
        if (attempt < maxAttempts && !(err instanceof KitError)) {
          const delay = Math.min(
            this.retry.maxDelayMs,
            this.retry.baseDelayMs * Math.pow(2, attempt - 1),
          );
          await this.sleep(delay);
          continue;
        }
        throw err instanceof KitError
          ? err
          : new KitError("UPSTREAM_ERROR", "Upstream transport error.", { cause: err });
      }
    }

    throw new KitError("UPSTREAM_ERROR", "Exhausted retry attempts.", { cause: lastError });
  }
}
