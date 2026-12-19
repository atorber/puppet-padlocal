/// <reference lib="dom" />
import { Buffer } from "node:buffer";
import type { MediaJob, NativeEvent, NativeOperation, NativeSendIntent, OwnedMediaSource } from "./types.js";
import { NATIVE_MAX_SOURCE_BYTES } from "./types.js";

export interface AgentClientOptions {
  baseUrl: string
  token: string
  accountId: string
  signal?: AbortSignal
  fetch?: typeof fetch
  pollIntervalMs?: number
  timeoutMs?: number
}

export interface AgentRequestOptions {
  method?: string
  body?: unknown
  key?: string
  signal?: AbortSignal
}

type PendingResource = NativeOperation | NativeSendIntent | MediaJob
interface Page<T> { items: T[]; nextCursor?: string | null }

/** HTTP errors expose only structured codes, never response text or bearer credentials. */
export class AgentApiError extends Error {

  constructor(readonly status: number, readonly code: string, readonly retryable = false) {
    super(`agent-wechat HTTP ${status}: ${code}`);
    this.name = "AgentApiError";
  }

}

/** An unsuccessful terminal state. Inspect resource; never automatically repeat a send. */
export class AgentStateError extends Error {

  constructor(readonly resource: PendingResource) {
    super(`agent-wechat ${resource.id}: ${resource.state}`);
    this.name = "AgentStateError";
  }

}

export function resourceId(value: string): string {
  if (!value || value === "." || value === ".." || hasControl(value)) throw new Error("Invalid agent resource ID");
  return encodeURIComponent(value);
}

function hasControl(value: string): boolean {
  return Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function abortError(): Error {
  const error = new Error("agent-wechat request aborted");
  error.name = "AbortError";
  return error;
}

function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? abortError();
}

/** Combine caller/lifecycle cancellation without requiring AbortSignal.any (Node 20+). */
function cancellation(signals: Array<AbortSignal | undefined>, timeoutMs?: number) {
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  for (const signal of signals) {
    if (!signal) continue;
    const listener = () => controller.abort(signal.reason ?? abortError());
    if (signal.aborted) listener();
    else {
      signal.addEventListener("abort", listener, { once: true });
      listeners.push(() => signal.removeEventListener("abort", listener));
    }
  }
  const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
    const error = new Error("agent-wechat request timed out");
    error.name = "TimeoutError";
    controller.abort(error);
  }, timeoutMs);
  return {
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const remove of listeners) remove();
    },
    signal: controller.signal,
  };
}

async function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  checkSignal(signal);
  await new Promise<void>((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      reject(signal.reason ?? abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, milliseconds);
    signal.addEventListener("abort", aborted, { once: true });
  });
}

/** Lightweight account-scoped native v1 transport. Requires Node 18+ built-in fetch. */
export class AgentClient {

  readonly accountId: string;
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly signal?: AbortSignal;
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(options: AgentClientOptions) {
    const url = new URL(options.baseUrl);
    const loopback = [ "localhost", "127.0.0.1", "[::1]" ].includes(url.hostname.toLowerCase());
    if (url.username || url.password || url.search || url.hash || ![ "http:", "https:" ].includes(url.protocol)
      || (url.protocol === "http:" && !loopback)) throw new Error("Agent API requires HTTPS or loopback HTTP without embedded credentials");
    if (url.protocol === "https:" && process.env["NODE_TLS_REJECT_UNAUTHORIZED"] === "0") throw new Error("Agent API requires TLS verification");
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    if (!options.token || /[\r\n]/.test(options.token)) throw new Error("Agent API bearer token is required");
    resourceId(options.accountId);
    this.baseUrl = url;
    this.accountId = options.accountId;
    this.token = options.token;
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new Error("AgentClient requires Node 18+ with fetch");
    this.fetchImpl = fetchImpl.bind(globalThis);
    this.signal = options.signal;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.timeoutMs = options.timeoutMs ?? 120000;
    if (!Number.isInteger(this.pollIntervalMs) || this.pollIntervalMs < 0
      || !Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) throw new Error("Invalid agent polling/timeout interval");
  }

  /** Build an account resource path. Encode individual IDs using resourceId. */
  path(resource: string): string {
    return `v1/accounts/${resourceId(this.accountId)}/${resource.replace(/^\/+/, "")}`;
  }

