import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";
import { AgentApiError, AgentClient, AgentStateError } from "../../src/agent/client.js";
import type { MediaJob, NativeEvent, NativeOperation, NativeSendIntent } from "../../src/agent/types.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" }, status });
const operation = (state: string): NativeOperation => ({ accountId: "test", createdAt: "", id: "op/1", kind: "sync", result: null, state, updatedAt: "" });
const send = (state: string): NativeSendIntent => ({ accountId: "test", clientId: null, createdAt: "", destination: "friend", errorCode: null, id: "send1", serverId: null, state });
const event = (cursor: string): NativeEvent => ({ createdAt: "", cursor, data: { messageId: `m${cursor}` }, kind: "message.committed" });
const job = (state: string): MediaJob => ({ accountId: "test", assetId: null, attempts: 1, cancelRequested: false, completedBytes: 0, createdAt: "", id: "job1", kind: "download", phase: "completed", reason: null, result: null, retryable: false, serverMessageId: null, sourceId: null, state, threadId: null, totalBytes: null, updatedAt: "" });

function setup(respond: (url: URL, init: RequestInit) => Response | Promise<Response>, signal?: AbortSignal) {
  const calls: Array<{ init: RequestInit; url: URL }> = [];
  const fetchMock: typeof fetch = async(input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ init, url });
    return respond(url, init);
  };
  const client = new AgentClient({ accountId: "test", baseUrl: "http://127.0.0.1:7777/prefix/", fetch: fetchMock, pollIntervalMs: 0, signal, timeoutMs: 1000, token: "synthetic-token" });
  return { calls, client };
}

void test("mutation authenticates and submits exactly once with stable key", async() => {
  const { calls, client } = setup((url, init) => {
    assert.equal(url.pathname, "/prefix/v1/accounts/test/sends");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-token");
    assert.equal(new Headers(init.headers).get("Idempotency-Key"), "stable-key");
    assert.equal(init.redirect, "error");
    assert.deepEqual(JSON.parse(String(init.body)), { text: "hello" });
    return json({ error: { code: "uncertain", retryable: true } }, 503);
  });
  await assert.rejects(client.request(client.path("sends"), { body: { text: "hello" }, key: "stable-key", method: "POST" }), AgentApiError);
  assert.equal(calls.length, 1);
});

void test("pagination preserves opaque cursors and filters tombstones across short/empty pages", async() => {
  const cursors: Array<string | null> = [];
  const { client } = setup(url => {
    assert.equal(url.searchParams.get("relation"), "all");
    const cursor = url.searchParams.get("cursor");
    cursors.push(cursor);
    if (cursor === null) return json({ items: [ { id: "a" }, { deleted: true, id: "gone", version: "v" } ], nextCursor: "opaque/+=" });
    if (cursor === "opaque/+=") return json({ items: [], nextCursor: "second" });
    return json({ items: [ { id: "b" } ], nextCursor: null });
  });
  assert.deepEqual(await client.all(client.path("contacts?relation=all")), [ { id: "a" }, { id: "b" } ]);
  assert.deepEqual(cursors, [ null, "opaque/+=", "second" ]);
});

void test("pagination rejects cycles instead of truncating", async() => {
  const { client } = setup(() => json({ items: [], nextCursor: "same" }));
  await assert.rejects(client.all(client.path("contacts")), /cursor did not advance/);
});

void test("operations poll encoded IDs and resolve success", async() => {
  const { calls, client } = setup(url => {
    assert.equal(url.pathname, "/prefix/v1/accounts/test/account-operations/op%2F1");
    return json(operation("succeeded"));
  });
  assert.deepEqual(await client.waitOperation(operation("running")), operation("succeeded"));
  assert.equal(calls.length, 1);
});

void test("needs_review stops without polling or resending", async() => {
  const { calls, client } = setup(() => { throw new Error("Unexpected HTTP request"); });
  await assert.rejects(client.waitSend(send("needs_review")), AgentStateError);
  await assert.rejects(client.waitJob(job("needs_review")), AgentStateError);
  assert.equal(calls.length, 0);
});

void test("waitSend returns acceptance evidence and media jobs resolve available", async() => {
  const { client } = setup(url => url.pathname.includes("media-jobs") ? json(job("available")) : json({ ...send("accepted"), serverId: "123" }));
  assert.equal((await client.waitSend("send1")).state, "accepted");
  assert.equal((await client.waitJob("job1")).state, "available");
  assert.equal((await client.waitSend(job("queued"))).state, "available");
});

void test("events discard existing history and drain full pages before waiting", async() => {
  const { calls, client } = setup(url => {
    if (url.searchParams.has("newest")) return json({ items: [ event("40") ], nextCursor: "40" });
    if (url.searchParams.get("after") === "40") return json({ items: [ event("41"), event("42") ], nextCursor: "42" });
    return json({ items: [ event("43") ], nextCursor: "43" });
  });
  const stream = client.events({ limit: 2 });
  assert.deepEqual((await stream.next()).value, event("41"));
  assert.deepEqual((await stream.next()).value, event("42"));
  assert.deepEqual((await stream.next()).value, event("43"));
  await stream.return(undefined);
  assert.deepEqual(calls.map(call => call.url.search), [ "?newest=true&limit=1", "?after=40&limit=2", "?after=42&limit=2" ]);
});

void test("events resume large exact cursors and lifecycle abort cancels in-flight polling", async() => {
  const abort = new AbortController();
  const { calls, client } = setup((url, init) => {
    assert.equal(url.searchParams.get("after"), "9007199254740999");
    return new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      abort.abort(new Error("stopped"));
    });
  }, abort.signal);
  await assert.rejects(client.events({ after: "9007199254740999" }).next(), /stopped/);
  assert.equal(calls.length, 1);
});

