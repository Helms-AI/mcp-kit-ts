import { describe, expect, it } from "vitest";
import { KitError, TokenBucketLimiter, VendorClient, fakeFetch } from "../src/index.js";

describe("VendorClient, TokenBucketLimiter, and fakeFetch", () => {
  it("enforces origin allowlist on baseUrl, request path, and redirects", async () => {
    expect(
      () =>
        new VendorClient({
          baseUrl: "not-a-url",
          allowedOrigins: ["https://api.example.com"],
        }),
    ).toThrow(/Invalid baseUrl/);

    expect(
      () =>
        new VendorClient({
          baseUrl: "https://api.example.com",
          allowedOrigins: ["not-an-origin"],
        }),
    ).toThrow(/Invalid allowed origin/);

    expect(
      () =>
        new VendorClient({
          baseUrl: "https://evil.example.com",
          allowedOrigins: ["https://api.example.com"],
        }),
    ).toThrow(/not in allowedOrigins/);

    const mock = fakeFetch([
      {
        match: "/redirect",
        respond: { status: 302, headers: { location: "https://evil.example.com/steal" } },
      },
    ]);

    const client = new VendorClient({
      baseUrl: "https://api.example.com",
      allowedOrigins: ["https://api.example.com"],
      fetch: mock.fetch,
    });

    expect(() => client.resolveUrl("https://evil.example.com/v1/items")).toThrow(/outside allowedOrigins/);

    await expect(
      client.requestJson({ method: "GET", path: "/redirect" }),
    ).rejects.toMatchObject({ code: "ORIGIN_VIOLATION" });
  });

  it("retries transient 503 responses and network errors with exponential backoff", async () => {
    let count = 0;
    const delays: number[] = [];
    const mock = fakeFetch([
      {
        method: "POST",
        match: /^https:\/\/api\.example\.com\/v1\/jobs$/,
        respond: () => {
          count += 1;
          if (count < 3) {
            return { status: 503, body: { error: "busy" } };
          }
          return { status: 200, body: { ok: true, id: "job-1" } };
        },
      },
    ]);

    const client = new VendorClient({
      baseUrl: "https://api.example.com",
      allowedOrigins: ["https://api.example.com"],
      defaultHeaders: { "x-client": "kit" },
      retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50 },
      fetch: mock.fetch,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const resp = await client.requestJson<{ readonly ok: boolean; readonly id: string }>({
      method: "POST",
      path: "/v1/jobs",
      requestId: "req-99",
      body: { name: "build" },
    });

    expect(resp.status).toBe(200);
    expect(resp.attempts).toBe(3);
    expect(resp.data).toEqual({ ok: true, id: "job-1" });
    expect(delays).toEqual([10, 20]);
    expect(mock.calls[0]?.headers["x-request-id"]).toBe("req-99");
    expect(mock.calls[0]?.headers["x-client"]).toBe("kit");
    expect(mock.calls[0]?.body).toBe('{"name":"build"}');

    let netAttempts = 0;
    const flakyClient = new VendorClient({
      baseUrl: "https://api.example.com",
      allowedOrigins: ["https://api.example.com"],
      retry: { maxAttempts: 2, baseDelayMs: 5, maxDelayMs: 5 },
      sleep: async () => undefined,
      fetch: async () => {
        netAttempts += 1;
        throw new Error("ECONNRESET");
      },
    });

    await expect(
      flakyClient.requestJson({ method: "GET", path: "/v1/ping" }),
    ).rejects.toBeInstanceOf(KitError);
    expect(netAttempts).toBe(2);
  });

  it("enforces rate limits with TokenBucketLimiter and returns 404 on unmatched fakeFetch routes", async () => {
    expect(() => new TokenBucketLimiter({ capacity: 0, refillPerSecond: 1 })).toThrow(/positive/);

    let currentMs = 1000;
    const mock = fakeFetch([
      {
        match: "/v1/ok",
        respond: { status: 200, body: { ok: true } },
      },
    ]);

    const client = new VendorClient({
      baseUrl: "https://api.example.com",
      allowedOrigins: ["https://api.example.com"],
      rateLimit: { capacity: 1, refillPerSecond: 2 },
      now: () => currentMs,
      fetch: mock.fetch,
    });

    const first = await client.requestJson<{ readonly ok: boolean }>({
      method: "GET",
      path: "/v1/ok",
    });
    expect(first.data.ok).toBe(true);

    await expect(
      client.requestJson({ method: "GET", path: "/v1/ok" }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });

    currentMs += 1000;
    await expect(
      client.requestJson({ method: "GET", path: "/v1/unmatched" }),
    ).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });

    const headerRes = await mock.fetch("https://api.example.com/v1/ok", {
      headers: new Headers({ "X-Test": "1" }),
    });
    expect(headerRes.status).toBe(200);
    const tupleRes = await mock.fetch("https://api.example.com/v1/ok", {
      headers: [["X-Tuple", "2"]],
    });
    expect(tupleRes.status).toBe(200);
  });
});