  private url(path: string): URL {
    if (!path.startsWith("v1/") || path.includes("://") || path.includes("\\") || path.includes("#")) throw new Error("Invalid agent API path");
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin || !url.pathname.startsWith(`${this.baseUrl.pathname}v1/`)
      || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path.split("?")[0] ?? "")) throw new Error("Invalid agent API path");
    return url;
  }

  private async transfer<T>(path: string, options: AgentRequestOptions, consume: (response: Response) => Promise<T>, binary?: FormData | Blob): Promise<T> {
    const url = this.url(path);
    const headers = new Headers({ Authorization: `Bearer ${this.token}` });
    if (options.key !== undefined) {
      if (!options.key || options.key.length > 200 || hasControl(options.key)) throw new Error("Invalid idempotency key");
      headers.set("Idempotency-Key", options.key);
    }
    if (binary instanceof Blob) headers.set("Content-Type", binary.type);
    else if (!binary && options.body !== undefined) headers.set("Content-Type", "application/json");
    const scope = cancellation([ this.signal, options.signal ], this.timeoutMs);
    try {
      checkSignal(scope.signal);
      const response = await this.fetchImpl(url, {
        body: binary ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
        headers,
        method: options.method ?? "GET",
        redirect: "error",
        signal: scope.signal,
      });
      if (!response.ok) {
        let code = "request_failed";
        let retryable = response.status >= 500;
        try {
          const data = JSON.parse((await this.readBounded(response, 65536)).toString("utf8")) as { error?: { code?: unknown; retryable?: unknown } };
          if (typeof data.error?.code === "string" && /^[a-z0-9_]{1,80}$/.test(data.error.code)) code = data.error.code;
          if (typeof data.error?.retryable === "boolean") retryable = data.error.retryable;
        } catch { /* Never expose untrusted response bodies. */ }
        throw new AgentApiError(response.status, code, retryable);
      }
      return await consume(response);
    } finally {
      scope.dispose();
    }
  }

  private async readBounded(response: Response, max: number): Promise<Buffer> {
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > max)) {
      await response.body?.cancel();
      throw new Error("Agent response exceeds size bound");
    }
    const reader = response.body?.getReader();
    if (!reader) {
      if (length && Number(length) > 0) throw new Error("Agent response length mismatch");
      return Buffer.alloc(0);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > max) throw new Error("Agent response exceeds size bound");
        chunks.push(part.value);
      }
      if (length !== null && size !== Number(length)) throw new Error("Agent response length mismatch");
      return Buffer.concat(chunks, size);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  /** JSON request, submitted once. A key is preserved exactly and never regenerated. */
  request<T>(path: string, options: AgentRequestOptions = {}): Promise<T> {
    return this.transfer(path, options, async response => {
      if (response.status === 204) return undefined as T;
      return JSON.parse((await this.readBounded(response, 16 * 1024 * 1024)).toString("utf8")) as T;
    });
  }

  get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return this.request(path, { signal });
  }

  /** Set a binary resource such as this account's profile avatar, once without retries. */
  putBytes<T>(path: string, bytes: Buffer, contentType: string, signal?: AbortSignal): Promise<T> {
    if (!bytes.length || bytes.length > NATIVE_MAX_SOURCE_BYTES || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(contentType)) {
      throw new Error("Invalid bounded binary resource");
    }
    return this.transfer(path, { method: "PUT", signal }, async response => {
      if (response.status === 204) return undefined as T;
      return JSON.parse((await this.readBounded(response, 16 * 1024 * 1024)).toString("utf8")) as T;
    }, new Blob([ new Uint8Array(bytes) ], { type: contentType }));
  }

  /** Follow opaque nextCursor values verbatim; removed resources are not returned. */
  async all<T>(path: string, signal?: AbortSignal): Promise<T[]> {
    const result: T[] = [];
    const url = this.url(path);
    const seen = new Set<string>();
    const initial = url.searchParams.get("cursor");
    if (initial !== null) seen.add(initial);
    while (true) {
      const page = await this.get<Page<T & { deleted?: boolean }>>(`${path.split("?")[0]}${url.search}`, signal);
      if (!Array.isArray(page.items)) throw new Error("Invalid agent page");
      result.push(...page.items.filter(item => item.deleted !== true));
      if (page.nextCursor == null) return result;
      if (!page.nextCursor || seen.has(page.nextCursor)) throw new Error("Agent pagination cursor did not advance");
      seen.add(page.nextCursor);
      url.searchParams.set("cursor", page.nextCursor);
    }
  }

  private async wait<T extends PendingResource>(input: string | T, resource: string, success: string[], signal?: AbortSignal): Promise<T> {
    const scope = cancellation([ this.signal, signal ], this.timeoutMs);
    try {
      let value = typeof input === "string" ? await this.get<T>(this.path(`${resource}/${resourceId(input)}`), scope.signal) : input;
      while (true) {
        checkSignal(scope.signal);
        if (value.accountId !== this.accountId) throw new Error("Agent resource belongs to another account");
        if (success.includes(value.state)) return value;
        if ([ "failed", "cancelled", "needs_review", "partial", "expired", "unsupported" ].includes(value.state)) throw new AgentStateError(value);
        await pause(this.pollIntervalMs, scope.signal);
        value = await this.get<T>(this.path(`${resource}/${resourceId(value.id)}`), scope.signal);
      }
    } finally {
      scope.dispose();
    }
  }

  waitOperation(input: string | NativeOperation, signal?: AbortSignal): Promise<NativeOperation> {
    return this.wait(input, "account-operations", [ "succeeded" ], signal);
  }

  waitSend(input: string | NativeSendIntent | MediaJob, signal?: AbortSignal): Promise<NativeSendIntent | MediaJob> {
    if (typeof input !== "string" && "phase" in input) return this.waitJob(input, signal);
    return this.wait(input, "sends", [ "accepted" ], signal);
  }

  waitJob(input: string | MediaJob, signal?: AbortSignal): Promise<MediaJob> {
    return this.wait(input, "media-jobs", [ "accepted", "available", "succeeded" ], signal);
  }

  /** Authenticated raw content retrieval with a fixed upper bound. */
  bytes(path: string, signal?: AbortSignal): Promise<Buffer> {
    return this.transfer(path, { signal }, response => this.readBounded(response, NATIVE_MAX_SOURCE_BYTES));
  }

  /** Read a bounded QR image plus the daemon's optional original QR payload URL. */
  qrCode(path: string, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: string; url: string | null }> {
    return this.transfer(path, { signal }, async response => ({
      bytes: await this.readBounded(response, 4 * 1024 * 1024),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      url: response.headers.get("x-qr-code-url"),
    }));
  }

  /** Stage owned bytes as multipart/form-data, letting fetch set the multipart boundary. */
  upload(bytes: Buffer, name: string, contentType = "application/octet-stream", signal?: AbortSignal): Promise<OwnedMediaSource> {
    if (!bytes.length || bytes.length > NATIVE_MAX_SOURCE_BYTES || !name || name.length > 255 || /[\r\n/\\]/.test(name)) {
      throw new Error("Invalid bounded media upload");
    }
    const form = new FormData();
    form.set("file", new Blob([ new Uint8Array(bytes) ], { type: contentType }), name);
    return this.transfer(this.path("uploads"), { method: "POST", signal }, async response => {
      return JSON.parse((await this.readBounded(response, 65536)).toString("utf8")) as OwnedMediaSource;
    }, form);
  }

  /** Retry only read-only event requests. Auth, cursor and malformed payload errors remain terminal. */
  private async eventPage(path: string, signal: AbortSignal): Promise<Page<NativeEvent>> {
    let failures = 0;
    while (true) {
      checkSignal(signal);
      try {
        return await this.get<Page<NativeEvent>>(path, signal);
      } catch (error) {
        checkSignal(signal);
        const transient = error instanceof AgentApiError
          ? ![ "invalid_cursor", "event_cursor_expired" ].includes(error.code)
            && (error.status >= 500 || error.status === 408 || error.status === 429)
          : error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError");
        if (!transient) throw error;
        const backoff = Math.min(30000, Math.max(100, this.pollIntervalMs) * 2 ** Math.min(failures++, 10));
        await pause(backoff, signal);
      }
    }
  }

  /** Poll forward from the current tail by default. Transient reads reconnect at the same cursor. */
  async * events(options: { after?: string; signal?: AbortSignal; limit?: number } = {}): AsyncGenerator<NativeEvent> {
    const scope = cancellation([ this.signal, options.signal ]);
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      scope.dispose();
      throw new Error("Invalid event page limit");
    }
    try {
      let cursor: string = options.after ?? "0";
      if (!/^\d+$/.test(cursor)) throw new Error("Invalid event cursor");
      if (options.after === undefined) {
        const tail = await this.eventPage(this.path("events?newest=true&limit=1"), scope.signal);
        cursor = tail.nextCursor ?? "0";
      }
      if (!/^\d+$/.test(cursor)) throw new Error("Invalid event cursor");
      while (true) {
        checkSignal(scope.signal);
        const page = await this.eventPage(this.path(`events?${new URLSearchParams({ after: cursor, limit: String(limit) })}`), scope.signal);
        if (!Array.isArray(page.items) || typeof page.nextCursor !== "string" || !/^\d+$/.test(page.nextCursor)) throw new Error("Invalid event page");
        for (const event of page.items) {
          if (!/^\d+$/.test(event.cursor) || BigInt(event.cursor) <= BigInt(cursor)) throw new Error("Agent event cursor did not advance");
          cursor = event.cursor;
          yield event;
        }
        if (BigInt(page.nextCursor) < BigInt(cursor)) throw new Error("Agent event page cursor moved backwards");
        cursor = page.nextCursor;
        if (page.items.length < limit) await pause(this.pollIntervalMs, scope.signal);
      }
    } finally {
      scope.dispose();
    }
  }

}