void test("media retrieval authenticates and Buffer upload uses bounded multipart", async() => {
  const { client } = setup(async(url, init) => {
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-token");
    if (init.method === "POST") {
      assert.equal(url.pathname, "/prefix/v1/accounts/test/uploads");
      assert.equal(new Headers(init.headers).has("content-type"), false);
      const file = (init.body as FormData).get("file") as File;
      assert.equal(file.name, "image.png");
      assert.equal(file.type, "image/png");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), Buffer.from([ 1, 2, 3 ]));
      return json({ id: "source1" });
    }
    return new Response(new Uint8Array([ 1, 2, 3 ]), { headers: { "content-length": "3" } });
  });
  assert.deepEqual(await client.bytes(client.path("media/asset/content")), Buffer.from([ 1, 2, 3 ]));
  assert.deepEqual(await client.upload(Buffer.from([ 1, 2, 3 ]), "image.png", "image/png"), { id: "source1" });
});

void test("unsafe URLs and traversal paths are rejected before attaching credentials", async() => {
  assert.throws(() => new AgentClient({ accountId: "test", baseUrl: "http://example.org/", token: "x" }), /HTTPS/);
  const { calls, client } = setup(() => json({}));
  await assert.rejects(client.get("https://evil.example/v1/status"), /Invalid agent API path/);
  await assert.rejects(client.get("v1/../../outside"), /Invalid agent API path/);
  await assert.rejects(client.get("v1/%2e%2e/status"), /Invalid agent API path/);
  assert.equal(calls.length, 0);
});

void test("declared media lengths must match actual bytes", async() => {
  const { client } = setup(() => new Response(new Uint8Array([ 1 ]), { headers: { "content-length": "2" } }));
  await assert.rejects(client.bytes(client.path("media/x/content")), /length mismatch/);
});

void test("already aborted lifecycle rejects without a network call", async() => {
  const abort = new AbortController();
  abort.abort(new Error("closed"));
  const { calls, client } = setup(() => json({}), abort.signal);
  await assert.rejects(client.get(client.path("contacts")), /closed/);
  assert.equal(calls.length, 0);
});

void test("event GET reconnects after network and server failures at the last delivered cursor", async() => {
  let attempt = 0;
  const { calls, client } = setup(() => {
    attempt++;
    if (attempt === 1) return json({ items: [ event("11") ], nextCursor: "11" });
    if (attempt === 2) throw new TypeError("fetch failed");
    if (attempt === 3) return json({ error: { code: "unavailable" } }, 503);
    return json({ items: [ event("12") ], nextCursor: "12" });
  });
  const stream = client.events({ after: "10", limit: 1 });
  assert.equal((await stream.next()).value?.cursor, "11");
  assert.equal((await stream.next()).value?.cursor, "12");
  await stream.return(undefined);
  assert.deepEqual(calls.map(call => call.url.searchParams.get("after")), [ "10", "11", "11", "11" ]);
});

void test("event auth and invalid cursor failures are terminal", async() => {
  for (const [ status, code ] of [ [ 401, "unauthorized" ], [ 403, "forbidden" ], [ 410, "event_cursor_expired" ], [ 400, "invalid_cursor" ] ] as const) {
    const { calls, client } = setup(() => json({ error: { code } }, status));
    await assert.rejects(client.events({ after: "10" }).next(), AgentApiError);
    assert.equal(calls.length, 1);
  }
});

void test("event reconnect backoff is aborted immediately", async() => {
  const abort = new AbortController();
  const { calls, client } = setup(() => {
    setTimeout(() => abort.abort(new Error("stop reconnect")), 5);
    return json({ error: { code: "unavailable" } }, 503);
  }, abort.signal);
  await assert.rejects(client.events({ after: "10" }).next(), /stop reconnect/);
  assert.equal(calls.length, 1);
});

void test("binary PUT preserves raw bytes and media type with authenticated request guards", async() => {
  const { calls, client } = setup(async(url, init) => {
    assert.equal(url.pathname, "/prefix/v1/accounts/test/profile/avatar");
    assert.equal(init.method, "PUT");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-token");
    assert.equal(new Headers(init.headers).get("Content-Type"), "image/jpeg");
    assert.deepEqual(Buffer.from(await (init.body as Blob).arrayBuffer()), Buffer.from([ 255, 216, 255 ]));
    return json({ accepted: true });
  });
  assert.deepEqual(await client.putBytes(client.path("profile/avatar"), Buffer.from([ 255, 216, 255 ]), "image/jpeg"), { accepted: true });
  assert.equal(calls.length, 1);
  assert.throws(() => client.putBytes(client.path("profile/avatar"), Buffer.alloc(0), "image/jpeg"), /Invalid bounded/);
});

void test("QR retrieval preserves JPEG/GIF media type and original URL metadata", async() => {
  for (const contentType of [ "image/jpeg", "image/gif" ]) {
    const { client } = setup((_url, init) => {
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer synthetic-token");
      return new Response(new Uint8Array([ 1, 2 ]), { headers: { "content-type": contentType, "x-qr-code-url": "https://weixin.qq.com/g/synthetic" } });
    });
    assert.deepEqual(await client.qrCode(client.path("profile/qr-code")), {
      bytes: Buffer.from([ 1, 2 ]),
      contentType,
      url: "https://weixin.qq.com/g/synthetic",
    });
  }
});

void test("QR retrieval enforces its four MiB response bound", async() => {
  const { client } = setup(() => new Response(new Uint8Array([ 1 ]), { headers: { "content-length": String(4 * 1024 * 1024 + 1) } }));
  await assert.rejects(client.qrCode(client.path("profile/qr-code")), /exceeds size bound/);
});
