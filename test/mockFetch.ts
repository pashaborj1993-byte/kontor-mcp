import type { FetchLike } from "../src/client.js";

export interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: unknown;
}

type Handler = (call: Call) => { status?: number; body?: unknown; headers?: Record<string, string> } | undefined;

/** Tiny router that mimics the Lexware Office API and records every call. */
export function mockFetch(handler: Handler): FetchLike & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = (async (input: string, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = handler(call) ?? { status: 404, body: { message: "not mocked" } };
    return new Response(r.body === undefined ? "" : JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json", ...(r.headers ?? {}) },
    });
  }) as FetchLike & { calls: Call[] };
  fn.calls = calls;
  return fn;
}

export const noSleep = async () => {};

export function page<T>(content: T[], number = 0, totalPages = 1) {
  return { content, number, totalPages, totalElements: content.length, size: content.length, first: number === 0, last: number >= totalPages - 1, numberOfElements: content.length };
}
